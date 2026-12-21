import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/devos'),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('12h'),
  /** 32-byte key, base64 or hex, for AES-256-GCM encryption of stored secrets. */
  ENCRYPTION_KEY: z.string().min(32),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  PUBLIC_URL: z.string().default('http://localhost:3000'),
  // GitHub App (preferred) or a fine-grained token fallback.
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_PRIVATE_KEY: z.string().optional(),
  /** Path of the App's PEM file (e.g. a read-only Docker secret); preferred over putting the key in .env. */
  GITHUB_APP_PRIVATE_KEY_PATH: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  // Cloud execution: BullMQ worker; each task runs per CLOUD_SANDBOX below.
  CLOUD_WORKER_ENABLED: z.stringbool().default(true),
  /** none = in the API process; process = separate runner process; docker = container with resource limits. */
  CLOUD_SANDBOX: z.enum(['none', 'process', 'docker']).default('process'),
  DOCKER_RUNNER_IMAGE: z.string().default('devos-runner:latest'),
  DOCKER_MEMORY: z.string().default('2g'),
  DOCKER_CPUS: z.string().default('2'),
  DOCKER_NETWORK: z.string().default('bridge'),
  /** docker sandbox: egress proxy with a domain allowlist, e.g. http://egress-proxy:8888 (empty = none). */
  SANDBOX_PROXY: z.string().optional(),
  SANDBOX_TIMEOUT_MS: z.coerce.number().default(3 * 3_600_000),
  CLOUD_WORKSPACE_ROOT: z.string().default(path.resolve('.devos-workspaces')),
  GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).default(2),
  CLAUDE_MODEL: z.string().optional(),
  /**
   * docker sandbox + Anthropic API key: URL of the llm-broker service (e.g. http://llm-broker:8080).
   * When set, task containers get a task-scoped token for the broker instead of any reusable credential.
   */
  LLM_BROKER_URL: z.string().optional(),
  /** Default spending limit per cloud task through the broker, USD (a project's maxBudgetUsd overrides it). */
  LLM_TASK_BUDGET_USD: z.coerce.number().min(0).default(5),
  /** How long a risky command waits for a human decision before it is refused. */
  COMMAND_APPROVAL_TIMEOUT_MS: z.coerce.number().default(15 * 60_000),
  // Notifications
  SMTP_URL: z.string().optional(),
  NOTIFY_EMAIL_FROM: z.string().optional(),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return parsed.data;
}

export const env: Env = loadEnv();
