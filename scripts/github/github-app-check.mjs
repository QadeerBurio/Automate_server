#!/usr/bin/env node
/**
 * GitHub App check. Never prints the key, a JWT or a token.
 *   node scripts/github/github-app-check.mjs --key <pem file> [--app-id 6334106] [--fingerprint SHA256:...] [--repo owner/name]
 * Without --key it uses GITHUB_APP_PRIVATE_KEY_PATH from backend/.env.
 *
 * 1. Key fingerprint, computed as GitHub does: base64(sha256(public key as DER SubjectPublicKeyInfo)).
 * 2. App JWT -> GET /app: name, owner, granted permissions, events.
 * 3. GET /app/installations: where it is installed, and which repositories it can reach.
 * 4. For --repo: installation lookup, an installation token narrowed to that repository with
 *    contents:write, then a branch listing with that token (proves clone/push scope).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const env = Object.fromEntries(fs.readFileSync(path.join(root, 'backend', '.env'), 'utf8').split(/\r?\n/)
  .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
const keyFile = arg('--key', env.GITHUB_APP_PRIVATE_KEY_PATH);
const appId = arg('--app-id', env.GITHUB_APP_ID || '6334106');
const expected = arg('--fingerprint');
const repo = arg('--repo', 'QadeerBurio/devos-integration-test');

let failures = 0;
const row = (ok, what, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`); };

if (!keyFile || !fs.existsSync(keyFile)) { row(false, 'key file found', keyFile || 'no --key and no GITHUB_APP_PRIVATE_KEY_PATH'); process.exit(1); }
let key;
try { key = crypto.createPrivateKey(fs.readFileSync(keyFile)); } catch (e) { row(false, 'key file is a valid private key', e.code ?? 'unreadable'); process.exit(1); }
row(key.asymmetricKeyType === 'rsa', 'key is an RSA private key', `${key.asymmetricKeyType}, ${key.asymmetricKeyDetails?.modulusLength} bits`);
const der = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
const fp = 'SHA256:' + crypto.createHash('sha256').update(der).digest('base64');
console.log(`INFO  key fingerprint ${fp}`);
if (expected) row(fp === expected, 'fingerprint matches the one GitHub shows', expected);

const b64u = (b) => Buffer.from(b).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
const body = b64u(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
const jwt = `${head}.${body}.${b64u(crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key))}`;

async function gh(method, p, token, kind = 'Bearer', data) {
  const r = await fetch(`https://api.github.com${p}`, { method, body: data ? JSON.stringify(data) : undefined,
    headers: { authorization: `${kind} ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'devos-app-check' } });
  const json = await r.json().catch(() => null);
  return { status: r.status, json, remaining: r.headers.get('x-ratelimit-remaining') };
}

const me = await gh('GET', '/app', jwt);
row(me.status === 200, 'App JWT accepted by GitHub (key belongs to this App ID)', me.status === 200 ? `${me.json.slug}, owner ${me.json.owner?.login}` : `${me.status} ${me.json?.message ?? ''}`);
if (me.status !== 200) process.exit(1);
console.log(`INFO  permissions: ${Object.entries(me.json.permissions).map(([k, v]) => `${k}:${v}`).join(', ')}`);
console.log(`INFO  events: ${(me.json.events || []).join(', ') || 'none'}`);
const p = me.json.permissions;
row(p.metadata === 'read' && p.contents === 'write' && p.pull_requests === 'write', 'minimum permissions granted (metadata:read, contents:write, pull_requests:write)');

const inst = await gh('GET', '/app/installations', jwt);
const list = inst.json ?? [];
row(inst.status === 200 && list.length > 0, 'App is installed somewhere', `${list.length} installation(s)`);
for (const i of list) console.log(`INFO  installation ${i.id} on ${i.account?.login} (${i.repository_selection})`);

const [owner, name] = repo.split('/');
const ri = await gh('GET', `/repos/${owner}/${name}/installation`, jwt);
row(ri.status === 200, `installed on ${repo}`, ri.status === 200 ? `installation ${ri.json.id}` : `${ri.status} ${ri.json?.message ?? ''}`);
if (ri.status !== 200) process.exit(1);
const tok = await gh('POST', `/app/installations/${ri.json.id}/access_tokens`, jwt, 'Bearer', { repositories: [name], permissions: { contents: 'write', metadata: 'read' } });
row(tok.status === 201, 'repository-scoped installation token issued', tok.status === 201 ? `expires ${tok.json.expires_at}, permissions ${JSON.stringify(tok.json.permissions)}` : `${tok.status} ${tok.json?.message ?? ''}`);
if (tok.status !== 201) process.exit(1);
const repos = await gh('GET', '/installation/repositories', tok.json.token, 'token');
row(repos.status === 200 && repos.json.repositories.length === 1 && repos.json.repositories[0].full_name === repo, 'token reaches exactly this one repository', (repos.json?.repositories ?? []).map((r) => r.full_name).join(', '));
const br = await gh('GET', `/repos/${owner}/${name}/branches`, tok.json.token, 'token');
row(br.status === 200, 'branch discovery with the scoped token', (br.json ?? []).map((b) => b.name).join(', '));
// Reading pull requests is public on a public repository, so a GET proves nothing. Try to OPEN one from a
// branch that cannot exist: a token with pull_requests:write gets 422 (validation), one without it gets 403.
// Either way no pull request is created.
const prs = await gh('POST', `/repos/${owner}/${name}/pulls`, tok.json.token, 'token',
  { title: 'devos scope probe', head: `devos-no-such-branch-${Date.now()}`, base: 'main' });
row(prs.status === 403, 'the scoped token cannot open pull requests (sandbox token stays narrow)', String(prs.status));
await gh('DELETE', '/installation/token', tok.json.token, 'token'); // revoke right away
console.log(`INFO  rate limit remaining: ${br.remaining}`);
console.log(failures ? `${failures} check(s) FAILED` : 'GitHub App checks passed');
process.exit(failures ? 1 : 0);
