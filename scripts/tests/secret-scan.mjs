#!/usr/bin/env node
/**
 * Scan folders for secrets before they are committed or published.
 * Checks every file for (1) the real values in this machine's .env files and
 * (2) common credential formats. Prints file names and counts only, never a value.
 *   node scripts/tests/secret-scan.mjs <dir> [<dir> ...]     exit 1 if anything is found
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const envFiles = ['backend/.env', 'local-agent/.env', 'deploy/.env.prod'].map((f) => path.join(root, f)).filter((f) => fs.existsSync(f));
const known = [];
for (const f of envFiles) {
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.+)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim();
    // Skip non-secret settings (URLs to localhost, numbers, booleans, model names, short values).
    if (v.length < 12 || /^(https?:\/\/(localhost|127\.0\.0\.1)|true|false|\d+$)/i.test(v) || /^(NODE_ENV|PORT|CORS_ORIGIN|PUBLIC_URL|PUBLIC_API_URL|CLAUDE_MODEL|DOCKER_\w+|CLOUD_\w+|DEVOS_(SERVER_URL|ALLOWED_ROOTS|WORKSPACE_ROOT|STATE_DIR)|MONGODB_URI_LOCAL|SANDBOX_\w+|GLOBAL_CONCURRENCY|LATEST_AGENT_VERSION|JWT_EXPIRES_IN|COMMAND_APPROVAL_TIMEOUT_MS|LLM_\w+|\w+_PATH)$/.test(m[1])) continue;
    if (/^(mongodb|redis):\/\/(127\.0\.0\.1|localhost|host\.docker\.internal|redis)[:/]/.test(v)) continue;
    known.push({ name: m[1], value: v });
  }
}
const patterns = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['mongodb URI with password', /mongodb(\+srv)?:\/\/[^\s:@/'"`]+:[^\s@/'"`<>*]+@/],
  ['Anthropic API key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /sk-(proj-)?[A-Za-z0-9]{32,}/],
  ['GitHub token', /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/],
  ['DevOS machine token', /\bdvm_[A-Za-z0-9_-]{20,}/],
  ['AWS key', /AKIA[0-9A-Z]{16}/],
];

let hits = 0, scanned = 0;
function scan(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return; // binary
  const text = buf.toString('utf8');
  scanned++;
  for (const k of known) if (text.includes(k.value)) { hits++; console.log(`FOUND real value of ${k.name} in ${file}`); }
  for (const [what, re] of patterns) if (re.test(text)) { hits++; console.log(`FOUND ${what} pattern in ${file}`); }
}
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p); else scan(p);
  }
}
const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('usage: node scripts/tests/secret-scan.mjs <dir> ...'); process.exit(2); }
for (const d of dirs) walk(path.resolve(d));
console.log(`${scanned} text files scanned against ${known.length} real secret values and ${patterns.length} credential patterns: ${hits ? `${hits} finding(s)` : 'nothing found'}`);
process.exit(hits ? 1 : 0);
