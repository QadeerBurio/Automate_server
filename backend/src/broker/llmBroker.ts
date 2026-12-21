import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * LLM credential broker.
 *
 * Task containers never receive the reusable ANTHROPIC_API_KEY. The backend
 * issues each cloud task a random, task-scoped token (stored in Redis only as
 * a SHA-256 hash, with a TTL) and gives the sandbox
 *   ANTHROPIC_BASE_URL=http://llm-broker:8080   ANTHROPIC_API_KEY=<task token>
 * This service, the only holder of the real key, checks the token, enforces
 * the per-task and daily spending limits, forwards allowed API paths to
 * Anthropic with the real key, and records token usage per task. The token
 * is revoked when the task ends, so a leaked copy is useless afterwards and
 * was only ever usable from the sandbox network, within its budget.
 */

/** The subset of ioredis the broker uses (a fake implements it in tests). */
export interface BrokerRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  del(key: string): Promise<number>;
  hincrby(key: string, field: string, by: number): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  incrby(key: string, by: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

export interface TaskTokenRecord {
  taskId: string;
  /** Spending limit for this task, in USD. */
  maxUsd: number;
}

/** USD per million tokens: [input, output]. Cache reads are 0.1x input; cache writes 1.25x input. */
const PRICES: Array<[RegExp, number, number]> = [
  [/fable|mythos/, 8, 40],
  [/opus-5-5/, 4, 20],
  [/opus/, 5, 25],
  [/sonnet/, 2, 10],
  [/haiku-5/, 0.1, 0.5],
  [/haiku/, 1, 5],
];
/** Unknown models are priced at the most expensive rate so a limit can never be undercounted. */
const FALLBACK: [number, number] = [10, 50];

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** Cost of one response in micro-USD (integers, so Redis INCRBY stays exact). */
export function costMicroUsd(model: string, u: Usage): number {
  const [inP, outP] = PRICES.find(([re]) => re.test(model))?.slice(1) as [number, number] ?? FALLBACK;
  const dollars =
    ((u.input_tokens ?? 0) * inP + (u.output_tokens ?? 0) * outP + (u.cache_read_input_tokens ?? 0) * inP * 0.1 + (u.cache_creation_input_tokens ?? 0) * inP * 1.25) / 1e6;
  return Math.ceil(dollars * 1e6);
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const tokenKey = (token: string) => `llmb:tok:${hash(token)}`;
export const usageKey = (taskId: string) => `llmb:usage:${taskId}`;
const dayKey = (d = new Date()) => `llmb:day:${d.toISOString().slice(0, 10)}`;

/** Backend side: a new token for one task. Only its hash is stored. */
export async function issueTaskToken(redis: BrokerRedis, rec: TaskTokenRecord, ttlSeconds: number): Promise<string> {
  const token = `dvt_${randomBytes(32).toString('base64url')}`;
  await redis.set(tokenKey(token), JSON.stringify(rec), 'EX', Math.max(60, Math.ceil(ttlSeconds)));
  return token;
}

export async function revokeTaskToken(redis: BrokerRedis, token: string): Promise<void> {
  await redis.del(tokenKey(token));
}

export interface TaskUsage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
}

export async function readTaskUsage(redis: BrokerRedis, taskId: string): Promise<TaskUsage> {
  const h = await redis.hgetall(usageKey(taskId));
  const n = (k: string) => Number(h[k] ?? 0);
  return {
    requests: n('requests'),
    inputTokens: n('input'),
    outputTokens: n('output'),
    cacheReadTokens: n('cacheRead'),
    cacheCreationTokens: n('cacheWrite'),
    costUsd: n('costMicro') / 1e6,
  };
}

export interface BrokerOptions {
  apiKey: string;
  redis: BrokerRedis;
  /** Default https://api.anthropic.com */
  upstream?: string;
  /** Spending limit across all tasks per UTC day, USD (0 = no daily limit). */
  dailyBudgetUsd: number;
  /** Models the sandbox may use; empty = any. */
  allowedModels?: string[];
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Upstream request timeout, ms. */
  timeoutMs?: number;
}

/** Only the endpoints Claude Code needs. Everything else (admin, files, batches...) is refused. */
const ALLOWED = [/^POST \/v1\/messages(\?.*)?$/, /^POST \/v1\/messages\/count_tokens(\?.*)?$/, /^GET \/v1\/models(\/[\w.-]+)?(\?.*)?$/];

function apiError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

async function readBody(req: IncomingMessage, limit = 32 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export function createBrokerHandler(o: BrokerOptions) {
  const upstream = (o.upstream ?? 'https://api.anthropic.com').replace(/\/$/, '');
  const log = o.log ?? (() => {});

  async function record(taskId: string, model: string, u: Usage): Promise<void> {
    const micro = costMicroUsd(model, u);
    const k = usageKey(taskId);
    await Promise.all([
      o.redis.hincrby(k, 'requests', 1),
      o.redis.hincrby(k, 'input', u.input_tokens ?? 0),
      o.redis.hincrby(k, 'output', u.output_tokens ?? 0),
      o.redis.hincrby(k, 'cacheRead', u.cache_read_input_tokens ?? 0),
      o.redis.hincrby(k, 'cacheWrite', u.cache_creation_input_tokens ?? 0),
      o.redis.hincrby(k, 'costMicro', micro),
      o.redis.incrby(dayKey(), micro),
    ]);
    await Promise.all([o.redis.expire(k, 30 * 86_400), o.redis.expire(dayKey(), 3 * 86_400)]);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    const route = `${req.method} ${req.url}`;
    if (!ALLOWED.some((re) => re.test(route))) {
      log('refused path', { route: route.slice(0, 200) });
      apiError(res, 403, 'permission_error', 'This endpoint is not available through the DevOS broker');
      return;
    }
    const presented = String(req.headers['x-api-key'] ?? '') || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const raw = presented ? await o.redis.get(tokenKey(presented)) : null;
    if (!raw) {
      apiError(res, 401, 'authentication_error', 'Invalid or expired DevOS task token');
      return;
    }
    const rec = JSON.parse(raw) as TaskTokenRecord;
    const spent = (await readTaskUsage(o.redis, rec.taskId)).costUsd;
    if (rec.maxUsd > 0 && spent >= rec.maxUsd) {
      apiError(res, 403, 'permission_error', `DevOS task spending limit reached ($${spent.toFixed(2)} of $${rec.maxUsd.toFixed(2)})`);
      return;
    }
    const today = Number((await o.redis.get(dayKey())) ?? 0) / 1e6;
    if (o.dailyBudgetUsd > 0 && today >= o.dailyBudgetUsd) {
      apiError(res, 403, 'permission_error', `DevOS daily spending limit reached ($${today.toFixed(2)} of $${o.dailyBudgetUsd.toFixed(2)})`);
      return;
    }

    let body: Buffer;
    try {
      body = await readBody(req);
    } catch (e) {
      apiError(res, 413, 'request_too_large', (e as Error).message);
      return;
    }
    let model = '';
    if (req.method === 'POST' && body.length) {
      try {
        model = String((JSON.parse(body.toString('utf8')) as { model?: unknown }).model ?? '');
      } catch {
        apiError(res, 400, 'invalid_request_error', 'Request body is not JSON');
        return;
      }
      if (o.allowedModels?.length && !o.allowedModels.includes(model)) {
        apiError(res, 403, 'permission_error', `Model ${model} is not allowed for DevOS tasks`);
        return;
      }
    }

    // Forward only the headers the API understands; the caller's credential never leaves the broker.
    const headers: Record<string, string> = { 'x-api-key': o.apiKey };
    for (const h of ['content-type', 'anthropic-version', 'anthropic-beta', 'accept']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    let up: Response;
    try {
      up = await fetch(upstream + req.url, {
        method: req.method,
        headers,
        body: req.method === 'POST' ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(o.timeoutMs ?? 15 * 60_000),
      });
    } catch (e) {
      log('upstream unreachable', { err: (e as Error).message, taskId: rec.taskId });
      apiError(res, 502, 'api_error', `Anthropic API unreachable from the broker: ${(e as Error).name === 'TimeoutError' ? 'timed out' : (e as Error).message}`);
      return;
    }
    const outHeaders: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) outHeaders[k] = v;
    });
    res.writeHead(up.status, outHeaders);
    if (!up.ok) log('upstream error', { status: up.status, taskId: rec.taskId });

    const isStream = (up.headers.get('content-type') ?? '').includes('text/event-stream');
    const usage: Usage = {};
    let respModel = model;
    let pending = '';
    const decoder = new TextDecoder();
    const chunks: Uint8Array[] = [];
    try {
      if (up.body) {
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
          res.write(chunk);
          if (isStream) {
            pending += decoder.decode(chunk, { stream: true });
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              try {
                const ev = JSON.parse(line.slice(5)) as { type?: string; message?: { model?: string; usage?: Usage }; usage?: Usage };
                if (ev.type === 'message_start' && ev.message) {
                  respModel = ev.message.model ?? respModel;
                  Object.assign(usage, ev.message.usage ?? {});
                } else if (ev.type === 'message_delta' && ev.usage) Object.assign(usage, ev.usage);
              } catch {
                /* not JSON: ignore */
              }
            }
          } else chunks.push(chunk);
        }
      }
    } finally {
      res.end();
    }
    if (up.ok && req.url?.startsWith('/v1/messages') && !req.url.startsWith('/v1/messages/count_tokens')) {
      if (!isStream) {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string; usage?: Usage };
          respModel = j.model ?? respModel;
          Object.assign(usage, j.usage ?? {});
        } catch {
          /* ignore */
        }
      }
      await record(rec.taskId, respModel, usage).catch((e) => log('usage not recorded', { err: (e as Error).message, taskId: rec.taskId }));
    }
  };
}

export function createBrokerServer(o: BrokerOptions): http.Server {
  const handle = createBrokerHandler(o);
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      o.log?.('broker error', { err: (e as Error).message });
      if (!res.headersSent) apiError(res, 500, 'api_error', 'DevOS broker error');
      else res.end();
    });
  });
}
