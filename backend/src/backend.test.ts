import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import type { ExecutionJob, ExecutionOutcome } from '@devos/shared';

// Env must exist before the app modules load (they validate it at import time).
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.GITHUB_WEBHOOK_SECRET = 'whsec';
delete process.env.GITHUB_TOKEN;
delete process.env.GITHUB_APP_ID;

type Mods = {
  request: typeof import('supertest').default;
  mongoose: typeof import('mongoose').default;
  app: import('express').Express;
  models: typeof import('./models/index.js');
  coord: typeof import('./orchestrator/coordinator.js');
  utils: typeof import('./utils/index.js');
};
let m: Mods;
let mongod: import('mongodb-memory-server').MongoMemoryServer;

const offered: ExecutionJob[] = [];
const cloudQueued: string[] = [];
const cancelled: string[] = [];
const stopReasons: string[] = [];
const machines = new Map<string, { running: Set<string>; maxConcurrent: number }>();

beforeAll(async () => {
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  mongod = await MongoMemoryServer.create();
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(mongod.getUri());
  const { createApp } = await import('./app.js');
  m = {
    request: (await import('supertest')).default,
    mongoose,
    app: createApp(),
    models: await import('./models/index.js'),
    coord: await import('./orchestrator/coordinator.js'),
    utils: await import('./utils/index.js'),
  };
  m.coord.setExecutors({
    enqueueCloud: async (id) => void cloudQueued.push(id),
    cancelCloud: async (id) => void cancelled.push(id),
    offerToMachine: async (machineId, job) => {
      offered.push(job);
      machines.get(machineId)?.running.add(job.taskId);
      return true;
    },
    cancelOnMachine: (_mid, id, reason) => {
      cancelled.push(id);
      stopReasons.push(`${id}:${reason}`);
    },
    onlineMachines: () => machines,
  });
}, 180_000);

afterAll(async () => {
  await m?.mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  for (const c of Object.values(m.mongoose.connection.collections)) await c.deleteMany({});
  offered.length = 0;
  cloudQueued.length = 0;
  cancelled.length = 0;
  machines.clear();
});

async function bootstrap() {
  const res = await m.request(m.app).post('/api/auth/bootstrap').send({ name: 'Admin', email: 'admin@example.com', password: 'correct horse battery' });
  expect(res.status).toBe(201);
  return { token: res.body.token as string, userId: res.body.user.id as string };
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function setupLocalProject(token: string) {
  const mres = await m.request(m.app).post('/api/machines').set(auth(token)).send({ name: 'dev-pc' });
  expect(mres.status).toBe(201);
  expect(mres.body.token).toMatch(/^dvm_/);
  const machineId = mres.body.machine._id as string;
  const pres = await m.request(m.app).post('/api/projects').set(auth(token)).send({
    name: 'Demo',
    executionMode: 'local',
    localWorkspace: 'C:\\code\\demo',
    machineId,
    configuration: { testCommand: 'npm test' },
  });
  expect(pres.status).toBe(201);
  return { machineId, projectId: pres.body._id as string };
}

describe('auth & RBAC', () => {
  it('bootstraps the first admin once, then refuses', async () => {
    await bootstrap();
    const again = await m.request(m.app).post('/api/auth/bootstrap').send({ name: 'X', email: 'x@example.com', password: 'another long password' });
    expect(again.status).toBe(403);
  });
  it('logs in, rejects bad passwords with a generic error, and protects routes', async () => {
    await bootstrap();
    const bad = await m.request(m.app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'wrong' });
    expect(bad.status).toBe(401);
    const unknown = await m.request(m.app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'wrong' });
    expect(unknown.body.error).toBe(bad.body.error);
    const ok = await m.request(m.app).post('/api/auth/login').send({ email: 'admin@example.com', password: 'correct horse battery' });
    expect(ok.status).toBe(200);
    expect((await m.request(m.app).get('/api/projects')).status).toBe(401);
    expect((await m.request(m.app).get('/api/projects').set(auth('garbage'))).status).toBe(401);
    expect((await m.request(m.app).get('/api/projects').set(auth(ok.body.token))).status).toBe(200);
  });
  it('viewers cannot create tasks or decide approvals', async () => {
    const { token } = await bootstrap();
    await m.request(m.app).post('/api/users').set(auth(token)).send({ name: 'V', email: 'v@example.com', password: 'viewer password 1', role: 'viewer' });
    const v = await m.request(m.app).post('/api/auth/login').send({ email: 'v@example.com', password: 'viewer password 1' });
    expect((await m.request(m.app).post('/api/projects').set(auth(v.body.token)).send({ name: 'x' })).status).toBe(403);
    expect((await m.request(m.app).post('/api/approvals/000000000000000000000000/approve').set(auth(v.body.token)).send({})).status).toBe(403);
  });
  it('accepts a partial agentPermissions object and rejects unknown operations', async () => {
    const { token } = await bootstrap();
    const ok = await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: 'p', agentPermissions: { merge_default_branch: 'forbidden' } });
    expect(ok.status).toBe(201);
    expect(ok.body.agentPermissions.merge_default_branch).toBe('forbidden');
    const bad = await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: 'q', agentPermissions: { launch_rockets: 'automatic' } });
    expect(bad.status).toBe(400);
  });
  it('never returns password hashes', async () => {
    const { token } = await bootstrap();
    const res = await m.request(m.app).get('/api/users').set(auth(token));
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
  });
});

describe('projects', () => {
  it('validates input and rejects unknown fields', async () => {
    const { token } = await bootstrap();
    expect((await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: '' })).status).toBe(400);
    expect((await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: 'a', repositoryUrl: 'https://evil.com/x/y' })).status).toBe(400);
    expect((await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: 'a', createdBy: 'x' })).status).toBe(400);
  });
  it('stores secrets encrypted and only ever returns their keys', async () => {
    const { token } = await bootstrap();
    const { projectId } = await setupLocalProject(token);
    const put = await m.request(m.app).put(`/api/projects/${projectId}/secrets`).set(auth(token)).send({ secrets: [{ key: 'DATABASE_URL', value: 'mongodb://secret' }] });
    expect(put.body.secretKeys).toEqual(['DATABASE_URL']);
    const get = await m.request(m.app).get(`/api/projects/${projectId}`).set(auth(token));
    expect(JSON.stringify(get.body)).not.toContain('mongodb://secret');
    expect(get.body.secretKeys).toEqual(['DATABASE_URL']);
    const raw = await m.models.Project.findById(projectId).select('+secrets').lean();
    expect(raw!.secrets![0].value).not.toContain('secret');
    expect(m.utils.decrypt(raw!.secrets![0].value!)).toBe('mongodb://secret');
  });
});

describe('task lifecycle through the orchestrator', () => {
  async function createTask(token: string, projectId: string, extra: Record<string, unknown> = {}) {
    const res = await m.request(m.app).post('/api/tasks').set(auth(token)).send({ projectId, description: 'Add a sum function. Test it.', ...extra });
    expect(res.status).toBe(201);
    return res.body._id as string;
  }

  it('queues a task and dispatches it to the online machine with secrets for checks only', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    await m.request(m.app).put(`/api/projects/${projectId}/secrets`).set(auth(token)).send({ secrets: [{ key: 'API_KEY', value: 'k1' }] });
    machines.set(machineId, { running: new Set(), maxConcurrent: 1 });
    const taskId = await createTask(token, projectId);
    await m.coord.dispatch();
    expect(offered).toHaveLength(1);
    expect(offered[0].taskId).toBe(taskId);
    expect(offered[0].branchName).toMatch(/^devos\/add-a-sum-function-/);
    expect(offered[0].checkEnv).toEqual({ API_KEY: 'k1' });
    expect(offered[0].allowPush).toBe(false); // no repository configured
    const task = await m.models.Task.findById(taskId).lean();
    expect(task!.status).toBe('QUEUED');
    expect(task!.executor).toBe(machineId);
  });

  it('respects per-project concurrency and machine availability', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    await createTask(token, projectId);
    await m.coord.dispatch();
    expect(offered).toHaveLength(0); // machine offline
    machines.set(machineId, { running: new Set(), maxConcurrent: 5 });
    await createTask(token, projectId);
    await m.coord.dispatch();
    expect(offered).toHaveLength(1); // project maxConcurrentTasks = 1
  });

  it('holds a task until its dependencies complete', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    const first = await createTask(token, projectId, { autoStart: false });
    await createTask(token, projectId, { dependsOn: [first] });
    machines.set(machineId, { running: new Set(), maxConcurrent: 5 });
    await m.coord.dispatch();
    expect(offered).toHaveLength(0);
  });

  it('applies execution events, ignores events from the wrong executor, and finishes with a truthful report', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    machines.set(machineId, { running: new Set(), maxConcurrent: 1 });
    const taskId = await createTask(token, projectId);
    await m.coord.dispatch();
    const ev = (kind: string, extra: Record<string, unknown> = {}) => ({ taskId, kind, message: kind, at: new Date().toISOString(), ...extra }) as never;

    await m.coord.handleExecutionEvent(ev('status', { status: 'PLANNING' }), 'someone-else');
    expect((await m.models.Task.findById(taskId).lean())!.status).toBe('QUEUED');

    for (const s of ['PLANNING', 'RUNNING', 'TESTING']) await m.coord.handleExecutionEvent(ev('status', { status: s }), machineId);
    await m.coord.handleExecutionEvent(ev('agent_started', { agent: 'coding' }), machineId);
    await m.coord.handleExecutionEvent(ev('agent_finished', { agent: 'coding', data: { ok: true, usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.02, durationMs: 1000 } } }), machineId);
    // An illegal jump is rejected by the state machine.
    await m.coord.handleExecutionEvent(ev('status', { status: 'MERGING' }), machineId);
    expect((await m.models.Task.findById(taskId).lean())!.status).toBe('TESTING');

    const outcome: ExecutionOutcome = {
      taskId,
      status: 'succeeded',
      agentRuns: [],
      checks: [{ name: 'test', command: 'npm test', status: 'passed', exitCode: 0, durationMs: 10, outputTail: 'ok' }],
      repairAttempts: 0,
      git: { branch: 'devos/x', baseBranch: 'main', commitSha: 'abc123', pushed: false, changedFiles: ['sum.js'], diffStat: '' },
    };
    await m.coord.handleOutcome(outcome, machineId);
    const done = await m.models.Task.findById(taskId).lean();
    expect(done!.status).toBe('COMPLETED');
    expect(done!.completedAt).toBeTruthy();
    const report = await m.models.Report.findOne({ taskId }).lean();
    expect(report!.markdown).toContain('- test: passed');
    expect(report!.markdown).toContain('- lint: not run');
    expect(report!.markdown).toContain('Pushed (verified on remote): no');
    expect(report!.changedFiles).toEqual(['sum.js']);
    expect((report!.usage as { costUsd: number }).costUsd).toBeCloseTo(0.02);
    const history = await m.models.ActivityLog.find({ taskId, eventType: 'task.status' }).lean();
    expect(history.map((h) => h.metadata.to)).toEqual(['QUEUED', 'PLANNING', 'RUNNING', 'TESTING', 'REVIEWING', 'COMPLETED']);
  });

  it('marks needs_attention, supports retry, cancel and pause', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    machines.set(machineId, { running: new Set(), maxConcurrent: 3 });
    const taskId = await createTask(token, projectId);
    await m.coord.dispatch();
    await m.coord.handleExecutionEvent({ taskId, kind: 'status', status: 'PLANNING', message: '', at: '' }, machineId);
    await m.coord.handleOutcome({ taskId, status: 'needs_attention', agentRuns: [], checks: [], repairAttempts: 3, error: 'tests still failing' }, machineId);
    expect((await m.models.Task.findById(taskId).lean())!.status).toBe('NEEDS_ATTENTION');
    expect(await m.models.Notification.countDocuments({ level: 'warning' })).toBe(1);

    const retry = await m.request(m.app).post(`/api/tasks/${taskId}/retry`).set(auth(token));
    expect(retry.body.status).toBe('QUEUED');
    expect(retry.body.retryCount).toBe(1);
    await m.coord.dispatch();
    await m.coord.handleExecutionEvent({ taskId, kind: 'status', status: 'PLANNING', message: '', at: '' }, machineId);
    const pause = await m.request(m.app).post(`/api/tasks/${taskId}/pause`).set(auth(token));
    expect(pause.body.status).toBe('PAUSED');
    expect(cancelled).toContain(taskId);
    // A late result from the stopped run must not overwrite the paused state.
    await m.coord.handleOutcome({ taskId, status: 'cancelled', agentRuns: [], checks: [], repairAttempts: 0 }, machineId);
    expect((await m.models.Task.findById(taskId).lean())!.status).toBe('PAUSED');
    const cancel = await m.request(m.app).post(`/api/tasks/${taskId}/cancel`).set(auth(token));
    expect(cancel.body.status).toBe('CANCELLED');
    expect((await m.request(m.app).post(`/api/tasks/${taskId}/retry`).set(auth(token))).status).toBe(409);
  });

  it('recovers cloud tasks interrupted by a restart and requeues tasks of a vanished machine', async () => {
    const { token, userId } = await bootstrap();
    const project = await m.models.Project.create({ name: 'c', executionMode: 'cloud', repositoryUrl: 'https://github.com/o/r', createdBy: userId });
    const t = await m.models.Task.create({ projectId: project._id, title: 't', description: 'ddddd', executionMode: 'cloud', status: 'RUNNING', executor: 'cloud' });
    expect(await m.coord.recoverInterruptedTasks()).toBe(1);
    const after = await m.models.Task.findById(t._id).lean();
    expect(after!.status).toBe('QUEUED');
    expect(after!.executor).toBeNull();

    const { machineId, projectId } = await setupLocalProject(token);
    const lt = await m.models.Task.create({ projectId, title: 'l', description: 'ddddd', executionMode: 'local', status: 'TESTING', executor: machineId });
    expect(await m.coord.requeueMachineTasks(machineId)).toBe(1);
    expect((await m.models.Task.findById(lt._id).lean())!.status).toBe('QUEUED');
  });

  it('requeues tasks a reconnecting machine no longer runs (PC or server restart) and keeps the ones it does', async () => {
    const { token } = await bootstrap();
    const { machineId, projectId } = await setupLocalProject(token);
    const lost = await m.models.Task.create({ projectId, title: 'lost', description: 'ddddd', executionMode: 'local', status: 'RUNNING', executor: machineId });
    const kept = await m.models.Task.create({ projectId, title: 'kept', description: 'ddddd', executionMode: 'local', status: 'RUNNING', executor: machineId });
    const exec = await m.models.AgentExecution.create({ taskId: lost._id, agentType: 'coding', status: 'running', startedAt: new Date() });
    expect(await m.coord.reconcileMachineTasks(machineId, [String(kept._id)])).toBe(1);
    const l = await m.models.Task.findById(lost._id).lean();
    expect(l!.status).toBe('QUEUED');
    expect(l!.executor).toBeNull();
    expect((await m.models.AgentExecution.findById(exec._id).lean())!.status).toBe('failed');
    expect((await m.models.Task.findById(kept._id).lean())!.status).toBe('RUNNING');
    expect(await m.coord.reconcileMachineTasks(machineId, [String(kept._id)])).toBe(0);
  });

  it('rejects local tasks without a machine and cloud tasks without a repository', async () => {
    const { token } = await bootstrap();
    const p = await m.request(m.app).post('/api/projects').set(auth(token)).send({ name: 'bare' });
    expect((await m.request(m.app).post('/api/tasks').set(auth(token)).send({ projectId: p.body._id, description: 'do something useful' })).status).toBe(400);
    expect((await m.request(m.app).post('/api/tasks').set(auth(token)).send({ projectId: p.body._id, description: 'do something useful', executionMode: 'cloud' })).status).toBe(400);
  });
});

describe('approvals', () => {
  it('records decisions once and audits them', async () => {
    const { token, userId } = await bootstrap();
    const project = await m.models.Project.create({ name: 'p', createdBy: userId });
    const task = await m.models.Task.create({ projectId: project._id, title: 't', description: 'ddddd', executionMode: 'local', status: 'WAITING_FOR_APPROVAL' });
    const ap = await m.models.Approval.create({ taskId: task._id, projectId: project._id, action: 'merge_default_branch' });
    const rej = await m.request(m.app).post(`/api/approvals/${ap._id}/reject`).set(auth(token)).send({ comment: 'not yet' });
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe('rejected');
    expect((await m.models.Task.findById(task._id).lean())!.status).toBe('COMPLETED');
    expect((await m.request(m.app).post(`/api/approvals/${ap._id}/approve`).set(auth(token)).send({})).status).toBe(409);
    expect(await m.models.ActivityLog.countDocuments({ eventType: 'approval.decided' })).toBe(1);
  });
});

describe('cancel and pause', () => {
  it('closes open agent sessions and tells the executor why it was stopped', async () => {
    const { token, userId } = await bootstrap();
    const { machineId } = await setupLocalProject(token);
    const project = await m.models.Project.findOne({}).lean();
    for (const [action, reason] of [['cancel', 'cancel'], ['pause', 'pause']] as const) {
      const task = await m.models.Task.create({ projectId: project!._id, title: 't', description: 'ddddd', executionMode: 'local', status: 'PLANNING', executor: machineId });
      await m.models.AgentExecution.create({ taskId: task._id, agentType: 'planning', status: 'running', executor: machineId, startedAt: new Date() });
      stopReasons.length = 0;
      const res = await m.request(m.app).post(`/api/tasks/${task._id}/${action}`).set(auth(token)).send({});
      expect(res.status).toBe(200);
      expect(stopReasons).toEqual([`${task._id}:${reason}`]);
      const ex = await m.models.AgentExecution.findOne({ taskId: task._id }).lean();
      expect(ex!.status).toBe('failed');
      expect(ex!.error).toBe(reason === 'cancel' ? 'cancelled by developer' : 'paused by developer');
    }
    void userId;
  });
});

describe('risky command approvals (mid-session)', () => {
  async function runningTask(userId: string, agentPermissions?: Record<string, string>) {
    const project = await m.models.Project.create({ name: 'p', createdBy: userId, ...(agentPermissions ? { agentPermissions } : {}) });
    const task = await m.models.Task.create({ projectId: project._id, title: 't', description: 'ddddd', executionMode: 'local', status: 'RUNNING', executor: 'm1' });
    return String(task._id);
  }
  const req = (taskId: string) => ({ taskId, agent: 'coding' as const, tool: 'Bash', command: 'rm -rf build', reason: 'recursive delete' });

  it('waits for a developer and returns their decision', async () => {
    const { token, userId } = await bootstrap();
    const taskId = await runningTask(userId);
    const pending = m.coord.requestCommandApproval(req(taskId), 'm1');
    let ap: { _id: unknown } | null = null;
    for (let i = 0; i < 50 && !ap; i++) {
      ap = await m.models.Approval.findOne({ taskId, action: 'run_destructive_command' }).lean();
      if (!ap) await new Promise((r) => setTimeout(r, 20));
    }
    expect(ap).toBeTruthy();
    const res = await m.request(m.app).post(`/api/approvals/${ap!._id}/approve`).set(auth(token)).send({});
    expect(res.status).toBe(200);
    expect(await pending).toBe(true);
    expect((await m.models.Task.findById(taskId).lean())!.status).toBe('RUNNING');
  });

  it('is refused for a wrong executor and when the project forbids it', async () => {
    const { userId } = await bootstrap();
    const taskId = await runningTask(userId);
    expect(await m.coord.requestCommandApproval(req(taskId), 'other-machine')).toBe(false);
    const forbidden = await runningTask(userId, { run_destructive_command: 'forbidden' });
    expect(await m.coord.requestCommandApproval(req(forbidden), 'm1')).toBe(false);
    expect(await m.models.Approval.countDocuments({})).toBe(0);
  });
});

describe('operations endpoints', () => {
  it('serves readiness and Prometheus metrics', async () => {
    expect((await m.request(m.app).get('/ready')).status).toBe(200);
    const res = await m.request(m.app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/devos_tasks/);
  });
  it('flags machines running an older agent', async () => {
    const { token } = await bootstrap();
    const mres = await m.request(m.app).post('/api/machines').set(auth(token)).send({ name: 'old-pc' });
    await m.models.Machine.updateOne({ _id: mres.body.machine._id }, { $set: { agentVersion: '0.0.1' } });
    const list = await m.request(m.app).get('/api/machines').set(auth(token));
    expect(list.body[0]).toMatchObject({ agentVersion: '0.0.1', updateAvailable: true });
  });
});

describe('webhooks & crypto', () => {
  it('rejects unsigned and wrongly signed GitHub webhooks, accepts valid ones', async () => {
    const body = JSON.stringify({ zen: 'hi' });
    expect((await m.request(m.app).post('/webhooks/github').set('content-type', 'application/json').send(body)).status).toBe(401);
    expect((await m.request(m.app).post('/webhooks/github').set('content-type', 'application/json').set('x-hub-signature-256', 'sha256=deadbeef').send(body)).status).toBe(401);
    const sig = 'sha256=' + crypto.createHmac('sha256', 'whsec').update(body).digest('hex');
    const ok = await m.request(m.app).post('/webhooks/github').set('content-type', 'application/json').set('x-github-event', 'ping').set('x-hub-signature-256', sig).send(body);
    expect(ok.status).toBe(202);
  });
  it('encrypts with authentication (tampering is detected)', () => {
    const c = m.utils.encrypt('hello');
    expect(m.utils.decrypt(c)).toBe('hello');
    const parts = c.split(':');
    parts[3] = Buffer.from('jello').toString('base64');
    expect(() => m.utils.decrypt(parts.join(':'))).toThrow();
  });
});

describe('dashboard', () => {
  it('returns overview counts', async () => {
    const { token } = await bootstrap();
    const res = await m.request(m.app).get('/api/dashboard/overview').set(auth(token));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ projects: 0, completedTasks: 0, pendingApprovals: 0 });
    const sum = await m.request(m.app).get('/api/reports/summary?period=week').set(auth(token));
    expect(sum.status).toBe(200);
    expect(sum.body.period.days).toBe(7);
  });
});
