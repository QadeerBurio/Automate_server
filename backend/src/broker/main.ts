/**
 * Entry point of the llm-broker service (same image as the backend, different command):
 *   node dist/broker/main.js
 * Env: ANTHROPIC_API_KEY (the only place the reusable key lives), REDIS_URL,
 * LLM_DAILY_BUDGET_USD (default 20), LLM_ALLOWED_MODELS (comma list, optional), BROKER_PORT (default 8080).
 * It deliberately does not load the backend's config: it never sees the JWT, encryption or GitHub secrets.
 */
import { Redis } from 'ioredis';
import { createBrokerServer } from './llmBroker.js';

const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
if (!apiKey) {
  console.error('llm-broker: ANTHROPIC_API_KEY is not set; refusing to start');
  process.exit(1);
}
const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', { maxRetriesPerRequest: 2 });
redis.on('error', (e) => console.error(JSON.stringify({ msg: 'redis error', err: e.message })));
const server = createBrokerServer({
  apiKey,
  redis,
  dailyBudgetUsd: Number(process.env.LLM_DAILY_BUDGET_USD ?? 20),
  allowedModels: (process.env.LLM_ALLOWED_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  log: (msg, extra) => console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...extra })),
});
const port = Number(process.env.BROKER_PORT ?? 8080);
server.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ msg: 'llm-broker listening', port })));
const stop = () => server.close(() => { redis.disconnect(); process.exit(0); });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
