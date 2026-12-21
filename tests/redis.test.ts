/**
 * Real Redis + BullMQ integration: the production queue module (createQueues)
 * with a real Redis, real MongoDB (in-memory server), real git and a bare
 * file:// "remote". Only the AI provider is scripted.
 *
 * Skipped when no Redis answers at REDIS_TEST_URL (default
 * redis://127.0.0.1:6379/15 — database 15, so a running DevOS backend on
 * database 0 never picks up these jobs).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import type { AgentRunResult } from '@devos/shared';

const REDIS_URL = process.env.REDIS_TEST_URL ?? 'redis://127.0.0.1:6379/15';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'redis-test-secret-that-is-at-least-32-characters';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.REDIS_URL = REDIS_URL;
process.env.GLOBAL_CONCURRENCY = '2';
delete process.env.GITHUB_TOKEN;
delete process.env.GITHUB_APP_ID;

async function redisUp(): Promise<boolean> {
  const u = new URL(REDIS_URL);
  return new Promise((resolve) => {
    const s = net.connect(Number(u.port || 6379), u.hostname, () => {
      s.end();
      resolve(true);
    });
    s.on('error', () => resolve(false));
    s.setTimeout(1000, () => {
      s.destroy();
      resolve(false);
    });
  });
}
const available = await redisUp();

const PLAN = {
  summary: 'Add hello.txt',
  steps: [{ id: '1', title: 'hello', agent: 'coding', description: 'add hello.txt', dependsOn: [] }],
  expectedFiles: ['hello.txt'],
  acceptanceCriteria: ['hello.txt exists'],
  testingRequirements: ['test passes'],
  complexity: 'low',
  risk: 'low',
  risks: [],
};

// Inside the project folder (git-ignored), not the system temp dir.
const tmp = path.resolve('.devos-data', `redis-test-${process.pid}`);
let mongod: import('mongodb-memory-server').MongoMemoryServer;
let mongoose: typeof import('mongoose').default;
let models: typeof import('../backend/src/models/index.js');
let coord: typeof import('../backend/src/orchestrator/coordinator.js');
let queuesMod: typeof import('../backend/src/queues/execution.js');
let queues: ReturnType<typeof import('../backend/src/queues/execution.js').createQueues>;
let engine: typeof import('@devos/engine');
let userId: unknown;
let remoteUrl: string;
const planningCalls = new Map<string, number>();

const provider = {
  name: 'scripted',
  async run(req: { agent: string; cwd: string }): Promise<AgentRunResult> {
    const r: AgentRunResult = {
      agent: req.agent as never,
      ok: true,
      text: 'done',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0, durationMs: 1 },
      denials: [],
    };
    const taskId = path.basename(req.cwd);
    if (req.agent === 'planning') {
      planningCalls.set(taskId, (planningCalls.get(taskId) ?? 0) + 1);
      await new Promise((res) => setTimeout(res, 300)); // long enough for a duplicate job to overlap
      r.structured = PLAN;
    }
    if (req.agent === 'coding') await fs.writeFile(path.join(req.cwd, 'hello.txt'), 'hello\n');
    if (req.agent === 'reviewing') r.structured = { verdict: 'pass', summary: 'ok', requirementsMet: true, findings: [] };
    return r;
  },
};

function startQueues() {
  const workspaces = new engine.WorkspaceManager(path.join(tmp, 'ws'), [], { allowFileRemotes: true });
  queues = queuesMod.createQueues({ provider: provider as never, workspaces, sandbox: 'none' });
  coord.setExecutors({
    enqueueCloud: queues.enqueueCloud,
    cancelCloud: queues.cancelCloud,
    offerToMachine: async () => false,
    cancelOnMachine: () => undefined,
    onlineMachines: () => new Map(),
  });
}

async function newTask(repositoryUrl = remoteUrl, title = 'Add hello') {
  const project = await models.Project.create({
    name: `p-${crypto.randomUUID().slice(0, 6)}`,
    createdBy: userId,
    executionMode: 'cloud',
    repositoryUrl,
    defaultBranch: 'main',
    configuration: { testCommand: 'node -e "require(\'fs\').accessSync(\'hello.txt\')"', installCommand: 'node -e "0"', maxRepairAttempts: 0 },
  });
  const task = await models.Task.create({ projectId: project._id, title, description: 'Create hello.txt containing hello.', executionMode: 'cloud', status: 'PENDING', createdBy: userId });
  return { projectId: String(project._id), taskId: String(task._id) };
}

async function waitFor(taskId: string, statuses: string[], timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const t = await models.Task.findById(taskId).lean();
    if (t && statuses.includes(t.status as string) && !t.executor) return t;
    if (Date.now() > end) throw new Error(`task ${taskId} still ${t?.status} (executor ${t?.executor}) after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function jobsFor(taskId: string) {
  const jobs = await queues.execution.getJobs(['completed', 'failed', 'active', 'waiting', 'delayed']);
  return Promise.all(jobs.filter((j) => j.data.taskId === taskId).map(async (j) => ({ id: j.id, state: await j.getState() })));
}

describe.skipIf(!available)('Redis + BullMQ (real)', () => {
  beforeAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
    await fs.mkdir(tmp, { recursive: true });
    engine = await import('@devos/engine');
    // Bare "remote" with one commit on main.
    const seed = path.join(tmp, 'seed');
    const bare = path.join(tmp, 'remote.git');
    await fs.mkdir(seed, { recursive: true });
    await engine.git(['init', '-b', 'main'], { cwd: seed });
    await fs.writeFile(path.join(seed, 'README.md'), '# demo\n');
    await engine.git(['add', '-A'], { cwd: seed });
    await engine.git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: seed });
    await engine.git(['clone', '--bare', seed, bare], { cwd: tmp });
    remoteUrl = 'file:///' + bare.replace(/\\/g, '/');

    const { MongoMemoryServer } = await import('mongodb-memory-server');
    mongod = await MongoMemoryServer.create();
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(mongod.getUri());
    models = await import('../backend/src/models/index.js');
    coord = await import('../backend/src/orchestrator/coordinator.js');
    queuesMod = await import('../backend/src/queues/execution.js');
    userId = (await models.User.create({ name: 'u', email: 'u@example.com', passwordHash: 'x', role: 'admin' }))._id;

    startQueues();
    await queues.execution.obliterate({ force: true }); // database 15 only
  }, 180_000);

  afterAll(async () => {
    await queues?.execution.obliterate({ force: true }).catch(() => undefined);
    await queues?.close();
    await mongoose?.disconnect();
    await mongod?.stop();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  });

  it('runs a cloud task through the queue and worker to a verified push', async () => {
    const { taskId } = await newTask();
    await coord.enqueueTask(taskId, userId);
    const t = await waitFor(taskId, ['COMPLETED', 'FAILED', 'NEEDS_ATTENTION']);
    expect(t.status).toBe('COMPLETED');
    expect(t.statusMessage).toMatch(/pushed; pull request not created \(GitHub API not configured\)/);
    const bare = path.join(tmp, 'remote.git');
    const remoteSha = await engine.git(['rev-parse', `refs/heads/${t.branchName}`], { cwd: bare });
    expect(remoteSha).toBe(t.headSha);
    expect(await jobsFor(taskId)).toEqual([expect.objectContaining({ state: 'completed' })]);
  }, 60_000);

  it('records a failed run as FAILED and retries it through a fresh job', async () => {
    const { taskId } = await newTask('file:///does/not/exist.git', 'Broken repo');
    await coord.enqueueTask(taskId, userId);
    const failed = await waitFor(taskId, ['FAILED', 'COMPLETED']);
    expect(failed.status).toBe('FAILED');
    expect(failed.statusMessage).toMatch(/clone|exist|repository/i);

    await coord.retryTask(taskId, userId);
    const again = await waitFor(taskId, ['FAILED', 'COMPLETED']);
    expect(again.status).toBe('FAILED');
    expect(again.retryCount).toBe(1);
    const jobs = await jobsFor(taskId);
    expect(jobs).toHaveLength(2);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(2);
  }, 60_000);

  it('fails the task (never leaves it stuck) when the worker itself crashes', async () => {
    const { projectId, taskId } = await newTask();
    // An undecryptable secret makes buildJob throw inside the worker.
    await models.Project.updateOne({ _id: projectId }, { $set: { secrets: [{ key: 'K', value: 'not-valid-ciphertext' }] } });
    await coord.enqueueTask(taskId, userId);
    const t = await waitFor(taskId, ['FAILED', 'COMPLETED']);
    expect(t.status).toBe('FAILED');
    expect(t.statusMessage).toMatch(/Worker error/);
    await new Promise((r) => setTimeout(r, 300));
    expect(await jobsFor(taskId)).toEqual([expect.objectContaining({ state: 'failed' })]);
  }, 60_000);

  it('runs the pipeline once even when two jobs exist for one task', async () => {
    const { taskId } = await newTask(remoteUrl, 'Duplicate job');
    await coord.enqueueTask(taskId, userId);
    await queues.enqueueCloud(taskId); // a second job for the same task (as after a stalled-job re-run)
    const t = await waitFor(taskId, ['COMPLETED', 'FAILED', 'NEEDS_ATTENTION']);
    expect(t.status).toBe('COMPLETED');
    await new Promise((r) => setTimeout(r, 500));
    expect(planningCalls.get(taskId)).toBe(1);
  }, 60_000);

  it('recovers a task interrupted by a worker restart', async () => {
    const { taskId } = await newTask(remoteUrl, 'Interrupted');
    // Simulate a crash mid-run: the task was RUNNING on the cloud worker when the process died.
    await models.Task.updateOne({ _id: taskId }, { $set: { status: 'RUNNING', executor: 'cloud' } });
    await queues.close();
    startQueues(); // "restart": new Redis connection, new workers
    expect(await coord.recoverInterruptedTasks()).toBe(1);
    await coord.dispatch();
    const t = await waitFor(taskId, ['COMPLETED', 'FAILED', 'NEEDS_ATTENTION']);
    expect(t.status).toBe('COMPLETED');
  }, 60_000);
});
