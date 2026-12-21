import type { ExecutionOutcome } from '@devos/shared';
import { AgentExecution, filter, Report, Task, type TaskDoc } from '../models/index.js';

function line(label: string, value: string) {
  return `${label}: ${value}`;
}

/**
 * Build the final task report (spec §6 step 10) only from recorded facts:
 * a check that did not run is reported as "not run", never as passed.
 */
export async function generateTaskReport(taskId: unknown): Promise<InstanceType<typeof Report>> {
  const task = await Task.findById(taskId).populate<{ projectId: { name: string; _id: unknown } }>('projectId', 'name').lean<TaskDoc & { projectId: { name: string; _id: unknown } }>();
  if (!task) throw new Error('task not found');
  const outcome = (task.result ?? {}) as Partial<ExecutionOutcome> & { merge?: { merged: boolean; sha?: string; blockers?: string[] } };
  const executions = await AgentExecution.find(filter({ taskId })).sort({ startedAt: 1 }).lean();

  const usage = executions.reduce(
    (acc, e) => {
      const u = (e.usage ?? {}) as Record<string, number>;
      acc.inputTokens += u.inputTokens ?? 0;
      acc.outputTokens += u.outputTokens ?? 0;
      acc.costUsd += u.costUsd ?? 0;
      acc.durationMs += u.durationMs ?? 0;
      return acc;
    },
    { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 },
  );

  const checks = (outcome.checks ?? []).filter((c) => c.name !== 'install');
  const lastByName = new Map(checks.map((c) => [c.name, c]));
  const checkLines = ['lint', 'typecheck', 'test', 'build'].map((n) => {
    const c = lastByName.get(n as never);
    return `- ${n}: ${c ? (c.status === 'skipped' ? 'not run (no command configured)' : c.status) : 'not run'}`;
  });

  const agentLines = [...new Map(executions.map((e) => [e.agentType, e])).values()].map(
    (e) => `- ${e.agentType}: ${e.status}${e.agentType === 'reviewing' && outcome.review ? ` (verdict ${outcome.review.verdict})` : ''}`,
  );

  const git = outcome.git;
  const merge = outcome.merge;
  const errors = [outcome.error, ...(merge?.blockers ?? [])].filter(Boolean) as string[];
  const files = git?.changedFiles ?? [];

  const markdown = [
    `# TASK: ${task.title}`,
    '',
    line('Status', task.status),
    line('Project', task.projectId?.name ?? ''),
    line('Execution', `${task.executionMode}${task.executor ? ` (${task.executor})` : ''}`),
    '',
    '## Agents',
    ...(agentLines.length ? agentLines : ['- none ran']),
    '',
    '## Files modified',
    ...(files.length ? files.map((f) => `- ${f}`) : ['- none']),
    '',
    '## Checks',
    ...checkLines,
    `- automated repair attempts: ${outcome.repairAttempts ?? 0}`,
    '',
    '## Review',
    outcome.review ? `${outcome.review.verdict.toUpperCase()}: ${outcome.review.summary}` : 'Not run',
    ...(outcome.review?.findings ?? []).map((f) => `- [${f.severity}] ${f.file ?? ''}${f.line ? `:${f.line}` : ''} ${f.message}`),
    '',
    '## GitHub',
    `- Branch: ${git?.branch ?? task.branchName ?? 'n/a'}`,
    `- Commit: ${git?.commitSha ?? 'none'}`,
    `- Pushed (verified on remote): ${git?.pushed ? 'yes' : 'no'}`,
    `- Pull request: ${task.pullRequestUrl ?? 'not created'}`,
    `- CI: ${task.ciState}`,
    `- Merge: ${merge?.merged ? `merged (${merge.sha})` : 'not merged'}`,
    '',
    '## Usage',
    `- Tokens: ${usage.inputTokens} in / ${usage.outputTokens} out`,
    `- Estimated cost: $${usage.costUsd.toFixed(4)}`,
    `- Agent time: ${Math.round(usage.durationMs / 1000)}s`,
    ...(errors.length ? ['', '## Errors / blockers', ...errors.map((e) => `- ${e}`)] : []),
  ].join('\n');

  const summary =
    task.status === 'COMPLETED'
      ? merge?.merged
        ? 'Implemented, verified and merged.'
        : task.pullRequestUrl
          ? 'Implemented and verified; pull request ready.'
          : git?.pushed
            ? 'Implemented and verified; branch pushed (no pull request yet).'
            : git?.commitSha
              ? 'Implemented and verified; committed locally, not pushed.'
              : 'Implemented and verified; no changes to commit.'
      : `${task.status}: ${task.statusMessage || outcome.error || ''}`.trim();

  return Report.findOneAndUpdate(
    { taskId: task._id },
    {
      $set: {
        projectId: task.projectId?._id,
        status: task.status,
        summary,
        markdown,
        changedFiles: files,
        testResults: checks,
        reviewResults: outcome.review,
        gitResults: { ...git, pullRequestUrl: task.pullRequestUrl, ciState: task.ciState, merge },
        agents: executions.map((e) => ({ agent: e.agentType, status: e.status, usage: e.usage, sessionId: e.sessionId })),
        usage,
        errors,
        generatedAt: new Date(),
      },
    },
    { upsert: true, returnDocument: 'after' },
  ) as unknown as Promise<InstanceType<typeof Report>>;
}
