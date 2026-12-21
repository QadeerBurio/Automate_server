import {
  ACTIVE_STATUSES,
  evaluateMergeEligibility,
  PRIORITY_WEIGHT,
  resolveOperationPolicy,
  taskBranchName,
  type AgentOperation,
  type CommandApprovalRequest,
  type ExecutionEvent,
  type ExecutionJob,
  type ExecutionOutcome,
  type OperationPolicy,
  type Priority,
  type TaskStatus,
} from '@devos/shared';
import { env } from '../config/env.js';
import { AgentExecution, Approval, filter, Machine, Project, Task, type ProjectDoc, type TaskDoc } from '../models/index.js';
import { recordActivity } from '../services/activity.js';
import { notify } from '../services/notifications.js';
import { generateTaskReport } from '../services/reporting.js';
import * as gh from '../services/github/github.js';
import { transitionTask } from './state-machine/transition.js';
import { decrypt, HttpError, logger } from '../utils/index.js';

/**
 * Where jobs go. Cloud jobs go to the BullMQ queue; local jobs go to a
 * connected machine over Socket.IO. Injected at startup (see server.ts) so the
 * coordinator stays testable.
 */
export interface Executors {
  enqueueCloud(taskId: string): Promise<void>;
  /** reason 'cancel' lets the executor delete the workspace; 'pause' keeps it for the resume. */
  cancelCloud(taskId: string, reason?: StopReason): Promise<void>;
  /** true = accepted; false = busy or unreachable, try later; { rejected } = the machine will never take it. */
  offerToMachine(machineId: string, job: ExecutionJob): Promise<OfferResult>;
  cancelOnMachine(machineId: string, taskId: string, reason?: StopReason): void;
  onlineMachines(): Map<string, { running: Set<string>; maxConcurrent: number }>;
}

export type OfferResult = boolean | { rejected: string };
export type StopReason = 'cancel' | 'pause';

let executors: Executors | undefined;
export function setExecutors(e: Executors): void {
  executors = e;
}

function policyFor(project: ProjectDoc, op: AgentOperation): OperationPolicy {
  return resolveOperationPolicy(op, (project.agentPermissions ?? {}) as Partial<Record<AgentOperation, OperationPolicy>>);
}

// ---------- Job building ----------

export async function buildJob(task: TaskDoc, project: ProjectDoc): Promise<ExecutionJob> {
  const c: Partial<NonNullable<ProjectDoc['configuration']>> = project.configuration ?? {};
  const withSecrets = await Project.findById(project._id).select('+secrets').lean<ProjectDoc & { secrets?: { key: string; value: string }[] }>();
  const checkEnv: Record<string, string> = {};
  for (const s of withSecrets?.secrets ?? []) checkEnv[s.key] = decrypt(s.value);

  const job: ExecutionJob = {
    taskId: String(task._id),
    projectId: String(project._id),
    title: task.title,
    instructions: task.description,
    mode: task.executionMode as ExecutionJob['mode'],
    agents: task.assignedAgents as ExecutionJob['agents'],
    branchName: task.branchName ?? taskBranchName(task.title, String(task._id)),
    plan: task.plan as ExecutionJob['plan'],
    checkEnv,
    config: {
      localPath: project.localWorkspace || undefined,
      repositoryUrl: project.repositoryUrl || undefined,
      defaultBranch: project.defaultBranch || 'main',
      installCommand: c.installCommand ?? undefined,
      lintCommand: c.lintCommand ?? undefined,
      typecheckCommand: c.typecheckCommand ?? undefined,
      testCommand: c.testCommand ?? undefined,
      buildCommand: c.buildCommand ?? undefined,
      instructions: c.instructions ?? undefined,
      model: c.model ?? env.CLAUDE_MODEL,
      trustRepoSettings: Boolean(c.trustRepoSettings),
      maxRepairAttempts: c.maxRepairAttempts ?? 3,
      commandTimeoutMs: c.commandTimeoutMs ?? 600_000,
      sessionTimeoutMs: c.sessionTimeoutMs ?? 2_700_000,
      maxBudgetUsd: c.maxBudgetUsd ?? undefined,
    },
    allowPush: policyFor(project, 'push_task_branch') === 'automatic' && Boolean(project.repositoryUrl),
  };
  if (job.mode === 'cloud' && project.repositoryUrl && gh.githubConfigured()) {
    job.gitToken = await gh.gitTokenFor(gh.parseRepoUrl(project.repositoryUrl));
  }
  return job;
}

// ---------- Scheduling ----------

let dispatching: Promise<void> = Promise.resolve();

/** Serialized: assign queued tasks to executors within concurrency limits. */
export function dispatch(): Promise<void> {
  dispatching = dispatching.then(doDispatch).catch((err) => logger.error({ err }, 'dispatch failed'));
  return dispatching;
}

async function doDispatch(): Promise<void> {
  if (!executors) return;
  const queued = await Task.find(filter({ status: 'QUEUED', executor: { $in: [null, undefined] } })).lean<TaskDoc[]>();
  queued.sort((a, b) => PRIORITY_WEIGHT[a.priority as Priority] - PRIORITY_WEIGHT[b.priority as Priority] || +a.createdAt - +b.createdAt);

  let cloudActive = await Task.countDocuments({ executor: 'cloud', status: { $in: ['QUEUED', ...ACTIVE_STATUSES] } });
  for (const task of queued) {
    if (task.dependsOn?.length) {
      const done = await Task.countDocuments({ _id: { $in: task.dependsOn }, status: 'COMPLETED' });
      if (done < task.dependsOn.length) continue;
    }
    const project = await Project.findById(task.projectId).lean<ProjectDoc>();
    if (!project) continue;
    const projectActive = await Task.countDocuments(
      filter({
        projectId: project._id,
        executor: { $nin: [null, undefined] },
        status: { $in: ['QUEUED', ...ACTIVE_STATUSES] },
      }),
    );
    if (projectActive >= (project.configuration?.maxConcurrentTasks ?? 1)) continue;

    if (task.executionMode === 'cloud') {
      if (!env.CLOUD_WORKER_ENABLED || cloudActive >= env.GLOBAL_CONCURRENCY) continue;
      const claimed = await Task.findOneAndUpdate(filter({ _id: task._id, status: 'QUEUED', executor: { $in: [null, undefined] } }), { $set: { executor: 'cloud' } });
      if (!claimed) continue;
      await executors.enqueueCloud(String(task._id));
      cloudActive++;
      await recordActivity({ projectId: project._id, taskId: task._id, eventType: 'task.dispatched', message: 'Queued for cloud worker' });
      continue;
    }

    // Local mode: the project's machine must be online with free capacity.
    const machineId = project.machineId ? String(project.machineId) : undefined;
    const online = executors.onlineMachines();
    const m = machineId ? online.get(machineId) : undefined;
    if (!machineId || !m || m.running.size >= m.maxConcurrent) continue;
    const claimed = await Task.findOneAndUpdate(filter({ _id: task._id, status: 'QUEUED', executor: { $in: [null, undefined] } }), { $set: { executor: machineId } }, { returnDocument: 'after' }).lean<TaskDoc>();
    if (!claimed) continue;
    let accepted = false;
    try {
      const job = await buildJob(claimed, project);
      if (!claimed.branchName) await Task.updateOne({ _id: task._id }, { $set: { branchName: job.branchName } });
      const result = await executors.offerToMachine(machineId, job);
      if (typeof result === 'object') {
        // Permanent refusal (e.g. repository outside the machine's allowed roots): re-offering would loop forever.
        await transitionTask(task._id, 'FAILED', { message: `Machine refused the task: ${result.rejected}`, set: { executor: null } });
        continue;
      }
      accepted = result;
    } catch (err) {
      logger.error({ err }, 'offer to machine failed');
    }
    if (!accepted) await Task.updateOne({ _id: task._id, executor: machineId }, { $unset: { executor: 1 } });
    else await recordActivity({ projectId: project._id, taskId: task._id, eventType: 'task.dispatched', message: `Sent to local machine ${machineId}` });
  }
}

export async function enqueueTask(taskId: unknown, userId?: unknown, message = 'Queued'): Promise<TaskDoc> {
  const task = await transitionTask(taskId, 'QUEUED', { message, userId, set: { executor: null } });
  void dispatch();
  return task;
}

// ---------- Execution events ----------

const ACTIVE_SET = new Set<string>(['QUEUED', ...ACTIVE_STATUSES]);

async function assertExecutor(taskId: string, executor: string): Promise<TaskDoc | null> {
  const task = await Task.findById(taskId).lean<TaskDoc>();
  if (!task || task.executor !== executor || !ACTIVE_SET.has(task.status)) return null;
  return task;
}

export async function handleExecutionEvent(e: ExecutionEvent, executor: string): Promise<void> {
  const task = await assertExecutor(e.taskId, executor);
  if (!task) return; // stale event from a cancelled/paused/reassigned run
  if (e.kind === 'status' && e.status) {
    await transitionTask(task._id, e.status, { message: e.message }).catch((err) => logger.warn({ err: err.message }, 'status event rejected'));
    return;
  }
  if (e.kind === 'agent_started' && e.agent) {
    await AgentExecution.create({ taskId: task._id, agentType: e.agent, executor, workspaceId: task._id.toString() });
  } else if (e.kind === 'agent_finished' && e.agent) {
    const d = (e.data ?? {}) as { ok?: boolean; usage?: unknown; sessionId?: string };
    await AgentExecution.findOneAndUpdate(
      { taskId: task._id, agentType: e.agent, status: 'running' },
      { $set: { status: d.ok ? 'succeeded' : 'failed', usage: d.usage ?? {}, sessionId: d.sessionId, completedAt: new Date(), error: d.ok ? undefined : e.message } },
      { sort: { startedAt: -1 } },
    );
  } else if (e.kind === 'agent_message' || e.kind === 'tool_use' || e.kind === 'tool_denied') {
    await AgentExecution.updateOne({ taskId: task._id, agentType: e.agent, status: 'running' }, { $push: { logs: { $each: [`[${e.kind}] ${e.message}`.slice(0, 4000)], $slice: -500 } } });
  }
  await recordActivity({ projectId: task.projectId, taskId: task._id, agentId: e.agent, eventType: `exec.${e.kind}`, message: e.message.slice(0, 4000), metadata: e.data });
}

// ---------- Outcomes ----------

export async function handleOutcome(outcome: ExecutionOutcome, executor: string): Promise<void> {
  const task = await assertExecutor(outcome.taskId, executor);
  if (!task) return;
  const set: Record<string, unknown> = { result: outcome, executor: null };
  if (outcome.plan) {
    set.plan = outcome.plan;
    set.acceptanceCriteria = outcome.plan.acceptanceCriteria;
  }
  if (outcome.git) {
    set.branchName = outcome.git.branch;
    set.headSha = outcome.git.commitSha;
  }
  await Task.updateOne({ _id: task._id }, { $set: set });
  await AgentExecution.updateMany({ taskId: task._id, status: 'running' }, { $set: { status: 'failed', completedAt: new Date(), error: 'run ended' } });

  if (outcome.status === 'cancelled') {
    await transitionTask(task._id, 'CANCELLED', { message: 'Cancelled' }).catch(() => undefined);
  } else if (outcome.status === 'failed') {
    await transitionTask(task._id, 'FAILED', { message: outcome.error });
    await notify({ title: `Task failed: ${task.title}`, message: outcome.error ?? 'unknown error', level: 'error', taskId: task._id });
  } else if (outcome.status === 'needs_attention') {
    await transitionTask(task._id, 'NEEDS_ATTENTION', { message: outcome.error });
    await notify({ title: `Needs attention: ${task.title}`, message: outcome.error ?? '', level: 'warning', taskId: task._id });
  } else {
    if (outcome.repairAttempts > 0) await notify({ title: `Automatic repair succeeded: ${task.title}`, message: `${outcome.repairAttempts} repair attempt(s)`, level: 'success', taskId: task._id });
    // TESTING -> REVIEWING when the review agent was not selected.
    const fresh = await Task.findById(task._id).lean<TaskDoc>();
    if (fresh?.status === 'TESTING') await transitionTask(task._id, 'REVIEWING', { message: 'No review agent assigned' });
    await afterSuccessfulRun(String(task._id));
  }
  await generateTaskReport(task._id);
  void dispatch();
}

/** Push verified → PR → merge evaluation. */
async function afterSuccessfulRun(taskId: string): Promise<void> {
  const task = (await Task.findById(taskId).lean<TaskDoc>())!;
  const project = (await Project.findById(task.projectId).lean<ProjectDoc>())!;
  const outcome = task.result as ExecutionOutcome;

  if (!outcome.git?.pushed || !project.repositoryUrl) {
    await transitionTask(taskId, 'COMPLETED', {
      message: outcome.git?.commitSha ? `Committed ${outcome.git.commitSha.slice(0, 8)} on ${outcome.git.branch}; not pushed (no repository or push not permitted)` : 'Completed with no commit',
    });
    await notify({ title: `Task completed: ${task.title}`, message: 'Changes are committed locally on the task branch.', level: 'success', taskId });
    return;
  }
  if (policyFor(project, 'create_pull_request') !== 'automatic' || !gh.githubConfigured()) {
    await transitionTask(taskId, 'COMPLETED', { message: `Branch ${outcome.git.branch} pushed; pull request not created (${gh.githubConfigured() ? 'not permitted' : 'GitHub API not configured'})` });
    return;
  }
  try {
    const ref = gh.parseRepoUrl(project.repositoryUrl);
    const checksText = outcome.checks
      .filter((c) => c.name !== 'install')
      .map((c) => `| ${c.name} | ${c.status === 'skipped' ? 'not run' : c.status} | \`${c.command || '-'}\` |`)
      .join('\n');
    const body = [
      `## ${task.title}`,
      '',
      task.description,
      '',
      outcome.plan ? `### Plan\n${outcome.plan.summary}\n\n**Acceptance criteria**\n${outcome.plan.acceptanceCriteria.map((a) => `- ${a}`).join('\n')}` : '',
      '',
      '### Checks (run by Autonomous DevOS)',
      '| Check | Result | Command |',
      '|---|---|---|',
      checksText || '| - | not run | - |',
      '',
      `### Review: ${outcome.review ? outcome.review.verdict : 'not run'}`,
      outcome.review?.summary ?? '',
      '',
      `Task: ${env.PUBLIC_URL}/tasks/${taskId}`,
    ].join('\n');
    const pr = await gh.ensurePullRequest(ref, {
      head: outcome.git.branch,
      base: project.defaultBranch || 'main',
      title: task.title,
      body,
      labels: project.configuration?.labels ?? [],
      reviewers: project.configuration?.reviewers ?? [],
      expectedSha: outcome.git.commitSha,
    });
    await Task.updateOne({ _id: taskId }, { $set: { pullRequestUrl: pr.url, pullRequestNumber: pr.number, headSha: pr.headSha } });
    await recordActivity({ projectId: project._id, taskId, eventType: 'github.pr', message: `${pr.created ? 'Created' : 'Found'} PR #${pr.number}`, metadata: { url: pr.url } });
    await notify({ title: `Pull request ready: ${task.title}`, message: pr.url, level: 'success', taskId });
  } catch (err) {
    await transitionTask(taskId, 'NEEDS_ATTENTION', { message: `Pull request creation failed: ${(err as Error).message}` });
    return;
  }
  await evaluateMerge(taskId);
}

/**
 * Decide what happens to a task with an open PR: wait, ask for approval,
 * merge, or flag. Safe to call repeatedly (webhooks, CI poller, approvals).
 */
export async function evaluateMerge(taskId: string): Promise<void> {
  const task = await Task.findById(taskId).lean<TaskDoc>();
  if (!task || !task.pullRequestNumber || !['REVIEWING', 'WAITING_FOR_APPROVAL'].includes(task.status)) return;
  const project = (await Project.findById(task.projectId).lean<ProjectDoc>())!;
  const ref = gh.parseRepoUrl(project.repositoryUrl!);
  const outcome = task.result as ExecutionOutcome;
  const cfg = project.configuration;

  const pr = await gh.getPullRequestState(ref, task.pullRequestNumber);
  if (pr.merged) {
    await toStatus(task, 'COMPLETED', 'Pull request was merged on GitHub');
    return;
  }
  if (pr.state === 'closed') {
    await toStatus(task, 'COMPLETED', 'Pull request was closed without merging');
    return;
  }
  const ci = await gh.getCiState(ref, pr.headSha);
  await Task.updateOne({ _id: taskId }, { $set: { ciState: ci.state, headSha: pr.headSha } });

  const mergePolicy = policyFor(project, 'merge_default_branch');
  const approval = await Approval.findOne({ taskId, action: 'merge_default_branch' }).sort({ createdAt: -1 }).lean();
  const lastChecks = new Map(outcome.checks.filter((c) => c.name !== 'install').map((c) => [c.name, c]));
  const facts = {
    mode: (mergePolicy === 'automatic' && task.approvalLevel !== 'always' ? cfg?.mergeMode ?? 'manual' : 'manual') as 'manual' | 'automatic',
    testsPassed: lastChecks.get('test')?.status === 'passed',
    buildPassed: lastChecks.get('build') ? lastChecks.get('build')!.status === 'passed' : true,
    reviewPassed: outcome.review?.verdict === 'pass',
    unresolvedCriticalIssues: outcome.review?.findings.filter((f) => f.severity === 'critical').length ?? 0,
    ciState: ci.state,
    requireCi: Boolean(cfg?.requireCi) && ci.state !== 'none',
    mergeable: pr.mergeable,
    mergeableState: pr.draft ? 'draft' : pr.mergeableState,
    platformApprovalGranted: approval?.status === 'approved',
    approvingReviews: pr.approvingReviews,
    requiredApprovingReviews: cfg?.requiredApprovingReviews ?? 0,
  };
  const decision = evaluateMergeEligibility(facts);
  await Task.updateOne({ _id: taskId }, { $set: { 'result.merge': { merged: false, blockers: decision.blockers } } });

  if (mergePolicy === 'forbidden') {
    await toStatus(task, 'COMPLETED', 'PR open; merging is disabled for this project');
    return;
  }
  if (ci.state === 'failure') {
    await toStatus(task, 'NEEDS_ATTENTION', `CI failed: ${ci.failures.join('; ')}`);
    await notify({ title: `CI failed: ${task.title}`, message: ci.failures.join('\n'), level: 'error', taskId });
    return;
  }
  if (!decision.eligible) {
    if (facts.mode === 'manual' && approval?.status !== 'rejected' && !approval) {
      await Approval.create({ taskId, projectId: project._id, action: 'merge_default_branch', reason: `Merge PR #${task.pullRequestNumber} into ${project.defaultBranch}` });
      await notify({ title: `Approval required: ${task.title}`, message: `Merge PR #${task.pullRequestNumber}`, level: 'warning', taskId });
    }
    await toStatus(task, 'WAITING_FOR_APPROVAL', decision.blockers.join('; '));
    return;
  }

  await toStatus(task, 'MERGING', 'All merge conditions passed');
  try {
    const merged = await gh.mergePullRequest(ref, task.pullRequestNumber, pr.headSha, (cfg?.mergeMethod ?? 'squash') as 'squash');
    await Task.updateOne({ _id: taskId }, { $set: { 'result.merge': { merged: true, sha: merged.sha, blockers: [] } } });
    await transitionTask(taskId, 'COMPLETED', { message: `Merged as ${merged.sha.slice(0, 8)}` });
    await recordActivity({ projectId: project._id, taskId, eventType: 'github.merge', message: `Merged PR #${task.pullRequestNumber}`, metadata: { sha: merged.sha } });
    await notify({ title: `Merged: ${task.title}`, message: `PR #${task.pullRequestNumber} merged`, level: 'success', taskId });
  } catch (err) {
    await transitionTask(taskId, 'NEEDS_ATTENTION', { message: `Merge failed: ${(err as Error).message}` });
  }
  await generateTaskReport(taskId);
}

async function toStatus(task: TaskDoc, to: TaskStatus, message: string): Promise<void> {
  const fresh = await Task.findById(task._id).lean<TaskDoc>();
  if (!fresh) return;
  if (fresh.status === to) {
    if (fresh.statusMessage !== message) await Task.updateOne({ _id: task._id }, { $set: { statusMessage: message } });
    return;
  }
  await transitionTask(task._id, to, { message });
  if (to === 'COMPLETED' || to === 'NEEDS_ATTENTION') await generateTaskReport(task._id);
}

// ---------- Risky command approvals (mid-session) ----------

/** How long an agent waits for a human decision before the command is denied. */
export const COMMAND_APPROVAL_TIMEOUT_MS = Number(process.env.COMMAND_APPROVAL_TIMEOUT_MS ?? 15 * 60_000);
const approvalWaiters = new Map<string, (approved: boolean) => void>();

/**
 * Called by an executor when an agent wants to run a command that needs
 * approval. Resolves true only if a developer approves in time.
 */
export async function requestCommandApproval(req: CommandApprovalRequest, executor: string): Promise<boolean> {
  const task = await assertExecutor(req.taskId, executor);
  if (!task) return false;
  const project = await Project.findById(task.projectId).lean<ProjectDoc>();
  if (!project) return false;
  const policy = policyFor(project, 'run_destructive_command');
  if (policy === 'forbidden') {
    await recordActivity({ projectId: project._id, taskId: task._id, eventType: 'approval.auto_denied', message: `Denied by project policy: ${req.command}` });
    return false;
  }
  const approval = await Approval.create({
    taskId: task._id,
    projectId: project._id,
    action: 'run_destructive_command',
    requestedBy: `${req.agent} agent`,
    reason: `${req.command} — ${req.reason}`,
  });
  await Task.updateOne({ _id: task._id }, { $set: { statusMessage: `Waiting for approval: ${req.command}` } });
  await notify({ title: `Approval required: ${task.title}`, message: `${req.agent} agent wants to run: ${req.command} (${req.reason})`, level: 'warning', taskId: task._id });
  const id = String(approval._id);
  const approved = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      approvalWaiters.delete(id);
      resolve(false);
    }, COMMAND_APPROVAL_TIMEOUT_MS);
    approvalWaiters.set(id, (ok) => {
      clearTimeout(timer);
      approvalWaiters.delete(id);
      resolve(ok);
    });
  });
  if (!approved) {
    // Timed out (or rejected): close the approval so it cannot be approved after the fact.
    await Approval.updateOne({ _id: id, status: 'pending' }, { $set: { status: 'rejected', comment: 'timed out', decidedAt: new Date() } });
  }
  return approved;
}

// ---------- Controls ----------

export async function cancelTask(taskId: string, userId: unknown): Promise<TaskDoc> {
  const task = await Task.findById(taskId).lean<TaskDoc>();
  if (!task) throw new HttpError(404, 'Task not found');
  await stopExecution(task, 'cancel');
  return transitionTask(taskId, 'CANCELLED', { message: 'Cancelled by developer', userId, set: { executor: null } });
}

export async function pauseTask(taskId: string, userId: unknown): Promise<TaskDoc> {
  const task = await Task.findById(taskId).lean<TaskDoc>();
  if (!task) throw new HttpError(404, 'Task not found');
  await stopExecution(task, 'pause');
  return transitionTask(taskId, 'PAUSED', { message: 'Paused by developer (resumes from the saved plan)', userId, set: { executor: null } });
}

async function stopExecution(task: TaskDoc, reason: StopReason): Promise<void> {
  // The executor's own "agent finished" event arrives after the task has no executor and is
  // ignored as stale, so close the open agent sessions here or they stay "running" forever.
  await AgentExecution.updateMany(
    { taskId: task._id, status: 'running' },
    { $set: { status: 'failed', error: reason === 'cancel' ? 'cancelled by developer' : 'paused by developer', completedAt: new Date() } },
  );
  if (!task.executor || !executors) return;
  if (task.executor === 'cloud') await executors.cancelCloud(String(task._id), reason);
  else executors.cancelOnMachine(task.executor, String(task._id), reason);
}

export async function retryTask(taskId: string, userId: unknown): Promise<TaskDoc> {
  const task = await Task.findById(taskId).lean<TaskDoc>();
  if (!task) throw new HttpError(404, 'Task not found');
  if (!['FAILED', 'NEEDS_ATTENTION', 'PAUSED'].includes(task.status)) throw new HttpError(409, `Cannot retry a ${task.status} task`);
  await Task.updateOne({ _id: taskId }, { $inc: { retryCount: task.status === 'PAUSED' ? 0 : 1 } });
  return enqueueTask(taskId, userId, task.status === 'PAUSED' ? 'Resumed' : 'Retry requested');
}

export async function decideApproval(approvalId: string, userId: unknown, approve: boolean, comment?: string) {
  const approval = await Approval.findOneAndUpdate(
    { _id: approvalId, status: 'pending' },
    { $set: { status: approve ? 'approved' : 'rejected', approvedBy: userId, comment, decidedAt: new Date() } },
    { returnDocument: 'after' },
  ).lean();
  if (!approval) throw new HttpError(409, 'Approval not found or already decided');
  await recordActivity({ taskId: approval.taskId, projectId: approval.projectId, userId, eventType: 'approval.decided', message: `${approval.action} ${approve ? 'approved' : 'rejected'}${comment ? `: ${comment}` : ''}` });
  approvalWaiters.get(String(approval._id))?.(approve);
  if (approval.action === 'merge_default_branch') {
    if (approve) await evaluateMerge(String(approval.taskId));
    else {
      const task = await Task.findById(approval.taskId).lean<TaskDoc>();
      if (task?.status === 'WAITING_FOR_APPROVAL') await transitionTask(task._id, 'COMPLETED', { message: 'Merge rejected by developer; PR left open', userId });
    }
  }
  return approval;
}

// ---------- Recovery ----------

/**
 * Called on startup: cloud tasks that were mid-run belonged to the previous
 * process and can no longer report, so they go back to the queue (spec §20 #18).
 */
export async function recoverInterruptedTasks(): Promise<number> {
  const stuck = await Task.find({ executor: 'cloud', status: { $in: [...ACTIVE_STATUSES] } }).lean<TaskDoc[]>();
  for (const t of stuck) {
    await transitionTask(t._id, 'QUEUED', { message: 'Recovered after worker restart', set: { executor: null } }).catch(() => undefined);
  }
  await Task.updateMany({ executor: 'cloud', status: 'QUEUED' }, { $set: { executor: null } });
  await AgentExecution.updateMany({ status: 'running', executor: 'cloud' }, { $set: { status: 'failed', error: 'worker restarted', completedAt: new Date() } });
  return stuck.length;
}

/** Local machine gone for longer than the grace period: requeue its tasks. */
/** Put a machine's interrupted tasks back in the queue and close their open agent sessions. */
async function requeueInterrupted(tasks: TaskDoc[], message: string): Promise<void> {
  for (const t of tasks) {
    await AgentExecution.updateMany({ taskId: t._id, status: 'running' }, { $set: { status: 'failed', error: message, completedAt: new Date() } });
    if (t.status === 'QUEUED') await Task.updateOne({ _id: t._id }, { $set: { executor: null } });
    else await transitionTask(t._id, 'QUEUED', { message, set: { executor: null } }).catch(() => undefined);
  }
}

export async function requeueMachineTasks(machineId: string): Promise<number> {
  const tasks = await Task.find({ executor: machineId, status: { $in: ['QUEUED', ...ACTIVE_STATUSES] } }).lean<TaskDoc[]>();
  await requeueInterrupted(tasks, `Machine ${machineId} disconnected; requeued`);
  await Machine.updateOne({ _id: machineId }, { $set: { status: 'offline' } });
  void dispatch();
  return tasks.length;
}

/**
 * On (re)connect the agent reports the tasks it is really running. Any other
 * active task the database assigns to this machine was interrupted (agent or
 * PC restart, or a backend restart that lost the disconnect grace timer) and
 * would otherwise stay RUNNING forever: requeue it.
 */
export async function reconcileMachineTasks(machineId: string, runningTaskIds: string[]): Promise<number> {
  const tasks = await Task.find({ executor: machineId, status: { $in: [...ACTIVE_STATUSES] }, _id: { $nin: runningTaskIds.filter((id) => /^[0-9a-f]{24}$/i.test(id)) } }).lean<TaskDoc[]>();
  if (!tasks.length) return 0;
  await requeueInterrupted(tasks, 'Interrupted (machine or server restarted); requeued');
  logger.warn({ machineId, tasks: tasks.map((t) => String(t._id)) }, 'requeued tasks the machine is no longer running');
  return tasks.length;
}

/** CI poller: re-check PR state for tasks waiting on CI/approval. */
export async function pollWaitingTasks(): Promise<void> {
  const waiting = await Task.find({ status: 'WAITING_FOR_APPROVAL', pullRequestNumber: { $ne: null } }, { _id: 1 }).lean();
  for (const t of waiting) await evaluateMerge(String(t._id)).catch((err) => logger.warn({ err: err.message }, 'merge evaluation failed'));
}
