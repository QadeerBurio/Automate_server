#!/usr/bin/env node
/**
 * API smoke test against a running backend: logs in with the admin account in
 * .devos-data/admin-login.txt (never printed), then calls every read endpoint
 * and expects JSON and no server error. Read-only: creates nothing.
 *   node scripts/tests/smoke-api.mjs [--api http://127.0.0.1:4000] [--web http://127.0.0.1:3000]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const api = arg('--api', 'http://127.0.0.1:4000');
const web = arg('--web', 'http://127.0.0.1:3000');
const login = fs.readFileSync(path.join(root, '.devos-data', 'admin-login.txt'), 'utf8');
const email = /Email:\s*(\S+)/.exec(login)[1];
const password = /Password:\s*(.+)/.exec(login)[1].trim();

let failures = 0;
const row = (ok, what, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'OK  ' : 'FAIL'}  ${what}${detail ? `  ${detail}` : ''}`); };

async function call(method, p, token, body) {
  const r = await fetch(api + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let json = null;
  try { json = await r.json(); } catch { /* not JSON */ }
  return { status: r.status, json };
}

for (const p of ['/health', '/ready']) { const r = await fetch(api + p); row(r.ok, `GET ${p}`, String(r.status)); }
row((await call('POST', '/api/auth/login', null, { email, password: password + 'x' })).status === 401, 'wrong password rejected');
row((await call('GET', '/api/tasks')).status === 401, 'no token rejected');
const lr = await call('POST', '/api/auth/login', null, { email, password });
const token = lr.json?.token;
row(lr.status === 200 && !!token, 'admin login', String(lr.status));
if (!token) process.exit(1);
const me = await call('GET', '/api/auth/me', token);
row(me.status === 200 && me.json && !JSON.stringify(me.json).includes('passwordHash'), 'GET /api/auth/me (no password hash)');

const lists = ['/api/auth/status', '/api/users', '/api/dashboard/overview', '/api/projects', '/api/github/status', '/api/tasks', '/api/agents',
  '/api/executions', '/api/machines', '/api/approvals', '/api/activity', '/api/reports', '/api/reports/summary', '/api/notifications'];
const got = {};
for (const p of lists) {
  const r = await call('GET', p, token);
  got[p] = r.json;
  const leak = /passwordHash|tokenHash|"secrets":\[\{[^\]]*"value"/.test(JSON.stringify(r.json ?? ''));
  row(r.status === 200 && r.json !== null && !leak, `GET ${p}`, `${r.status}${leak ? ' LEAKS A SECRET FIELD' : ''}`);
}
const arr = (x) => (Array.isArray(x) ? x : x?.items ?? x?.tasks ?? x?.projects ?? []);
const project = arr(got['/api/projects'])[0];
if (project) {
  for (const p of [`/api/projects/${project._id}`, `/api/projects/${project._id}/history`]) {
    const r = await call('GET', p, token);
    row(r.status === 200, `GET ${p.replace(project._id, ':id')}`, String(r.status));
  }
  // GitHub is not configured: these must answer with a clear client error, not a crash.
  for (const p of ['repo', 'branches', 'commits', 'runs', 'deployments']) {
    const r = await call('GET', `/api/projects/${project._id}/github/${p}`, token);
    row(r.status < 500 || r.status === 503, `GET /api/projects/:id/github/${p}`, `${r.status} ${r.json?.error ?? ''}`.trim());
  }
}
const task = arr(got['/api/tasks'])[0];
if (task) {
  for (const p of [`/api/tasks/${task._id}`, `/api/tasks/${task._id}/activity`]) {
    const r = await call('GET', p, token);
    row(r.status === 200, `GET ${p.replace(task._id, ':id')}`, String(r.status));
  }
}
const report = arr(got['/api/reports'])[0];
if (report) {
  const r = await call('GET', `/api/reports/tasks/${report.taskId}`, token);
  row(r.status === 200 && typeof r.json?.markdown === 'string', 'GET /api/reports/tasks/:id (task with a report)', String(r.status));
}
row((await call('GET', '/api/reports/tasks/000000000000000000000000', token)).status === 404, 'report of a task without one -> 404');
row((await call('GET', '/api/tasks/000000000000000000000000', token)).status === 404, 'unknown task -> 404');
row((await call('GET', '/api/tasks/not-an-id', token)).status < 500, 'malformed id -> client error');

for (const p of ['/login', '/', '/dashboard', '/tasks', '/projects', '/agents', '/approvals', '/reports', '/github', '/monitoring', '/settings']) {
  try {
    const r = await fetch(web + p, { redirect: 'manual' });
    row(r.status < 500 && r.status !== 404, `dashboard ${p}`, String(r.status));
  } catch (e) { row(false, `dashboard ${p}`, e.message); }
}
console.log(failures ? `${failures} check(s) failed` : 'all API and dashboard checks passed');
process.exit(failures ? 1 : 0);
