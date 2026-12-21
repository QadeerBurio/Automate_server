/**
 * Explicit task state machine (spec §4.7).
 *
 * Every status change in the platform goes through `assertTransition`, so an
 * illegal jump (e.g. RUNNING -> COMPLETED without TESTING/REVIEWING) is a bug
 * that throws instead of silently corrupting task history.
 */

export const TASK_STATUSES = [
  'PENDING',
  'QUEUED',
  'PLANNING',
  'RUNNING',
  'TESTING',
  'REVIEWING',
  'WAITING_FOR_APPROVAL',
  'MERGING',
  'COMPLETED',
  'FAILED',
  'NEEDS_ATTENTION',
  'PAUSED',
  'CANCELLED',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES: readonly TaskStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

/** Statuses during which an executor (local or cloud) is actively working. */
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['PLANNING', 'RUNNING', 'TESTING', 'REVIEWING', 'MERGING'];

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  PENDING: ['QUEUED', 'CANCELLED'],
  QUEUED: ['PLANNING', 'PAUSED', 'CANCELLED', 'FAILED'],
  PLANNING: ['RUNNING', 'FAILED', 'NEEDS_ATTENTION', 'PAUSED', 'CANCELLED', 'QUEUED'],
  // RUNNING -> RUNNING is not allowed; debugging happens inside TESTING <-> RUNNING.
  RUNNING: ['TESTING', 'FAILED', 'NEEDS_ATTENTION', 'PAUSED', 'CANCELLED', 'QUEUED'],
  TESTING: ['RUNNING', 'REVIEWING', 'FAILED', 'NEEDS_ATTENTION', 'PAUSED', 'CANCELLED', 'QUEUED'],
  REVIEWING: ['RUNNING', 'WAITING_FOR_APPROVAL', 'MERGING', 'COMPLETED', 'FAILED', 'NEEDS_ATTENTION', 'PAUSED', 'CANCELLED', 'QUEUED'],
  WAITING_FOR_APPROVAL: ['MERGING', 'COMPLETED', 'NEEDS_ATTENTION', 'CANCELLED'],
  MERGING: ['COMPLETED', 'FAILED', 'NEEDS_ATTENTION', 'WAITING_FOR_APPROVAL'],
  NEEDS_ATTENTION: ['QUEUED', 'WAITING_FOR_APPROVAL', 'CANCELLED', 'FAILED'],
  PAUSED: ['QUEUED', 'CANCELLED'],
  FAILED: ['QUEUED'], // explicit retry only
  COMPLETED: [],
  CANCELLED: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: TaskStatus,
    public readonly to: TaskStatus,
  ) {
    super(`Illegal task transition ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export function allowedTransitions(from: TaskStatus): readonly TaskStatus[] {
  return TRANSITIONS[from];
}
