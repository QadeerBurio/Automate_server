import type { TaskStatus } from './taskState.js';

export const AGENT_TYPES = ['planning', 'coding', 'debugging', 'testing', 'reviewing', 'documentation'] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

export const EXECUTION_MODES = ['local', 'cloud'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const PRIORITY_WEIGHT: Record<Priority, number> = { urgent: 1, high: 2, normal: 3, low: 4 };

/** Project-level execution configuration shared by backend, engine and local agent. */
export interface ProjectExecutionConfig {
  /** Absolute path on the local machine (local mode only). */
  localPath?: string;
  repositoryUrl?: string;
  defaultBranch: string;
  installCommand?: string;
  lintCommand?: string;
  typecheckCommand?: string;
  testCommand?: string;
  buildCommand?: string;
  /** Free-text instructions appended to every agent prompt for this project. */
  instructions?: string;
  model?: string;
  /** Load the repo's .claude settings and hooks. Off by default: repo content is untrusted. */
  trustRepoSettings: boolean;
  maxRepairAttempts: number;
  commandTimeoutMs: number;
  sessionTimeoutMs: number;
  maxBudgetUsd?: number;
}

export interface PlanStep {
  id: string;
  title: string;
  agent: AgentType;
  description: string;
  dependsOn: string[];
}

export interface TaskPlan {
  summary: string;
  steps: PlanStep[];
  expectedFiles: string[];
  acceptanceCriteria: string[];
  testingRequirements: string[];
  complexity: 'low' | 'medium' | 'high';
  risk: 'low' | 'medium' | 'high';
  risks: string[];
}

export type CheckName = 'install' | 'lint' | 'typecheck' | 'test' | 'build';

export interface CheckResult {
  name: CheckName;
  command: string;
  /** `skipped` means no command is configured: it is never reported as passed. */
  status: 'passed' | 'failed' | 'skipped' | 'timeout';
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
}

export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'info';

export interface ReviewFinding {
  severity: ReviewSeverity;
  category: string;
  file?: string;
  line?: number;
  message: string;
}

export interface ReviewResult {
  verdict: 'pass' | 'fail';
  summary: string;
  findings: ReviewFinding[];
  requirementsMet: boolean;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface AgentRunResult {
  agent: AgentType;
  ok: boolean;
  sessionId?: string;
  text: string;
  structured?: unknown;
  usage: UsageTotals;
  error?: string;
  denials: string[];
}

export interface GitResult {
  branch: string;
  baseBranch: string;
  commitSha?: string;
  pushed: boolean;
  /** Verified by reading the remote ref back after pushing. */
  remoteSha?: string;
  changedFiles: string[];
  diffStat: string;
}

/** A risky command an agent wants to run, waiting for a human decision. */
export interface CommandApprovalRequest {
  taskId: string;
  agent: AgentType;
  tool: string;
  command: string;
  reason: string;
}

/** What the executor returns to the backend when a pipeline run finishes. */
export interface ExecutionOutcome {
  taskId: string;
  status: 'succeeded' | 'failed' | 'needs_attention' | 'cancelled';
  plan?: TaskPlan;
  agentRuns: AgentRunResult[];
  checks: CheckResult[];
  repairAttempts: number;
  review?: ReviewResult;
  git?: GitResult;
  documentation?: string;
  error?: string;
}

/** Job sent from the backend to an executor (in-process cloud worker or local agent). */
export interface ExecutionJob {
  taskId: string;
  projectId: string;
  title: string;
  instructions: string;
  mode: ExecutionMode;
  agents: AgentType[];
  branchName: string;
  config: ProjectExecutionConfig;
  /** Short-lived token for HTTPS git auth (cloud mode). Never logged. */
  gitToken?: string;
  /** Existing plan to reuse on retry. */
  plan?: TaskPlan;
  /** Project secrets for check commands only; never given to agent sessions. */
  checkEnv?: Record<string, string>;
  /** Project policy push_task_branch. */
  allowPush: boolean;
}

export type ExecutionEventKind =
  | 'status'
  | 'agent_started'
  | 'agent_finished'
  | 'agent_message'
  | 'tool_use'
  | 'tool_denied'
  | 'command'
  | 'check'
  | 'git'
  | 'approval_request'
  | 'error'
  | 'log';

export interface ExecutionEvent {
  taskId: string;
  kind: ExecutionEventKind;
  agent?: AgentType;
  status?: TaskStatus;
  message: string;
  data?: Record<string, unknown>;
  at: string;
}

/** Socket.IO event names shared by backend, local agent and dashboard. */
export const SOCKET_EVENTS = {
  // dashboard <- backend
  activity: 'activity',
  taskUpdated: 'task:updated',
  agentUpdated: 'agent:updated',
  machineUpdated: 'machine:updated',
  notification: 'notification',
  // local agent <-> backend
  machineHello: 'machine:hello',
  jobOffer: 'job:offer',
  jobAccepted: 'job:accepted',
  jobEvent: 'job:event',
  jobStatus: 'job:status',
  jobResult: 'job:result',
  jobCancel: 'job:cancel',
  /** agent -> backend: a command needs human approval (acked with true/false). */
  jobApproval: 'job:approval',
} as const;
