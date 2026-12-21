import type {
  AgentRunResult,
  AgentType,
  CheckResult,
  CommandApprovalRequest,
  ExecutionEvent,
  ExecutionEventKind,
  ExecutionJob,
  ExecutionOutcome,
  ReviewResult,
  TaskPlan,
  TaskStatus,
} from '@devos/shared';
import type { AgentProvider, ProviderEvent } from './providers/provider.js';
import { WorkspaceManager, type Workspace } from './workspace/workspaceManager.js';
import { commitAndPush, changedFiles, taskDiff } from './workspace/gitOps.js';
import { gitMaybe } from './workspace/git.js';
import { checksPassed, failedChecks, runAllChecks, runInstall } from './checks/checkRunner.js';
import { detectChecks } from './checks/detect.js';
import {
  codingPrompt,
  debuggingPrompt,
  documentationPrompt,
  planningPrompt,
  reviewFixPrompt,
  reviewPrompt,
  systemPromptFor,
  testingPrompt,
} from './agents/prompts.js';
import { parsePlan, parseReview, planJsonSchema, reviewJsonSchema } from './agents/schemas.js';

export interface PipelineDeps {
  provider: AgentProvider;
  workspaces: WorkspaceManager;
  emit: (event: ExecutionEvent) => void;
  /** Human approval round-trip for risky commands (see CommandApprovalRequest). */
  requestApproval?: (r: CommandApprovalRequest) => Promise<boolean>;
}

class Cancelled extends Error {}

/**
 * Runs one task end to end in an isolated workspace (spec §6 steps 2–8):
 * plan → code (+tests) → checks → repair loop → independent review → docs → commit/push.
 *
 * It never decides merging: that needs GitHub state and approvals, which the
 * backend owns. Status events follow the shared state machine so the backend
 * can apply them with `assertTransition`.
 */
export async function runPipeline(job: ExecutionJob, deps: PipelineDeps, signal: AbortSignal): Promise<ExecutionOutcome> {
  const outcome: ExecutionOutcome = { taskId: job.taskId, status: 'failed', agentRuns: [], checks: [], repairAttempts: 0 };
  const emit = (kind: ExecutionEventKind, message: string, extra: { agent?: AgentType; status?: TaskStatus; data?: Record<string, unknown> } = {}) =>
    deps.emit({ taskId: job.taskId, kind, message, at: new Date().toISOString(), ...extra });
  const setStatus = (status: TaskStatus, message: string) => emit('status', message, { status });
  const checkCancel = () => {
    if (signal.aborted) throw new Cancelled('cancelled');
  };
  const wants = (a: AgentType) => job.agents.includes(a);

  let ws: Workspace | undefined;
  let keepWorkspace = true;
  try {
    ws = await deps.workspaces.acquire(job, signal);
    emit('log', `Workspace ready at ${ws.dir} on branch ${ws.branch} (base ${ws.baseBranch} @ ${ws.baseSha.slice(0, 8)})`);

    const { config, detected } = await detectChecks(ws.dir, job.config);
    if (detected.length) emit('log', `Detected checks from package.json: ${detected.join('; ')}`);
    if (config.installCommand) {
      emit('command', `Installing dependencies: ${config.installCommand}`);
      const inst = await runInstall(config, ws.dir, signal, job.checkEnv);
      outcome.checks.push(inst);
      emit('check', `install ${inst.status}`, { data: { ...inst } });
      if (inst.status !== 'passed') throw new Error(`Dependency install failed: ${inst.outputTail.slice(-500)}`);
    }

    const agent = async (type: AgentType, prompt: string, opts: { writable: boolean; schema?: Record<string, unknown> }): Promise<AgentRunResult> => {
      checkCancel();
      emit('agent_started', `${type} agent started`, { agent: type });
      const res = await deps.provider.run({
        agent: type,
        cwd: ws!.dir,
        systemPrompt: systemPromptFor(type, config.instructions),
        prompt,
        model: config.model,
        writable: opts.writable,
        outputSchema: opts.schema,
        timeoutMs: config.sessionTimeoutMs,
        maxBudgetUsd: config.maxBudgetUsd,
        trustRepoSettings: config.trustRepoSettings,
        signal,
        requestApproval: deps.requestApproval ? (r) => deps.requestApproval!({ taskId: job.taskId, agent: type, ...r }) : undefined,
        onEvent: (e: ProviderEvent) => {
          if (e.type === 'text') emit('agent_message', e.text, { agent: type });
          else if (e.type === 'tool_use') emit('tool_use', `${e.tool}: ${e.summary}`, { agent: type, data: { tool: e.tool } });
          else if (e.type === 'tool_denied') emit('tool_denied', `${e.tool} denied: ${e.reason}`, { agent: type });
          else if (e.type === 'approval_request') emit('approval_request', `Waiting for approval: ${e.command} (${e.reason})`, { agent: type, data: { command: e.command } });
          else if (e.type === 'session_started') emit('log', `Claude Code session ${e.sessionId} (${e.model})`, { agent: type, data: { sessionId: e.sessionId } });
          else emit('error', e.message, { agent: type });
        },
      });
      outcome.agentRuns.push(res);
      emit('agent_finished', `${type} agent ${res.ok ? 'finished' : 'failed'}${res.error ? `: ${res.error}` : ''}`, {
        agent: type,
        data: { ok: res.ok, usage: res.usage, sessionId: res.sessionId },
      });
      checkCancel();
      return res;
    };

    const runChecks = async (): Promise<CheckResult[]> => {
      checkCancel();
      const results = await runAllChecks(config, ws!.dir, {
        signal,
        extraEnv: job.checkEnv,
        onResult: (r) => emit('check', `${r.name} ${r.status}${r.command ? ` (${r.command})` : ''}`, { data: { ...r } }),
      });
      outcome.checks.push(...results);
      return results;
    };

    /** Checks + bounded repair loop. Returns the final check results. */
    const testAndRepair = async (): Promise<CheckResult[]> => {
      setStatus('TESTING', 'Running quality checks');
      let results = await runChecks();
      let attempt = 0;
      while (failedChecks(results).length > 0 && attempt < config.maxRepairAttempts) {
        attempt++;
        outcome.repairAttempts++;
        setStatus('RUNNING', `Repair attempt ${attempt}/${config.maxRepairAttempts}`);
        await agent('debugging', debuggingPrompt(job.title, failedChecks(results), attempt, config.maxRepairAttempts), { writable: true });
        setStatus('TESTING', `Re-running checks after repair attempt ${attempt}`);
        results = await runChecks();
      }
      return results;
    };

    // 1. Plan
    setStatus('PLANNING', 'Planning agent analysing the repository');
    let plan: TaskPlan;
    if (job.plan) {
      plan = job.plan;
      emit('log', 'Reusing the existing plan');
    } else {
      const p = await agent('planning', planningPrompt(job.title, job.instructions), { writable: false, schema: planJsonSchema });
      if (!p.ok) throw new Error(`Planning failed: ${p.error}`);
      plan = parsePlan(p.structured, p.text);
    }
    outcome.plan = plan;
    emit('log', `Plan: ${plan.steps.length} step(s), complexity ${plan.complexity}, risk ${plan.risk}`, { data: { plan } });

    // 2. Code (+ tests)
    setStatus('RUNNING', 'Coding agent implementing the plan');
    const c = await agent('coding', codingPrompt(job.title, job.instructions, plan), { writable: true });
    if (!c.ok) throw new Error(`Coding agent failed: ${c.error}`);
    if (wants('testing')) await agent('testing', testingPrompt(job.title, plan), { writable: true });

    const files = await changedFiles(ws);
    if (files.length === 0) {
      outcome.status = 'needs_attention';
      outcome.error = 'The coding agent finished without changing any file.';
      return outcome;
    }

    // 3. Test + repair
    let checks = await testAndRepair();
    const checksOk = () => failedChecks(checks).length === 0;

    // 4. Independent review (fresh session, no shared context with the coding agent)
    let review: ReviewResult | undefined;
    if (checksOk() && wants('reviewing')) {
      for (let round = 0; round < 2; round++) {
        setStatus('REVIEWING', round === 0 ? 'Independent code review' : 'Re-review after fixes');
        const diff = await taskDiff(ws);
        const r = await agent('reviewing', reviewPrompt(job.title, job.instructions, plan, diff, checks), { writable: false, schema: reviewJsonSchema });
        if (!r.ok) throw new Error(`Review agent failed: ${r.error}`);
        review = parseReview(r.structured, r.text);
        emit('log', `Review verdict: ${review.verdict} (${review.findings.length} finding(s))`, { data: { review } });
        if (review.verdict === 'pass' || round === 1) break;
        setStatus('RUNNING', 'Fixing issues raised by the review');
        await agent('coding', reviewFixPrompt(job.title, review), { writable: true });
        checks = await testAndRepair();
        if (!checksOk()) break;
      }
      outcome.review = review;
    }

    // 5. Documentation
    if (checksOk() && wants('documentation') && (!review || review.verdict === 'pass')) {
      const d = await agent('documentation', documentationPrompt(job.title, plan, await changedFiles(ws)), { writable: true });
      outcome.documentation = d.text;
    }

    // 6. Commit + push the task branch (also when blocked, so the work is inspectable).
    checkCancel();
    const allPassed = checksOk() && checksPassed(checks.filter((x) => x.name !== 'install'));
    const blocked = !checksOk() || (review !== undefined && review.verdict !== 'pass');
    const message = `${job.title}\n\n${plan.summary}\n\nAutomated by Autonomous DevOS task ${job.taskId}.${blocked ? '\nStatus: needs attention (checks or review did not pass).' : ''}`;
    outcome.git = await commitAndPush(ws, message, { push: job.allowPush, signal });
    emit('git', outcome.git.pushed ? `Pushed ${outcome.git.branch} @ ${outcome.git.commitSha?.slice(0, 8)} (verified on remote)` : `Committed ${outcome.git.commitSha?.slice(0, 8) ?? 'nothing'}; not pushed`, {
      data: { ...outcome.git },
    });
    if (job.allowPush && outcome.git.commitSha && !outcome.git.pushed) throw new Error('Push could not be verified on the remote');

    if (blocked) {
      outcome.status = 'needs_attention';
      outcome.error = !checksOk()
        ? `Checks still failing after ${outcome.repairAttempts} repair attempt(s): ${failedChecks(checks).map((x) => x.name).join(', ')}`
        : 'Code review found blocking issues';
    } else {
      outcome.status = 'succeeded';
      if (!allPassed) emit('log', 'No check command ran (none configured or detected): tests are reported as not run, not passed.');
      keepWorkspace = false;
    }
    return outcome;
  } catch (e) {
    if (e instanceof Cancelled || signal.aborted) {
      outcome.status = 'cancelled';
      outcome.error = 'Cancelled';
      // A cancelled task never resumes, so its workspace goes (git refuses to remove a
      // worktree with uncommitted changes, so nothing edited is lost silently). A pause,
      // or an abort without a reason, keeps it for the resume.
      if (signal.reason === 'cancel') keepWorkspace = false;
    } else {
      const msg = e instanceof Error ? e.message : String(e);
      // A usage/rate limit is not a defect in the work: hand it back for a retry once the limit resets.
      const limited = isUsageLimit(msg);
      const account = providerAccountProblem(msg);
      outcome.status = limited || account ? 'needs_attention' : 'failed';
      outcome.error = limited ? `Claude usage limit reached; retry the task after it resets. (${msg})` : account ? `${account} (${msg})` : msg;
      emit('error', outcome.error);
    }
    return outcome;
  } finally {
    if (ws) {
      const rel = await deps.workspaces.release(ws, { remove: !keepWorkspace }).catch((err) => ({ removed: false, note: String(err) }));
      if (rel.note) emit('log', rel.note);
      else if (keepWorkspace) emit('log', `Workspace kept for inspection: ${ws.dir}`);
      if (rel.removed && outcome.status === 'cancelled' && ws.kind === 'worktree' && ws.sourceRepo) {
        // -d (not -D): git keeps the branch if it holds commits that are not merged.
        const deleted = await gitMaybe(['branch', '-d', ws.branch], { cwd: ws.sourceRepo });
        emit('log', deleted !== null ? `Cancelled: workspace and empty branch ${ws.branch} removed` : `Cancelled: workspace removed; branch ${ws.branch} kept (it has commits)`);
      }
    }
  }
}

/**
 * Provider problems the task cannot fix (credits, credentials, DevOS spending limits, network):
 * the task waits for a person instead of failing, and is never retried automatically.
 */
export function providerAccountProblem(message: string): string | undefined {
  if (/credit balance is too low/i.test(message)) return 'Anthropic API credit balance is too low; add credits, then retry the task.';
  if (/spending limit reached/i.test(message)) return 'DevOS spending limit reached; raise the limit or wait for the next day, then retry.';
  if (/authentication_error|invalid x-api-key|invalid api key|task token/i.test(message)) return 'Claude authentication failed; check the configured credential, then retry.';
  if (/API unreachable|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed/i.test(message)) return 'Claude API unreachable (network); retry when the connection is back.';
  return undefined;
}

/** Errors that mean Claude refused for quota reasons, not because the task is wrong. */
export function isUsageLimit(message: string): boolean {
  return /rate[_ ]limit|hit your .*limit|usage limit|overloaded|\b429\b/i.test(message);
}
