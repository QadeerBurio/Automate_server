import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import path from 'node:path';
import { ClaudeCodeProvider, runInSandbox, runPipeline, WorkspaceManager, type AgentProvider } from '@devos/engine';
import { env } from '../config/env.js';
import { Project, Task, type ProjectDoc, type TaskDoc } from '../models/index.js';
import { buildJob, handleExecutionEvent, handleOutcome, pollWaitingTasks, requestCommandApproval } from '../orchestrator/coordinator.js';
import { issueTaskToken, readTaskUsage, revokeTaskToken } from '../broker/llmBroker.js';
import { logger } from '../utils/index.js';

/**
 * BullMQ queues (spec §9): `execution` runs cloud tasks in this process's
 * worker; `maintenance` runs the CI/merge poller every 2 minutes.
 *
 * Isolation (CLOUD_SANDBOX): every task gets a fresh git clone. With
 * `process` the pipeline runs in a separate runner process; with `docker` in
 * a container with memory/CPU/pid limits, all capabilities dropped and a
 * configurable network. `none` runs it inside the API process.
 */
const running = new Map<string, AbortController>();

export interface QueueOverrides {
  /** Tests inject a scripted provider and a workspace manager (e.g. allowing file:// remotes). */
  provider?: AgentProvider;
  workspaces?: WorkspaceManager;
  sandbox?: 'none' | 'process' | 'docker';
}

/** Fail a cloud task the worker could not run, so it never stays QUEUED with no one working on it. */
async function failCloudTask(taskId: string, error: string): Promise<void> {
  await handleOutcome({ taskId, status: 'failed', error, agentRuns: [], checks: [], repairAttempts: 0 }, 'cloud').catch((err) =>
    logger.error({ taskId, err: (err as Error).message }, 'could not mark crashed task failed'),
  );
}

/**
 * On startup no cloud task is running in this process (interrupted ones are
 * requeued), so any devos-task container still alive belongs to a crashed
 * backend: remove it instead of letting it run on unsupervised.
 */
async function reapOrphanSandboxes(): Promise<void> {
  const { spawn } = await import('node:child_process');
  const run = (args: string[]) =>
    new Promise<string>((resolve) => {
      const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let out = '';
      p.stdout.on('data', (d: Buffer) => (out += d.toString()));
      p.on('error', () => resolve(''));
      p.on('close', () => resolve(out.trim()));
    });
  const ids = (await run(['ps', '-aq', '--filter', 'label=devos.task'])).split(/\s+/).filter(Boolean);
  if (!ids.length) return;
  await run(['rm', '-f', '-v', ...ids]);
  logger.warn({ count: ids.length }, 'removed sandbox containers left by a previous backend process');
}

export function createQueues(overrides: QueueOverrides = {}) {
  const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  // ioredis prints every failed reconnect when no listener exists (thousands of lines
  // while Redis is down). Log the outage once a minute and the recovery once.
  let lastRedisError = 0;
  let redisDown = false;
  const onRedisError = (err: Error) => {
    redisDown = true;
    if (Date.now() - lastRedisError > 60_000) {
      lastRedisError = Date.now();
      logger.error({ err: err.message }, 'Redis unavailable: cloud queue paused, retrying');
    }
  };
  connection.on('error', onRedisError);
  connection.on('ready', () => {
    if (redisDown) logger.info('Redis connection restored');
    redisDown = false;
  });
  const execution = new Queue('execution', { connection });
  const maintenance = new Queue('maintenance', { connection });
  const workspaces = overrides.workspaces ?? new WorkspaceManager(path.resolve(env.CLOUD_WORKSPACE_ROOT));
  const provider = overrides.provider ?? new ClaudeCodeProvider({ model: env.CLAUDE_MODEL });
  const sandbox = overrides.sandbox ?? env.CLOUD_SANDBOX;
  /**
   * Tasks with a job in progress in this process. Checked and set before the
   * first await, so two jobs for one task (a stalled job re-run by BullMQ plus
   * the job queued by restart recovery) can never run the pipeline twice.
   */
  const inflight = new Set<string>();

  const worker = new Worker(
    'execution',
    async (job: Job<{ taskId: string }>) => {
      const taskId = job.data.taskId;
      if (inflight.has(taskId)) {
        logger.warn({ taskId, jobId: job.id }, 'duplicate execution job ignored: task already running');
        return;
      }
      inflight.add(taskId);
      try {
        await runJob(taskId);
      } catch (err) {
        await failCloudTask(taskId, `Worker error: ${(err as Error).message}`);
        throw err; // BullMQ records the job as failed
      } finally {
        inflight.delete(taskId);
      }
    },
    { connection, concurrency: env.GLOBAL_CONCURRENCY, lockDuration: 120_000 },
  );

  async function runJob(taskId: string): Promise<void> {
    {
      const task = await Task.findById(taskId).lean<TaskDoc>();
      if (!task || task.executor !== 'cloud' || task.status !== 'QUEUED') return; // cancelled or reassigned meanwhile
      const project = await Project.findById(task.projectId).lean<ProjectDoc>();
      if (!project) {
        await failCloudTask(taskId, 'Project no longer exists');
        return;
      }
      const execJob = await buildJob(task, project);
      if (!task.branchName) await Task.updateOne({ _id: task._id }, { $set: { branchName: execJob.branchName } });
      const ctrl = new AbortController();
      running.set(execJob.taskId, ctrl);
      // API-key mode: the container gets a task-scoped broker token, never the reusable key.
      const brokerToken =
        sandbox === 'docker' && env.LLM_BROKER_URL
          ? await issueTaskToken(connection, { taskId: execJob.taskId, maxUsd: project.configuration?.maxBudgetUsd ?? env.LLM_TASK_BUDGET_USD }, env.SANDBOX_TIMEOUT_MS / 1000 + 600)
          : undefined;
      const brokerHost = env.LLM_BROKER_URL ? new URL(env.LLM_BROKER_URL).hostname : undefined;
      // Events are applied in order through a promise chain so status transitions never race.
      let chain = Promise.resolve();
      try {
        const emit = (e: import('@devos/shared').ExecutionEvent) => {
          chain = chain.then(() => handleExecutionEvent(e, 'cloud')).catch((err) => logger.warn({ err }, 'event handling failed'));
        };
        const requestApproval = (r: import('@devos/shared').CommandApprovalRequest) => requestCommandApproval(r, 'cloud');
        const outcome =
          sandbox === 'none'
            ? await runPipeline(execJob, { provider, workspaces, requestApproval, emit }, ctrl.signal)
            : await runInSandbox(
                execJob,
                {
                  driver: sandbox,
                  image: env.DOCKER_RUNNER_IMAGE,
                  memory: env.DOCKER_MEMORY,
                  cpus: env.DOCKER_CPUS,
                  network: env.DOCKER_NETWORK,
                  proxy: env.SANDBOX_PROXY || undefined,
                  timeoutMs: env.SANDBOX_TIMEOUT_MS,
                  workspaceRoot: path.resolve(env.CLOUD_WORKSPACE_ROOT),
                  ...(brokerToken
                    ? { secretEnv: { ANTHROPIC_API_KEY: brokerToken, ANTHROPIC_BASE_URL: env.LLM_BROKER_URL! }, noProxyHosts: [brokerHost!] }
                    : {}),
                },
                { emit, requestApproval, log: (line) => logger.info({ taskId: execJob.taskId }, line) },
                ctrl.signal,
              );
        await chain;
        await handleOutcome(outcome, 'cloud');
      } finally {
        running.delete(execJob.taskId);
        if (brokerToken) {
          await revokeTaskToken(connection, brokerToken).catch((err) => logger.error({ taskId, err: (err as Error).message }, 'could not revoke broker token'));
          const usage = await readTaskUsage(connection, execJob.taskId).catch(() => undefined);
          if (usage) await Task.updateOne({ _id: execJob.taskId }, { $set: { llmUsage: usage } }).catch(() => undefined);
        }
      }
    }
  }
  worker.on('failed', (job, err) => logger.error({ taskId: job?.data.taskId, err: err.message }, 'execution job crashed'));

  if (sandbox === 'docker') void reapOrphanSandboxes();
  const maintenanceWorker = new Worker('maintenance', async () => pollWaitingTasks(), { connection, concurrency: 1 });
  // BullMQ prints connection errors to the console unless each queue/worker has a listener.
  execution.on('error', onRedisError);
  maintenance.on('error', onRedisError);
  worker.on('error', onRedisError);
  maintenanceWorker.on('error', onRedisError);
  void maintenance.upsertJobScheduler('ci-poll', { every: 120_000 }, { name: 'ci-poll' });

  return {
    /** The BullMQ execution queue (exposed for health checks and tests). */
    execution,
    async enqueueCloud(taskId: string) {
      // jobId includes a timestamp so a retried task gets a fresh job.
      await execution.add('run', { taskId }, { jobId: `${taskId}-${Date.now()}`, attempts: 1, removeOnComplete: 1000, removeOnFail: 1000 });
    },
    async cancelCloud(taskId: string, reason?: 'cancel' | 'pause') {
      running.get(taskId)?.abort(reason);
    },
    async close() {
      for (const c of running.values()) c.abort();
      // A graceful close needs Redis; when it is unreachable, give up after 10 s so shutdown never hangs.
      const graceful = Promise.allSettled([worker.close(), maintenanceWorker.close(), execution.close(), maintenance.close()]);
      const timedOut = await Promise.race([graceful.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 10_000).unref())]);
      if (timedOut) {
        logger.warn('queue close timed out (Redis unreachable); forcing');
        void worker.close(true);
        void maintenanceWorker.close(true);
      }
      connection.disconnect();
    },
  };
}
