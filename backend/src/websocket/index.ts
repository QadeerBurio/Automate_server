import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { SOCKET_EVENTS, type CommandApprovalRequest, type ExecutionEvent, type ExecutionJob, type ExecutionOutcome } from '@devos/shared';
import { env } from '../config/env.js';
import { Machine } from '../models/index.js';
import { setIo, broadcast, recordActivity } from '../services/activity.js';
import { verifyAccessToken } from '../middleware/auth.js';
import { dispatch, handleExecutionEvent, handleOutcome, reconcileMachineTasks, requestCommandApproval, requeueMachineTasks, type OfferResult } from '../orchestrator/coordinator.js';
import { logger, sha256 } from '../utils/index.js';

/** Version the dashboard and agents treat as current (set when you release a new agent). */
export const LATEST_AGENT_VERSION = process.env.LATEST_AGENT_VERSION ?? '0.2.0';

/** How long a disconnected local machine has to come back before its tasks are requeued. */
const MACHINE_GRACE_MS = 2 * 60_000;

interface OnlineMachine {
  socket: Socket;
  running: Set<string>;
  maxConcurrent: number;
}

const online = new Map<string, OnlineMachine>();

/** Per-task promise chains so a task's events are processed one at a time, in order. */
const chains = new Map<string, Promise<unknown>>();
function serialize(taskId: string, fn: () => Promise<unknown>): Promise<unknown> {
  const next = (chains.get(taskId) ?? Promise.resolve()).catch(() => undefined).then(fn);
  chains.set(taskId, next);
  void next.finally(() => {
    if (chains.get(taskId) === next) chains.delete(taskId);
  });
  return next;
}
const graceTimers = new Map<string, NodeJS.Timeout>();

export function createSocketServer(http: HttpServer) {
  const io = new Server(http, { cors: { origin: env.CORS_ORIGIN.split(','), credentials: true } });
  setIo(io);

  // ---- Dashboards (JWT) ----
  const dash = io.of('/dashboard');
  dash.use((socket, next) => {
    try {
      socket.data.user = verifyAccessToken(String(socket.handshake.auth?.token ?? ''));
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });
  dash.on('connection', (socket) => {
    void socket.join('dashboard');
  });

  // ---- Local agents (machine token) ----
  const agents = io.of('/agents');
  agents.use(async (socket, next) => {
    const token = String(socket.handshake.auth?.token ?? '');
    const machine = token ? await Machine.findOne({ tokenHash: sha256(token) }).lean() : null;
    if (!machine) return next(new Error('unauthorized'));
    socket.data.machineId = String(machine._id);
    socket.data.maxConcurrent = machine.maxConcurrent ?? 1;
    next();
  });

  agents.on('connection', (socket) => {
    const machineId: string = socket.data.machineId;
    clearTimeout(graceTimers.get(machineId));
    graceTimers.delete(machineId);
    online.get(machineId)?.socket.disconnect(true); // one connection per machine
    const entry: OnlineMachine = { socket, running: new Set(), maxConcurrent: socket.data.maxConcurrent };
    online.set(machineId, entry);

    socket.on(SOCKET_EVENTS.machineHello, async (hello: { platform?: string; version?: string; allowedRoots?: string[]; runningTaskIds?: string[] }, ack?: (info: { latestAgentVersion: string }) => void) => {
      ack?.({ latestAgentVersion: LATEST_AGENT_VERSION });
      for (const id of hello.runningTaskIds ?? []) entry.running.add(id);
      // Async socket handlers must not reject: an unhandled rejection crashes Node.
      try {
        const m = await Machine.findByIdAndUpdate(
          machineId,
          { $set: { status: 'online', platform: hello.platform, agentVersion: hello.version, allowedRoots: hello.allowedRoots ?? [], lastSeenAt: new Date() } },
          { returnDocument: 'after' },
        ).lean();
        broadcast(SOCKET_EVENTS.machineUpdated, m);
        await recordActivity({ eventType: 'machine.online', message: `Machine ${m?.name} connected`, metadata: { machineId } });
      } catch (err) {
        logger.error({ err: (err as Error).message, machineId }, 'recording machine online failed');
      }
      try {
        await reconcileMachineTasks(machineId, hello.runningTaskIds ?? []);
      } catch (err) {
        logger.error({ err: (err as Error).message, machineId }, 'reconciling machine tasks failed');
      }
      void dispatch();
    });

    // Events and the final result of a task are applied strictly in arrival
    // order: concurrent handling would race status transitions.
    socket.on(SOCKET_EVENTS.jobEvent, (e: ExecutionEvent) => {
      void serialize(e.taskId, () => handleExecutionEvent(e, machineId)).catch((err) => logger.warn({ err }, 'machine event failed'));
    });

    socket.on(SOCKET_EVENTS.jobResult, (outcome: ExecutionOutcome, ack?: (ok: boolean) => void) => {
      void serialize(outcome.taskId, async () => {
        entry.running.delete(outcome.taskId);
        try {
          await handleOutcome(outcome, machineId);
          ack?.(true);
        } catch (err) {
          logger.error({ err }, 'machine outcome failed');
          ack?.(false);
        }
      });
    });

    socket.on(SOCKET_EVENTS.jobApproval, (req: CommandApprovalRequest, ack?: (approved: boolean) => void) => {
      requestCommandApproval(req, machineId)
        .then((ok) => ack?.(ok))
        .catch((err) => {
          logger.warn({ err }, 'approval request failed');
          ack?.(false);
        });
    });

    socket.on('disconnect', async () => {
      if (online.get(machineId)?.socket !== socket) return;
      online.delete(machineId);
      // Start the grace timer first, so its tasks are requeued even if the status write fails.
      graceTimers.set(
        machineId,
        setTimeout(() => {
          graceTimers.delete(machineId);
          requeueMachineTasks(machineId).catch((err) => logger.error({ err: (err as Error).message, machineId }, 'requeue after disconnect failed'));
        }, MACHINE_GRACE_MS),
      );
      try {
        const m = await Machine.findByIdAndUpdate(machineId, { $set: { status: 'offline', lastSeenAt: new Date() } }, { returnDocument: 'after' }).lean();
        broadcast(SOCKET_EVENTS.machineUpdated, m);
      } catch (err) {
        logger.error({ err: (err as Error).message, machineId }, 'recording machine offline failed');
      }
    });
  });

  return {
    io,
    onlineMachines: () => new Map([...online].map(([id, m]) => [id, { running: m.running, maxConcurrent: m.maxConcurrent }])),
    offerToMachine: (machineId: string, job: ExecutionJob) =>
      new Promise<OfferResult>((resolve) => {
        const m = online.get(machineId);
        if (!m) return resolve(false);
        m.socket.timeout(15_000).emit(SOCKET_EVENTS.jobOffer, job, (err: Error | null, accepted: boolean, info?: { reason?: string; permanent?: boolean }) => {
          if (!err && accepted) m.running.add(job.taskId);
          if (!err && !accepted && info?.permanent && info.reason) return resolve({ rejected: String(info.reason).slice(0, 500) });
          resolve(!err && accepted);
        });
      }),
    cancelOnMachine: (machineId: string, taskId: string, reason?: 'cancel' | 'pause') => {
      online.get(machineId)?.socket.emit(SOCKET_EVENTS.jobCancel, { taskId, reason });
    },
  };
}
