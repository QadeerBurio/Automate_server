import mongoose, { Schema, type InferSchemaType, type Types } from 'mongoose';
import { AGENT_TYPES, EXECUTION_MODES, PRIORITIES, ROLES, TASK_STATUSES } from '@devos/shared';

const { model } = mongoose;

/**
 * Mongoose 9 types filters strictly against the schema; ids arriving as
 * `unknown` and $in lists with null need this explicit widening.
 */
export const filter = <T extends Record<string, unknown>>(f: T) => f as never;
const mixed = Schema.Types.Mixed;

// ---- Users ----
const userSchema = new Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ROLES, default: 'developer' },
    permissions: { type: [String], default: [] },
  },
  { timestamps: true },
);
export const User = model('User', userSchema);

// ---- Projects ----
const projectSchema = new Schema(
  {
    name: { type: String, required: true },
    description: { type: String, default: '' },
    repositoryUrl: { type: String, default: '' },
    defaultBranch: { type: String, default: 'main' },
    executionMode: { type: String, enum: EXECUTION_MODES, default: 'local' },
    localWorkspace: { type: String, default: '' },
    /** Machine that owns `localWorkspace` (local mode). */
    machineId: { type: Schema.Types.ObjectId, ref: 'Machine' },
    technologyStack: { type: [String], default: [] },
    configuration: {
      model: String,
      instructions: { type: String, default: '' },
      installCommand: String,
      lintCommand: String,
      typecheckCommand: String,
      testCommand: String,
      buildCommand: String,
      trustRepoSettings: { type: Boolean, default: false },
      maxRepairAttempts: { type: Number, default: 3, min: 0, max: 10 },
      commandTimeoutMs: { type: Number, default: 10 * 60_000 },
      sessionTimeoutMs: { type: Number, default: 45 * 60_000 },
      maxBudgetUsd: Number,
      maxConcurrentTasks: { type: Number, default: 1, min: 1 },
      mergeMode: { type: String, enum: ['manual', 'automatic'], default: 'manual' },
      mergeMethod: { type: String, enum: ['merge', 'squash', 'rebase'], default: 'squash' },
      requireCi: { type: Boolean, default: true },
      requiredApprovingReviews: { type: Number, default: 0 },
      reviewers: { type: [String], default: [] },
      labels: { type: [String], default: ['devos', 'automated'] },
    },
    /** Operation policy overrides (see @devos/shared permissions). */
    agentPermissions: { type: mixed, default: {} },
    /** Encrypted env vars, available to check commands only. Values never leave the server decrypted via API. */
    secrets: { type: [{ key: String, value: String }], default: [], select: false },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, minimize: false },
);
export const Project = model('Project', projectSchema);
export type ProjectDoc = InferSchemaType<typeof projectSchema> & { _id: Types.ObjectId };

// ---- Tasks ----
const taskSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    title: { type: String, required: true },
    description: { type: String, required: true },
    priority: { type: String, enum: PRIORITIES, default: 'normal' },
    status: { type: String, enum: TASK_STATUSES, default: 'PENDING', index: true },
    executionMode: { type: String, enum: EXECUTION_MODES, required: true },
    approvalLevel: { type: String, enum: ['default', 'always', 'none'], default: 'default' },
    assignedAgents: { type: [String], enum: AGENT_TYPES, default: ['planning', 'coding', 'debugging', 'testing', 'reviewing'] },
    dependsOn: { type: [Schema.Types.ObjectId], ref: 'Task', default: [] },
    plan: mixed,
    acceptanceCriteria: { type: [String], default: [] },
    retryCount: { type: Number, default: 0 },
    branchName: String,
    pullRequestUrl: String,
    pullRequestNumber: Number,
    headSha: String,
    ciState: { type: String, enum: ['success', 'pending', 'failure', 'none'], default: 'none' },
    /** Executor holding the task: `cloud` or a machine id. */
    executor: String,
    statusMessage: String,
    result: mixed,
    /** Anthropic API usage measured by the llm-broker (cloud tasks only). */
    llmUsage: mixed,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    startedAt: Date,
    completedAt: Date,
  },
  { timestamps: true, minimize: false },
);
taskSchema.index({ status: 1, priority: 1, createdAt: 1 });
export const Task = model('Task', taskSchema);
export type TaskDoc = InferSchemaType<typeof taskSchema> & { _id: Types.ObjectId; createdAt: Date };

// ---- Agents ----
const agentSchema = new Schema(
  {
    name: { type: String, required: true, unique: true },
    type: { type: String, enum: AGENT_TYPES, required: true },
    provider: { type: String, default: 'claude-code' },
    model: String,
    status: { type: String, enum: ['idle', 'running', 'disabled'], default: 'idle' },
    capabilities: { type: [String], default: [] },
    configuration: { type: mixed, default: {} },
  },
  { timestamps: true },
);
export const Agent = model('Agent', agentSchema);

// ---- Agent executions ----
const executionSchema = new Schema(
  {
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    agentType: { type: String, enum: AGENT_TYPES, required: true },
    executor: String,
    sessionId: String,
    workspaceId: String,
    status: { type: String, enum: ['running', 'succeeded', 'failed'], default: 'running' },
    logs: { type: [String], default: [] },
    usage: { type: mixed, default: {} },
    error: String,
    startedAt: { type: Date, default: Date.now },
    completedAt: Date,
  },
  { timestamps: true },
);
export const AgentExecution = model('AgentExecution', executionSchema);

// ---- Activity logs (also the audit log) ----
const activitySchema = new Schema({
  projectId: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
  taskId: { type: Schema.Types.ObjectId, ref: 'Task', index: true },
  agentId: String,
  userId: { type: Schema.Types.ObjectId, ref: 'User' },
  eventType: { type: String, required: true, index: true },
  message: { type: String, required: true },
  metadata: { type: mixed, default: {} },
  timestamp: { type: Date, default: Date.now, index: true },
});
export const ActivityLog = model('ActivityLog', activitySchema);

// ---- Approvals ----
const approvalSchema = new Schema(
  {
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    action: { type: String, required: true },
    reason: String,
    requestedBy: { type: String, default: 'system' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    comment: String,
    timestamp: { type: Date, default: Date.now },
    decidedAt: Date,
  },
  { timestamps: true },
);
export const Approval = model('Approval', approvalSchema);

// ---- Reports ----
const reportSchema = new Schema({
  taskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true, unique: true },
  projectId: { type: Schema.Types.ObjectId, ref: 'Project', index: true },
  status: String,
  summary: String,
  markdown: String,
  changedFiles: { type: [String], default: [] },
  testResults: { type: mixed, default: [] },
  reviewResults: mixed,
  gitResults: mixed,
  agents: { type: mixed, default: [] },
  usage: { type: mixed, default: {} },
  errors: { type: [String], default: [] },
  generatedAt: { type: Date, default: Date.now },
}, { suppressReservedKeysWarning: true });
export const Report = model('Report', reportSchema);

// ---- Local machines ----
const machineSchema = new Schema(
  {
    name: { type: String, required: true },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tokenHash: { type: String, required: true, select: false, index: true },
    status: { type: String, enum: ['online', 'offline'], default: 'offline' },
    platform: String,
    agentVersion: String,
    maxConcurrent: { type: Number, default: 1 },
    allowedRoots: { type: [String], default: [] },
    lastSeenAt: Date,
  },
  { timestamps: true },
);
export const Machine = model('Machine', machineSchema);

// ---- Notifications ----
const notificationSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User' },
  taskId: { type: Schema.Types.ObjectId, ref: 'Task' },
  level: { type: String, enum: ['info', 'success', 'warning', 'error'], default: 'info' },
  title: String,
  message: String,
  read: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now, index: true },
});
export const Notification = model('Notification', notificationSchema);
