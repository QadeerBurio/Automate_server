#!/usr/bin/env node
/**
 * Real AI task -> real pull request, through the Docker cloud worker.
 *
 *   node scripts/tests/ai-pr-test.mjs [--api http://127.0.0.1:4000] [--repo QadeerBurio/devos-integration-test] [--check-only]
 *
 * 1. Logs in with .devos-data/admin-login.txt, checks /api/github/status.
 * 2. Finds or creates the project for the repository: executionMode cloud, push + PR automatic,
 *    merge_default_branch FORBIDDEN (DevOS can open the PR but can never merge it).
 * 3. Records main's SHA on GitHub, creates the task, follows it to a terminal state.
 * 4. Verifies: COMPLETED, all four agents ran, review passed, branch on GitHub, PR open with the
 *    DevOS URL, PR not merged, main unchanged, no sandbox container left behind.
 * Uses the App installation token only for read-only GitHub checks; nothing is printed that is secret.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const api = arg('--api', 'http://127.0.0.1:4000');
const repo = arg('--repo', 'QadeerBurio/devos-integration-test');
const [owner, name] = repo.split('/');
const checkOnly = process.argv.includes('--check-only');
const TERMINAL = ['COMPLETED', 'FAILED', 'CANCELLED', 'NEEDS_ATTENTION', 'WAITING_FOR_APPROVAL'];
const TASK = 'Implement a multiplication function in calculator.js. Add tests for positive numbers, negative numbers and zero. Run all tests and complete an independent review.';

let failures = 0;
const row = (ok, what, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`); };
const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)}  ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- GitHub (read-only, App installation token) ----
const env = Object.fromEntries(fs.readFileSync(path.join(root, 'backend', '.env'), 'utf8').split(/\r?\n/)
  .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
async function ghToken() {
  const key = crypto.createPrivateKey(fs.readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH));
  const now = Math.floor(Date.now() / 1000);
  const b64u = (b) => Buffer.from(b).toString('base64url');
  const unsigned = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64u(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID }))}`;
  const jwt = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
  const inst = await gh('GET', `/repos/${owner}/${name}/installation`, jwt, 'Bearer');
  const tok = await gh('POST', `/app/installations/${inst.json.id}/access_tokens`, jwt, 'Bearer', { repositories: [name], permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' } });
  return tok.json.token;
}
async function gh(method, p, token, kind = 'token', data) {
  const r = await fetch(`https://api.github.com${p}`, { method, body: data ? JSON.stringify(data) : undefined,
    headers: { authorization: `${kind} ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'devos-pr-test' } });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---- DevOS API ----
let token;
async function call(method, p, body) {
  const r = await fetch(api + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const json = await r.json().catch(() => null);
  if (r.status >= 400) throw new Error(`${method} ${p} -> ${r.status} ${json?.error ?? ''} ${json?.details ? JSON.stringify(json.details) : ''}`);
  return json;
}
const login = fs.readFileSync(path.join(root, '.devos-data', 'admin-login.txt'), 'utf8');
const lr = await fetch(api + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: /Email:\s*(\S+)/.exec(login)[1], password: /Password:\s*(.+)/.exec(login)[1].trim() }) });
token = (await lr.json()).token;
if (!token) { console.error('login failed'); process.exit(1); }

const status = await call('GET', '/api/github/status');
row(status.configured === true, 'backend reports GitHub configured');

const url = `https://github.com/${repo}`;
const list = await call('GET', '/api/projects');
let project = (Array.isArray(list) ? list : list.items).find((p) => (p.repositoryUrl || '').replace(/\.git$/, '') === url);
const wanted = {
  executionMode: 'cloud',
  defaultBranch: 'main',
  configuration: { installCommand: 'npm install --no-audit --no-fund', testCommand: 'npm test', maxConcurrentTasks: 1, mergeMode: 'manual' },
  agentPermissions: { push_task_branch: 'automatic', create_pull_request: 'automatic', merge_default_branch: 'forbidden' },
};
if (!project) {
  project = await call('POST', '/api/projects', { name: 'devos-integration-test', description: 'Real PR verification project', repositoryUrl: url, technologyStack: ['node'], ...wanted });
  log(`created project ${project._id}`);
} else {
  project = await call('PATCH', `/api/projects/${project._id}`, wanted);
  log(`using project ${project._id}`);
}
row(project.agentPermissions?.merge_default_branch === 'forbidden', 'project forbids merging (PR is never merged by DevOS)');

const ght = await ghToken();
const mainBefore = (await gh('GET', `/repos/${owner}/${name}/branches/main`, ght)).json?.commit?.sha;
row(Boolean(mainBefore), 'main readable on GitHub', mainBefore?.slice(0, 8));
if (checkOnly) { console.log(failures ? `${failures} check(s) FAILED` : 'pre-checks passed'); process.exit(failures ? 1 : 0); }

const t = await call('POST', '/api/tasks', { projectId: project._id, title: 'Add multiplication function', description: TASK, executionMode: 'cloud', approvalLevel: 'none' });
log(`created task ${t._id}`);
let d, last = '';
const end = Date.now() + 60 * 60_000;
while (Date.now() < end) {
  d = await call('GET', `/api/tasks/${t._id}`);
  if (d.task.status !== last) { last = d.task.status; log(`  ${last}${d.task.statusMessage ? ` - ${d.task.statusMessage}` : ''}`); }
  if (TERMINAL.includes(d.task.status)) break;
  await sleep(5000);
}
const { task, executions } = d;
row(task.status === 'COMPLETED', 'task completed', `${task.status}${task.statusMessage ? `: ${task.statusMessage}` : ''}`);
const agents = [...new Set(executions.map((e) => e.agentType))];
row(['planning', 'coding', 'testing', 'reviewing'].every((a) => agents.includes(a)), 'planning, coding, testing and review agents ran', agents.join(','));
const rev = executions.filter((e) => e.agentType === 'reviewing').sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt)).at(-1);
row(rev?.status === 'succeeded' && task.result?.review?.verdict === 'pass', 'independent review passed', `${rev?.status}, verdict ${task.result?.review?.verdict}`);
const test = (task.result?.checks ?? []).find((c) => c.name === 'test');
row(test?.status === 'passed', 'tests passed in the sandbox', test?.status);

const branch = task.branchName;
const b = await gh('GET', `/repos/${owner}/${name}/branches/${encodeURIComponent(branch)}`, ght);
row(b.status === 200 && b.json.commit.sha === task.result?.git?.commitSha, `branch ${branch} pushed with the task commit`, b.json?.commit?.sha?.slice(0, 8));
row(Boolean(task.pullRequestUrl), 'PR URL stored in DevOS', task.pullRequestUrl ?? 'none');
if (task.pullRequestNumber) {
  const pr = (await gh('GET', `/repos/${owner}/${name}/pulls/${task.pullRequestNumber}`, ght)).json;
  row(pr?.state === 'open' && !pr.merged, 'PR is open and not merged', `#${pr?.number} ${pr?.state}`);
  row(pr?.head?.ref === branch && pr?.base?.ref === 'main', 'PR goes from the task branch into main');
  const files = (await gh('GET', `/repos/${owner}/${name}/pulls/${task.pullRequestNumber}/files`, ght)).json ?? [];
  row(files.some((f) => f.filename === 'calculator.js') && files.some((f) => /test/.test(f.filename)), 'PR changes calculator.js and its tests', files.map((f) => f.filename).join(', '));
}
const mainAfter = (await gh('GET', `/repos/${owner}/${name}/branches/main`, ght)).json?.commit?.sha;
row(mainAfter === mainBefore, 'main unchanged on GitHub', mainAfter?.slice(0, 8));
await gh('DELETE', '/installation/token', ght);

const docker = 'E:/Docker/Program/resources/bin/docker.exe';
const left = spawnSync(docker, ['ps', '-a', '--filter', `name=${t._id}`, '--format', '{{.Names}}'], { encoding: 'utf8' }).stdout.trim();
row(left === '', 'no sandbox container left behind', left || 'none');
console.log(failures ? `${failures} check(s) FAILED` : 'Real PR verification passed');
process.exit(failures ? 1 : 0);
