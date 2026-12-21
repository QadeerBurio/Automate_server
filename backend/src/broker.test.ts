import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { costMicroUsd, createBrokerServer, issueTaskToken, readTaskUsage, revokeTaskToken, type BrokerRedis } from './broker/llmBroker.js';

class FakeRedis implements BrokerRedis {
  kv = new Map<string, string>();
  h = new Map<string, Record<string, string>>();
  async get(k: string) { return this.kv.get(k) ?? null; }
  async set(k: string, v: string) { this.kv.set(k, v); return 'OK'; }
  async del(k: string) { return this.kv.delete(k) ? 1 : 0; }
  async hincrby(k: string, f: string, by: number) { const o = this.h.get(k) ?? {}; o[f] = String(Number(o[f] ?? 0) + by); this.h.set(k, o); return Number(o[f]); }
  async hgetall(k: string) { return this.h.get(k) ?? {}; }
  async incrby(k: string, by: number) { const v = Number(this.kv.get(k) ?? 0) + by; this.kv.set(k, String(v)); return v; }
  async expire() { return 1; }
}

const REAL_KEY = 'upstream-test-key-never-leaves-broker';
let seen: Array<{ url: string; key: string | undefined; auth: string | undefined }> = [];
let upstream: http.Server;
let broker: http.Server;
let base = '';
const redis = new FakeRedis();

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    seen.push({ url: req.url!, key: req.headers['x-api-key'] as string, auth: req.headers.authorization });
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const stream = JSON.parse(body || '{}').stream;
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":1000,"output_tokens":1}}}\n\n');
        res.end('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":500}}\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'claude-opus-5-5', usage: { input_tokens: 2000, output_tokens: 100 } }));
      }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  broker = createBrokerServer({ apiKey: REAL_KEY, redis, upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, dailyBudgetUsd: 1, allowedModels: [] });
  await new Promise<void>((r) => broker.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(broker.address() as AddressInfo).port}`;
});
afterAll(() => { upstream.close(); broker.close(); });

const post = (token: string, body: object, p = '/v1/messages') =>
  fetch(base + p, { method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) });

describe('LLM credential broker', () => {
  it('prices usage conservatively (unknown models at the highest rate)', () => {
    expect(costMicroUsd('claude-opus-5-5', { input_tokens: 1_000_000 })).toBe(4_000_000);
    expect(costMicroUsd('claude-opus-5-5', { output_tokens: 1_000_000 })).toBe(20_000_000);
    expect(costMicroUsd('some-new-model', { input_tokens: 1_000_000 })).toBe(10_000_000);
  });

  it('rejects missing, unknown and revoked tokens without calling upstream', async () => {
    seen = [];
    expect((await post('', { model: 'claude-opus-5-5' })).status).toBe(401);
    expect((await post('dvt_made_up', { model: 'claude-opus-5-5' })).status).toBe(401);
    const t = await issueTaskToken(redis, { taskId: 'revoked', maxUsd: 5 }, 600);
    await revokeTaskToken(redis, t);
    expect((await post(t, { model: 'claude-opus-5-5' })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('stores only a hash of the token', async () => {
    const t = await issueTaskToken(redis, { taskId: 'hashcheck', maxUsd: 5 }, 600);
    expect([...redis.kv.keys(), ...redis.kv.values()].some((s) => s.includes(t))).toBe(false);
  });

  it('forwards with the real key, never the task token, and records usage per task', async () => {
    seen = [];
    const t = await issueTaskToken(redis, { taskId: 'task-a', maxUsd: 5 }, 600);
    const r = await post(t, { model: 'claude-opus-5-5', max_tokens: 10, messages: [] });
    expect(r.status).toBe(200);
    await r.json();
    const s = await post(t, { model: 'claude-opus-5-5', max_tokens: 10, stream: true, messages: [] });
    expect(await s.text()).toContain('message_delta');
    expect(seen.map((x) => x.key)).toEqual([REAL_KEY, REAL_KEY]);
    expect(seen.every((x) => x.auth === undefined)).toBe(true);
    const u = await readTaskUsage(redis, 'task-a');
    expect(u).toMatchObject({ requests: 2, inputTokens: 3000, outputTokens: 600 });
    expect(u.costUsd).toBeCloseTo((3000 * 4 + 600 * 20) / 1e6, 6);
    expect((await readTaskUsage(redis, 'task-b')).requests).toBe(0);
  });

  it('refuses endpoints other than messages, count_tokens and models', async () => {
    const t = await issueTaskToken(redis, { taskId: 'paths', maxUsd: 5 }, 600);
    seen = [];
    expect((await post(t, {}, '/v1/messages/batches')).status).toBe(403);
    expect((await post(t, {}, '/v1/files')).status).toBe(403);
    expect((await fetch(base + '/v1/organizations/me', { headers: { 'x-api-key': t } })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('stops a task at its spending limit and everything at the daily limit', async () => {
    const t = await issueTaskToken(redis, { taskId: 'small', maxUsd: 0.000001 }, 600);
    expect((await post(t, { model: 'claude-opus-5-5', messages: [] })).status).toBe(200); // first call spends past the limit
    const blocked = await post(t, { model: 'claude-opus-5-5', messages: [] });
    expect(blocked.status).toBe(403);
    expect(JSON.stringify(await blocked.json())).toContain('task spending limit');
    redis.kv.set(`llmb:day:${new Date().toISOString().slice(0, 10)}`, String(5_000_000));
    const other = await issueTaskToken(redis, { taskId: 'other', maxUsd: 5 }, 600);
    const daily = await post(other, { model: 'claude-opus-5-5', messages: [] });
    expect(daily.status).toBe(403);
    expect(JSON.stringify(await daily.json())).toContain('daily spending limit');
  });
});
