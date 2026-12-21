/**
 * Permission model (spec §14, §15).
 *
 * Two independent layers:
 *  1. User RBAC  — what a logged-in human may do through the API.
 *  2. Agent operation policy — which automated operations an agent may run
 *     on its own and which must wait for a human approval.
 */

export const ROLES = ['admin', 'developer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const USER_PERMISSIONS = [
  'projects:read',
  'projects:write',
  'tasks:read',
  'tasks:write',
  'tasks:control',
  'approvals:decide',
  'machines:manage',
  'users:manage',
  'reports:read',
] as const;
export type UserPermission = (typeof USER_PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly UserPermission[]> = {
  admin: USER_PERMISSIONS,
  developer: [
    'projects:read',
    'projects:write',
    'tasks:read',
    'tasks:write',
    'tasks:control',
    'approvals:decide',
    'machines:manage',
    'reports:read',
  ],
  viewer: ['projects:read', 'tasks:read', 'reports:read'],
};

export function roleHasPermission(role: Role, permission: UserPermission, extra: readonly string[] = []): boolean {
  return ROLE_PERMISSIONS[role].includes(permission) || extra.includes(permission);
}

/** Operations an agent can attempt. */
export const AGENT_OPERATIONS = [
  'read_files',
  'write_workspace_files',
  'run_approved_commands',
  'run_tests',
  'run_build',
  'create_branch',
  'commit',
  'push_task_branch',
  'create_pull_request',
  'merge_default_branch',
  'deploy_production',
  'modify_production_env',
  'change_production_schema',
  'delete_repository',
  'delete_database',
  'modify_security_settings',
  'run_destructive_command',
] as const;
export type AgentOperation = (typeof AGENT_OPERATIONS)[number];

export type OperationPolicy = 'automatic' | 'approval_required' | 'forbidden';

export const DEFAULT_OPERATION_POLICY: Readonly<Record<AgentOperation, OperationPolicy>> = {
  read_files: 'automatic',
  write_workspace_files: 'automatic',
  run_approved_commands: 'automatic',
  run_tests: 'automatic',
  run_build: 'automatic',
  create_branch: 'automatic',
  commit: 'automatic',
  push_task_branch: 'automatic',
  create_pull_request: 'automatic',
  merge_default_branch: 'approval_required',
  deploy_production: 'approval_required',
  modify_production_env: 'approval_required',
  change_production_schema: 'approval_required',
  delete_repository: 'forbidden',
  delete_database: 'approval_required',
  modify_security_settings: 'approval_required',
  run_destructive_command: 'approval_required',
};

/**
 * Operations that may never be relaxed to `automatic` by project config.
 * A project can make them stricter (forbidden) but not looser.
 */
export const NEVER_AUTOMATIC: readonly AgentOperation[] = [
  'deploy_production',
  'modify_production_env',
  'change_production_schema',
  'delete_repository',
  'delete_database',
  'modify_security_settings',
  'run_destructive_command',
];

const STRICTNESS: Record<OperationPolicy, number> = { automatic: 0, approval_required: 1, forbidden: 2 };

export function resolveOperationPolicy(
  op: AgentOperation,
  overrides: Partial<Record<AgentOperation, OperationPolicy>> = {},
): OperationPolicy {
  const base = DEFAULT_OPERATION_POLICY[op];
  const override = overrides[op];
  if (!override) return base;
  if (NEVER_AUTOMATIC.includes(op) && STRICTNESS[override] < STRICTNESS[base]) return base;
  return override;
}
