import './instrument.js'; // must be first: patches modules for tracing
import http from 'node:http';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { createApp } from './app.js';
import { createSocketServer } from './websocket/index.js';
import { createQueues } from './queues/execution.js';
import { dispatch, recoverInterruptedTasks, setExecutors } from './orchestrator/coordinator.js';
import { seedAgents } from './routes/index.js';
import { logger } from './utils/index.js';
import { ensureDnsServers } from './config/dns.js';
import { otelSdk } from './instrument.js';

async function main() {
  ensureDnsServers((msg) => logger.warn(msg)); // before any mongodb+srv:// lookup
  await mongoose.connect(env.MONGODB_URI);
  logger.info('MongoDB connected');
  await seedAgents();

  const server = http.createServer(createApp());
  const sockets = createSocketServer(server);
  const queues = createQueues();
  setExecutors({
    enqueueCloud: queues.enqueueCloud,
    cancelCloud: queues.cancelCloud,
    offerToMachine: sockets.offerToMachine,
    cancelOnMachine: sockets.cancelOnMachine,
    onlineMachines: sockets.onlineMachines,
  });

  const recovered = await recoverInterruptedTasks();
  if (recovered) logger.warn({ recovered }, 'requeued tasks interrupted by the previous shutdown');
  await dispatch();
  // Safety net: re-run the scheduler periodically (dependencies finishing, capacity freeing up).
  const tick = setInterval(() => void dispatch(), 30_000);

  server.listen(env.PORT, () => logger.info(`API listening on :${env.PORT}`));

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    clearInterval(tick);
    server.close();
    sockets.io.close();
    await queues.close();
    await mongoose.disconnect();
    await otelSdk?.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'failed to start');
  process.exit(1);
});
