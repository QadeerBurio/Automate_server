import { assertTransition, isTerminal, SOCKET_EVENTS, type TaskStatus } from '@devos/shared';
import { Task, type TaskDoc } from '../../models/index.js';
import { broadcast, recordActivity } from '../../services/activity.js';
import { HttpError } from '../../utils/index.js';

/**
 * Atomic, validated status change. The update only matches if the task is
 * still in `from`, so two workers can never both move the same task.
 */
export async function transitionTask(
  taskId: unknown,
  to: TaskStatus,
  opts: { message?: string; set?: Record<string, unknown>; userId?: unknown; expectFrom?: TaskStatus[] } = {},
): Promise<TaskDoc> {
  const current = await Task.findById(taskId).lean<TaskDoc>();
  if (!current) throw new HttpError(404, 'Task not found');
  const from = current.status as TaskStatus;
  if (opts.expectFrom && !opts.expectFrom.includes(from)) {
    throw new HttpError(409, `Task is ${from}, expected ${opts.expectFrom.join('/')}`);
  }
  if (from === to) return current;
  try {
    assertTransition(from, to);
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  const set: Record<string, unknown> = { status: to, statusMessage: opts.message ?? '', ...opts.set };
  if (to === 'PLANNING' && !current.startedAt) set.startedAt = new Date();
  if (isTerminal(to)) set.completedAt = new Date();
  const updated = await Task.findOneAndUpdate({ _id: current._id, status: from }, { $set: set }, { returnDocument: 'after' }).lean<TaskDoc>();
  if (!updated) throw new HttpError(409, 'Task changed concurrently; retry');
  broadcast(SOCKET_EVENTS.taskUpdated, updated);
  await recordActivity({
    projectId: updated.projectId,
    taskId: updated._id,
    userId: opts.userId,
    eventType: 'task.status',
    message: `${from} → ${to}${opts.message ? `: ${opts.message}` : ''}`,
    metadata: { from, to },
  });
  return updated;
}
