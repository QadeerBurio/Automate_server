import type { Server } from 'socket.io';
import { SOCKET_EVENTS } from '@devos/shared';
import { ActivityLog } from '../models/index.js';
import { logger } from '../utils/index.js';

/** Realtime hub: dashboard sockets join the `dashboard` room after JWT auth. */
let io: Server | undefined;
export function setIo(server: Server | undefined): void {
  io = server;
}
export function broadcast(event: string, payload: unknown): void {
  io?.of('/dashboard').to('dashboard').emit(event, payload);
}

export interface ActivityInput {
  projectId?: unknown;
  taskId?: unknown;
  agentId?: string;
  userId?: unknown;
  eventType: string;
  message: string;
  metadata?: Record<string, unknown>;
}

/** Persist an activity/audit event and stream it to dashboards. */
export async function recordActivity(input: ActivityInput): Promise<void> {
  try {
    const doc = await ActivityLog.create({ ...input, timestamp: new Date() } as Record<string, unknown>);
    broadcast(SOCKET_EVENTS.activity, doc.toJSON());
  } catch (err) {
    logger.error({ err }, 'failed to record activity');
  }
}
