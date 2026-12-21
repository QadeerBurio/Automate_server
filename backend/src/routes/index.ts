import { Router, type Request } from 'express';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { z } from 'zod';
import { AGENT_OPERATIONS, AGENT_TYPES, EXECUTION_MODES, PRIORITIES, ROLES, TASK_STATUSES, taskBranchName } from '@devos/shared';
import { ActivityLog, Agent, AgentExecution, Approval, filter, Machine, Notification, Project, Report, Task, User, type ProjectDoc } from '../models/index.js';
import { authLimiter, requireAuth, requirePermission, signAccessToken, validateBody } from '../middleware/auth.js';
import { cancelTask, decideApproval, dispatch, enqueueTask, pauseTask, retryTask } from '../orchestrator/coordinator.js';
import { recordActivity } from '../services/activity.js';
import * as gh from '../services/github/github.js';
import { encrypt, HttpError, notFound, randomToken, sha256 } from '../utils/index.js';

const id = (req: Request, key = 'id') => {
  const v = String(req.params[key]);
  if (!mongoose.isValidObjectId(v)) throw new HttpError(400, 'Invalid id');
  return v;
};
const userId = (req: Request) => req.user!.id;

// ---------------- Validators ----------------
const commandField = z.string().max(500).optional();
const projectConfigSchema = z
  .object({
    model: z.string().max(100).optional(),
    instructions: z.string().max(20_000).optional(),
    installCommand: commandField,
    lintCommand: commandField,
    typecheckCommand: commandField,
    testCommand: commandField,
    buildCommand: commandField,
    trustRepoSettings: z.boolean().optional(),
    maxRepairAttempts: z.number().int().min(0).max(10).optional(),
    commandTimeoutMs: z.number().int().min(10_000).max(3_600_000).optional(),
    sessionTimeoutMs: z.number().int().min(60_000).max(4 * 3_600_000).optional(),
    maxBudgetUsd: z.number().positive().max(1000).optional(),
    maxConcurrentTasks: z.number().int().min(1).max(20).optional(),
    mergeMode: z.enum(['manual', 'automatic']).optional(),
    mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(),
    requireCi: z.boolean().optional(),
    requiredApprovingReviews: z.number().int().min(0).max(10).optional(),
    reviewers: z.array(z.string().max(100)).max(20).optional(),
    labels: z.array(z.string().max(50)).max(20).optional(),
  })
  .strict();

const projectSchema = z
  .object({
    name: z.string().min(1).max(120),
    description: z.string().max(5000).optional(),
    repositoryUrl: z.union([z.literal(''), z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/, 'Must be https://github.com/<owner>/<repo>')]).optional(),
    defaultBranch: z.string().regex(/^[\w./-]+$/).max(100).optional(),
    executionMode: z.enum(EXECUTION_MODES).optional(),
    localWorkspace: z.string().max(500).optional(),
    machineId: z.string().refine(mongoose.isValidObjectId).optional().nullable(),
    technologyStack: z.array(z.string().max(50)).max(30).optional(),
    configuration: projectConfigSchema.optional(),
    agentPermissions: z.partialRecord(z.enum(AGENT_OPERATIONS), z.enum(['automatic', 'approval_required', 'forbidden'])).optional(),
  })
  .strict();

const taskSchema = z
  .object({
    projectId: z.string().refine(mongoose.isValidObjectId, 'Invalid project id'),
    title: z.string().min(1).max(200).optional(),
    description: z.string().min(5).max(20_000),
    priority: z.enum(PRIORITIES).default('normal'),
    executionMode: z.enum(EXECUTION_MODES).optional(),
    approvalLevel: z.enum(['default', 'always', 'none']).default('default'),
    assignedAgents: z.array(z.enum(AGENT_TYPES)).min(1).optional(),
    dependsOn: z.array(z.string().refine(mongoose.isValidObjectId)).max(20).default([]),
    autoStart: z.boolean().default(true),
  })
  .strict();

// ---------------- Routers ----------------
export function apiRouter(): Router {
  const r = Router();

  // ----- Auth -----
  r.post(
    '/auth/bootstrap',
    authLimiter,
    validateBody(z.object({ name: z.string().min(1), email: z.string().email(), password: z.string().min(12) })),
    async (req, res) => {
      if ((await User.estimatedDocumentCount()) > 0) throw new HttpError(403, 'Already initialised; ask an admin for an account');
      const user = await User.create({ ...req.body, passwordHash: await bcrypt.hash(req.body.password, 12), role: 'admin' });
      await seedAgents();
      res.status(201).json({ token: signAccessToken({ id: String(user._id), role: 'admin', permissions: [], email: user.email }), user: publicUser(user) });
    },
  );
  r.get('/auth/status', async (_req, res) => {
    res.json({ initialised: (await User.estimatedDocumentCount()) > 0 });
  });
  r.post('/auth/login', authLimiter, validateBody(z.object({ email: z.string().email(), password: z.string().min(1) })), async (req, res) => {
    const user = await User.findOne({ email: req.body.email.toLowerCase() }).select('+passwordHash');
    // Same error for unknown user and wrong password.
    if (!user || !(await bcrypt.compare(req.body.password, user.passwordHash))) throw new HttpError(401, 'Invalid email or password');
    await recordActivity({ userId: user._id, eventType: 'auth.login', message: `${user.email} logged in` });
    res.json({ token: signAccessToken({ id: String(user._id), role: user.role as 'admin', permissions: user.permissions, email: user.email }), user: publicUser(user) });
  });

  r.use(requireAuth);
  r.get('/auth/me', async (req, res) => {
    const user = await User.findById(userId(req));
    if (!user) throw notFound('User');
    res.json(publicUser(user));
  });

  // ----- Users -----
  r.get('/users', requirePermission('users:manage'), async (_req, res) => {
    res.json((await User.find().sort({ createdAt: 1 })).map(publicUser));
  });
  r.post(
    '/users',
    requirePermission('users:manage'),
    validateBody(z.object({ name: z.string().min(1), email: z.string().email(), password: z.string().min(12), role: z.enum(ROLES) }).strict()),
    async (req, res) => {
      const user = await User.create({ ...req.body, passwordHash: await bcrypt.hash(req.body.password, 12) });
      await recordActivity({ userId: userId(req), eventType: 'user.created', message: `Created user ${user.email} (${user.role})` });
      res.status(201).json(publicUser(user));
    },
  );

  // ----- Dashboard -----
  r.get('/dashboard/overview', requirePermission('tasks:read'), async (_req, res) => {
    const since = new Date(Date.now() - 14 * 86_400_000);
    const [projects, statusCounts, pendingApprovals, runningAgents, recent, daily, prs] = await Promise.all([
      Project.countDocuments(),
      Task.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      Approval.countDocuments({ status: 'pending' }),
      AgentExecution.countDocuments({ status: 'running' }),
      ActivityLog.find().sort({ timestamp: -1 }).limit(20).lean(),
      AgentExecution.aggregate([
        { $match: { startedAt: { $gte: since } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$startedAt' } },
            runs: { $sum: 1 },
            succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
            failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } },
            cost: { $sum: { $ifNull: ['$usage.costUsd', 0] } },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Task.countDocuments({ pullRequestUrl: { $exists: true, $ne: null } }),
    ]);
    const counts = Object.fromEntries(statusCounts.map((s) => [s._id, s.n])) as Record<string, number>;
    const activeProjects = (await Task.distinct('projectId', { status: { $in: ['QUEUED', 'PLANNING', 'RUNNING', 'TESTING', 'REVIEWING', 'WAITING_FOR_APPROVAL', 'MERGING'] } })).length;
    const completed = counts.COMPLETED ?? 0;
    const failed = (counts.FAILED ?? 0) + (counts.NEEDS_ATTENTION ?? 0);
    res.json({
      projects,
      activeProjects,
      runningAgents,
      completedTasks: completed,
      failedTasks: failed,
      pendingApprovals,
      pullRequests: prs,
      successRate: completed + failed ? completed / (completed + failed) : null,
      statusCounts: counts,
      daily,
      recent,
    });
  });

  // ----- Projects -----
  r.get('/projects', requirePermission('projects:read'), async (_req, res) => {
    res.json(await Project.find().sort({ updatedAt: -1 }).lean());
  });
  r.post('/projects', requirePermission('projects:write'), validateBody(projectSchema), async (req, res) => {
    await assertMachineOwned(req.body.machineId, userId(req));
    const project = await Project.create({ ...req.body, createdBy: userId(req) });
    await recordActivity({ projectId: project._id, userId: userId(req), eventType: 'project.created', message: `Project ${project.name} created` });
    res.status(201).json(project);
  });
  r.get('/projects/:id', requirePermission('projects:read'), async (req, res) => {
    const project = await Project.findById(id(req)).select('+secrets').lean<ProjectDoc & { secrets?: { key: string }[] }>();
    if (!project) throw notFound('Project');
    const { secrets, ...rest } = project;
    res.json({ ...rest, secretKeys: (secrets ?? []).map((s) => s.key) });
  });
  r.patch('/projects/:id', requirePermission('projects:write'), validateBody(projectSchema.partial()), async (req, res) => {
    await assertMachineOwned(req.body.machineId, userId(req));
    const set: Record<string, unknown> = { ...req.body };
    if (req.body.configuration) {
      delete set.configuration;
      for (const [k, v] of Object.entries(req.body.configuration)) set[`configuration.${k}`] = v;
    }
    const project = await Project.findByIdAndUpdate(id(req), { $set: set }, { returnDocument: 'after', runValidators: true });
    if (!project) throw notFound('Project');
    await recordActivity({ projectId: project._id, userId: userId(req), eventType: 'project.updated', message: `Project settings changed: ${Object.keys(req.body).join(', ')}` });
    res.json(project);
  });
  r.put(
    '/projects/:id/secrets',
    requirePermission('projects:write'),
    validateBody(z.object({ secrets: z.array(z.object({ key: z.string().regex(/^[A-Z_][A-Z0-9_]*$/), value: z.string().max(10_000).optional() })).max(100) })),
    async (req, res) => {
      const project = await Project.findById(id(req)).select('+secrets');
      if (!project) throw notFound('Project');
      const existing = new Map((project.secrets ?? []).map((s) => [s.key, s.value]));
      // A key without a value keeps its stored value; omitted keys are removed.
      project.secrets = req.body.secrets.map((s: { key: string; value?: string }) => ({ key: s.key, value: s.value !== undefined ? encrypt(s.value) : existing.get(s.key) })).filter((s: { value?: string | null }) => s.value) as never;
      await project.save();
      await recordActivity({ projectId: project._id, userId: userId(req), eventType: 'project.secrets', message: `Secrets updated (${req.body.secrets.length} keys)` });
      res.json({ secretKeys: (project.secrets ?? []).map((s) => s.key) });
    },
  );
  r.get('/projects/:id/history', requirePermission('projects:read'), async (req, res) => {
    const pid = id(req);
    const [tasks, activity] = await Promise.all([
      Task.find({ projectId: pid }).sort({ createdAt: -1 }).limit(100).lean(),
      ActivityLog.find({ projectId: pid }).sort({ timestamp: -1 }).limit(200).lean(),
    ]);
    res.json({ tasks, activity });
  });

  // ----- GitHub -----
  r.get('/github/status', requirePermission('projects:read'), (_req, res) => {
    res.json({ configured: gh.githubConfigured() });
  });
  const repoOf = async (req: Request) => {
    const p = await Project.findById(id(req)).lean<ProjectDoc>();
    if (!p?.repositoryUrl) throw new HttpError(400, 'Project has no GitHub repository');
    return gh.parseRepoUrl(p.repositoryUrl);
  };
  r.get('/projects/:id/github/repo', requirePermission('projects:read'), async (req, res) => res.json(await gh.getRepoInfo(await repoOf(req))));
  r.get('/projects/:id/github/branches', requirePermission('projects:read'), async (req, res) => res.json(await gh.listBranches(await repoOf(req))));
  r.get('/projects/:id/github/commits', requirePermission('projects:read'), async (req, res) =>
    res.json(await gh.listCommits(await repoOf(req), String(req.query.branch ?? 'main'))),
  );
  r.get('/projects/:id/github/runs', requirePermission('projects:read'), async (req, res) =>
    res.json(await gh.listWorkflowRuns(await repoOf(req), req.query.branch ? String(req.query.branch) : undefined)),
  );
  r.post('/projects/:id/github/runs/:runId/rerun', requirePermission('tasks:control'), async (req, res) => {
    await gh.rerunFailedJobs(await repoOf(req), Number(req.params.runId));
    await recordActivity({ projectId: id(req), userId: userId(req), eventType: 'github.rerun', message: `Re-ran failed jobs of run ${req.params.runId}` });
    res.status(202).json({ ok: true });
  });
  r.get('/projects/:id/github/pulls/:number/comments', requirePermission('projects:read'), async (req, res) =>
    res.json(await gh.listPullComments(await repoOf(req), Number(req.params.number))),
  );
  r.get('/projects/:id/github/deployments', requirePermission('projects:read'), async (req, res) => res.json(await gh.listDeployments(await repoOf(req))));

  // ----- Tasks -----
  r.get('/tasks', requirePermission('tasks:read'), async (req, res) => {
    const q: Record<string, unknown> = {};
    if (req.query.projectId) q.projectId = String(req.query.projectId);
    if (req.query.status && (TASK_STATUSES as readonly string[]).includes(String(req.query.status))) q.status = String(req.query.status);
    res.json(await Task.find(q).sort({ createdAt: -1 }).limit(Math.min(Number(req.query.limit) || 100, 500)).populate('projectId', 'name').lean());
  });
  r.post('/tasks', requirePermission('tasks:write'), validateBody(taskSchema), async (req, res) => {
    const project = await Project.findById(req.body.projectId).lean<ProjectDoc>();
    if (!project) throw notFound('Project');
    const { autoStart, ...body } = req.body;
    const title = body.title ?? body.description.split(/[.\n]/)[0].slice(0, 120);
    const mode = body.executionMode ?? project.executionMode;
    if (mode === 'local' && (!project.localWorkspace || !project.machineId)) throw new HttpError(400, 'Local execution needs a local workspace and a registered machine on the project');
    if (mode === 'cloud' && !project.repositoryUrl) throw new HttpError(400, 'Cloud execution needs a GitHub repository on the project');
    const task = await Task.create({ ...body, title, executionMode: mode, createdBy: userId(req) });
    task.branchName = taskBranchName(title, String(task._id));
    await task.save();
    await recordActivity({ projectId: project._id, taskId: task._id, userId: userId(req), eventType: 'task.created', message: `Task created: ${title}` });
    res.status(201).json(autoStart ? await enqueueTask(task._id, userId(req)) : task);
  });
  r.get('/tasks/:id', requirePermission('tasks:read'), async (req, res) => {
    const tid = id(req);
    const task = await Task.findById(tid).populate('projectId', 'name repositoryUrl defaultBranch').lean();
    if (!task) throw notFound('Task');
    const [executions, approvals, report, dependencies] = await Promise.all([
      AgentExecution.find({ taskId: tid }).sort({ startedAt: 1 }).lean(),
      Approval.find({ taskId: tid }).sort({ createdAt: -1 }).lean(),
      Report.findOne({ taskId: tid }).lean(),
      Task.find({ _id: { $in: task.dependsOn } }, { title: 1, status: 1 }).lean(),
    ]);
    res.json({ task, executions, approvals, report, dependencies });
  });
  r.get('/tasks/:id/activity', requirePermission('tasks:read'), async (req, res) => {
    res.json(await ActivityLog.find({ taskId: id(req) }).sort({ timestamp: 1 }).limit(2000).lean());
  });
  r.post('/tasks/:id/start', requirePermission('tasks:control'), async (req, res) => res.json(await enqueueTask(id(req), userId(req), 'Started')));
  r.post('/tasks/:id/pause', requirePermission('tasks:control'), async (req, res) => res.json(await pauseTask(id(req), userId(req))));
  r.post('/tasks/:id/resume', requirePermission('tasks:control'), async (req, res) => res.json(await retryTask(id(req), userId(req))));
  r.post('/tasks/:id/retry', requirePermission('tasks:control'), async (req, res) => res.json(await retryTask(id(req), userId(req))));
  r.post('/tasks/:id/cancel', requirePermission('tasks:control'), async (req, res) => res.json(await cancelTask(id(req), userId(req))));

  // ----- Agents -----
  r.get('/agents', requirePermission('tasks:read'), async (_req, res) => {
    const [agents, running] = await Promise.all([
      Agent.find().lean(),
      AgentExecution.find({ status: 'running' }).populate({ path: 'taskId', select: 'title projectId status branchName', populate: { path: 'projectId', select: 'name' } }).lean(),
    ]);
    res.json({ agents, running });
  });
  r.get('/executions', requirePermission('tasks:read'), async (req, res) => {
    const q: Record<string, unknown> = {};
    if (req.query.status) q.status = String(req.query.status);
    res.json(await AgentExecution.find(q, { logs: { $slice: -50 } }).sort({ startedAt: -1 }).limit(100).populate('taskId', 'title').lean());
  });

  // ----- Machines -----
  r.get('/machines', requirePermission('machines:manage'), async (req, res) => {
    const latest = process.env.LATEST_AGENT_VERSION ?? '0.2.0';
    const list = await Machine.find(req.user!.role === 'admin' ? {} : { ownerId: userId(req) }).lean();
    res.json(list.map((m) => ({ ...m, latestAgentVersion: latest, updateAvailable: Boolean(m.agentVersion && m.agentVersion !== latest) })));
  });
  r.post(
    '/machines',
    requirePermission('machines:manage'),
    validateBody(z.object({ name: z.string().min(1).max(80), maxConcurrent: z.number().int().min(1).max(8).default(1) }).strict()),
    async (req, res) => {
      const token = `dvm_${randomToken()}`;
      const machine = await Machine.create({ ...req.body, ownerId: userId(req), tokenHash: sha256(token) });
      await recordActivity({ userId: userId(req), eventType: 'machine.registered', message: `Machine ${machine.name} registered` });
      // The token is shown exactly once.
      res.status(201).json({ machine, token });
    },
  );
  r.delete('/machines/:id', requirePermission('machines:manage'), async (req, res) => {
    const m = await Machine.findOneAndDelete({ _id: id(req), ...(req.user!.role === 'admin' ? {} : { ownerId: userId(req) }) });
    if (!m) throw notFound('Machine');
    await recordActivity({ userId: userId(req), eventType: 'machine.revoked', message: `Machine ${m.name} revoked` });
    res.status(204).end();
  });

  // ----- Approvals -----
  r.get('/approvals', requirePermission('tasks:read'), async (req, res) => {
    res.json(await Approval.find(filter(req.query.status ? { status: String(req.query.status) } : {})).sort({ createdAt: -1 }).limit(200).populate('taskId', 'title pullRequestUrl status').lean());
  });
  const decide = (approve: boolean) => [
    requirePermission('approvals:decide'),
    validateBody(z.object({ comment: z.string().max(2000).optional() }).strict()),
    async (req: Request, res: import('express').Response) => res.json(await decideApproval(id(req), userId(req), approve, req.body.comment)),
  ];
  r.post('/approvals/:id/approve', ...decide(true));
  r.post('/approvals/:id/reject', ...decide(false));

  // ----- Activity -----
  r.get('/activity', requirePermission('tasks:read'), async (req, res) => {
    const q: Record<string, unknown> = {};
    for (const k of ['projectId', 'taskId', 'agentId', 'eventType'] as const) if (req.query[k]) q[k] = String(req.query[k]);
    if (req.query.from || req.query.to) {
      q.timestamp = {
        ...(req.query.from ? { $gte: new Date(String(req.query.from)) } : {}),
        ...(req.query.to ? { $lte: new Date(String(req.query.to)) } : {}),
      };
    }
    res.json(await ActivityLog.find(q).sort({ timestamp: -1 }).limit(Math.min(Number(req.query.limit) || 200, 1000)).lean());
  });

  // ----- Reports -----
  r.get('/reports', requirePermission('reports:read'), async (req, res) => {
    res.json(await Report.find(req.query.projectId ? { projectId: String(req.query.projectId) } : {}, { markdown: 0 }).sort({ generatedAt: -1 }).limit(200).lean());
  });
  r.get('/reports/tasks/:id', requirePermission('reports:read'), async (req, res) => {
    const report = await Report.findOne({ taskId: id(req) }).lean();
    if (!report) throw notFound('Report');
    res.json(report);
  });
  r.get('/reports/summary', requirePermission('reports:read'), async (req, res) => {
    const days = req.query.period === 'week' ? 7 : req.query.period === 'month' ? 30 : 1;
    const since = new Date(Date.now() - days * 86_400_000);
    const match: Record<string, unknown> = { generatedAt: { $gte: since } };
    if (req.query.projectId) match.projectId = new mongoose.Types.ObjectId(String(req.query.projectId));
    const [reports, agentPerf, commits] = await Promise.all([
      Report.find(match).lean(),
      AgentExecution.aggregate([
        { $match: { startedAt: { $gte: since } } },
        {
          $group: {
            _id: '$agentType',
            runs: { $sum: 1 },
            succeeded: { $sum: { $cond: [{ $eq: ['$status', 'succeeded'] }, 1, 0] } },
            avgDurationMs: { $avg: '$usage.durationMs' },
            inputTokens: { $sum: { $ifNull: ['$usage.inputTokens', 0] } },
            outputTokens: { $sum: { $ifNull: ['$usage.outputTokens', 0] } },
            costUsd: { $sum: { $ifNull: ['$usage.costUsd', 0] } },
          },
        },
      ]),
      ActivityLog.countDocuments({ eventType: 'exec.git', timestamp: { $gte: since } }),
    ]);
    const tests = reports.flatMap((r) => (r.testResults ?? []) as { status: string }[]);
    res.json({
      period: { days, since },
      tasksCompleted: reports.filter((r) => r.status === 'COMPLETED').length,
      tasksFailed: reports.filter((r) => r.status === 'FAILED' || r.status === 'NEEDS_ATTENTION').length,
      filesModified: reports.reduce((n, r) => n + (r.changedFiles?.length ?? 0), 0),
      bugsDetected: reports.reduce((n, r) => n + (((r.reviewResults as { findings?: unknown[] })?.findings?.length) ?? 0), 0),
      repairsSucceeded: reports.filter((r) => r.status === 'COMPLETED' && (r.testResults as { status: string }[]).some((t) => t.status === 'failed')).length,
      testsPassed: tests.filter((t) => t.status === 'passed').length,
      testsFailed: tests.filter((t) => t.status === 'failed' || t.status === 'timeout').length,
      commits,
      pullRequests: reports.filter((r) => (r.gitResults as { pullRequestUrl?: string })?.pullRequestUrl).length,
      merged: reports.filter((r) => (r.gitResults as { merge?: { merged?: boolean } })?.merge?.merged).length,
      usage: reports.reduce(
        (a, r) => {
          const u = r.usage as { inputTokens?: number; outputTokens?: number; costUsd?: number; durationMs?: number };
          a.inputTokens += u?.inputTokens ?? 0;
          a.outputTokens += u?.outputTokens ?? 0;
          a.costUsd += u?.costUsd ?? 0;
          a.durationMs += u?.durationMs ?? 0;
          return a;
        },
        { inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 },
      ),
      agentPerformance: agentPerf,
    });
  });

  // ----- Notifications -----
  r.get('/notifications', async (_req, res) => {
    res.json(await Notification.find().sort({ createdAt: -1 }).limit(100).lean());
  });
  r.post('/notifications/read-all', async (_req, res) => {
    await Notification.updateMany({ read: false }, { $set: { read: true } });
    res.json({ ok: true });
  });

  // Nudge the scheduler (e.g. after changing concurrency).
  r.post('/scheduler/dispatch', requirePermission('tasks:control'), async (_req, res) => {
    await dispatch();
    res.json({ ok: true });
  });

  return r;
}

function publicUser(u: { _id: unknown; name: string; email: string; role: string; permissions?: string[] }) {
  return { id: String(u._id), name: u.name, email: u.email, role: u.role, permissions: u.permissions ?? [] };
}

async function assertMachineOwned(machineId: string | null | undefined, uid: string) {
  if (!machineId) return;
  const m = await Machine.findById(machineId).lean();
  if (!m) throw new HttpError(400, 'Machine not found');
  const user = await User.findById(uid).lean();
  if (String(m.ownerId) !== uid && user?.role !== 'admin') throw new HttpError(403, 'Machine belongs to another user');
}

export async function seedAgents(): Promise<void> {
  const caps: Record<string, string[]> = {
    planning: ['analyze-repo', 'plan', 'estimate'],
    coding: ['edit-files', 'run-commands'],
    debugging: ['root-cause', 'fix', 'rerun'],
    testing: ['write-tests', 'run-tests'],
    reviewing: ['security', 'quality', 'requirements'],
    documentation: ['readme', 'changelog', 'api-docs'],
  };
  for (const type of AGENT_TYPES) {
    await Agent.updateOne(
      { name: `${type[0].toUpperCase()}${type.slice(1)} Agent` },
      { $setOnInsert: { type, provider: 'claude-code', capabilities: caps[type] } },
      { upsert: true },
    );
  }
}
