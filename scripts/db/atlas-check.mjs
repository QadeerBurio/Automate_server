#!/usr/bin/env node
// Check a MongoDB Atlas connection for DevOS without ever printing the
// connection string or password.
//
//   node scripts/db/atlas-check.mjs [--key MONGODB_URI_ATLAS]
//
// Reads the URI from backend/.env (default key MONGODB_URI_ATLAS), then checks:
// database name, TLS, authentication, the user's roles (least privilege),
// whether the target database is empty, a write/read/delete round trip in a
// scratch collection, and connection-pool settings. Exit code 0 = usable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { ensureDnsServers } from '../lib/dns-fix.mjs';
ensureDnsServers((m) => console.log(m));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const i = process.argv.indexOf('--key');
const key = i > 0 ? process.argv[i + 1] : 'MONGODB_URI_ATLAS';
const envText = fs.readFileSync(path.join(root, 'backend', '.env'), 'utf8');
const uri = envText.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();
if (!uri) {
  console.error(`${key} is not set in backend/.env. Run: powershell -ExecutionPolicy Bypass -File scripts\\set-secret.ps1 -Key ${key}`);
  process.exit(2);
}
const redacted = uri.replace(/\/\/[^@/]*@/, '//***:***@').replace(/\?.*$/, '?…');
let ok = true;
const report = (pass, name, detail = '') => {
  if (!pass) ok = false;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};
const warn = (name, detail) => console.log(`WARN  ${name}  — ${detail}`);

console.log(`Target: ${redacted}`);
let u;
try {
  u = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:'));
} catch {
  report(false, 'URI parses');
  process.exit(1);
}
const dbName = decodeURIComponent(u.pathname.replace(/^\//, ''));
report(Boolean(dbName) && !['admin', 'local', 'config', 'test'].includes(dbName), 'URI names a dedicated database', dbName ? `"${dbName}"` : 'add /devos before the ? in the URI');
report(uri.startsWith('mongodb+srv://') || /[?&](tls|ssl)=true/i.test(uri), 'TLS required (mongodb+srv or tls=true)');

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000, appName: 'devos-atlas-check' });
const t0 = Date.now();
try {
  await client.connect();
  const db = client.db(dbName);
  await db.command({ ping: 1 });
  report(true, 'Connect + authenticate', `${Date.now() - t0} ms`);

  const status = await db.admin().command({ connectionStatus: 1, showPrivileges: false });
  const users = status.authInfo?.authenticatedUsers ?? [];
  const roles = (status.authInfo?.authenticatedUserRoles ?? []).map((r) => `${r.role}@${r.db}`);
  report(users.length > 0, 'Authenticated user', users.map((x) => x.user.replace(/^(.{2}).*$/, '$1***')).join(', '));
  console.log(`      roles: ${roles.join(', ') || '(none reported)'}`);
  const broad = roles.filter((r) => /^(atlasAdmin|root|dbAdminAnyDatabase|readWriteAnyDatabase|clusterAdmin|userAdminAnyDatabase)@/.test(r));
  if (broad.length) warn('Least privilege', `user has broad roles (${broad.join(', ')}); DevOS needs only readWrite on "${dbName}"`);
  else report(true, 'Least privilege', `no cluster-wide roles`);

  const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).filter((c) => !c.name.startsWith('system.') && c.name !== '_devos_check');
  if (cols.length) warn('Target database is NOT empty', `${cols.length} collection(s): migration will refuse to write here without explicit approval`);
  else report(true, 'Target database is empty', 'safe migration target');

  const probe = db.collection('_devos_check');
  const id = `check-${Date.now()}`;
  await probe.insertOne({ _id: id, at: new Date() });
  const back = await probe.findOne({ _id: id });
  await probe.deleteOne({ _id: id });
  if (!(await probe.countDocuments())) await probe.drop().catch(() => undefined);
  report(back?._id === id, 'Write / read / delete round trip');

  const hello = await db.admin().command({ hello: 1 });
  report(true, 'Topology', `${hello.setName ? 'replica set ' + hello.setName : 'standalone'}; max wire ${hello.maxWireVersion}`);
  console.log(`      pool: maxPoolSize ${client.options.maxPoolSize}, retryWrites ${client.options.retryWrites}, retryReads ${client.options.retryReads}`);
} catch (err) {
  const msg = String(err?.message ?? err).replace(/\/\/[^@/]*@/g, '//***@');
  report(false, 'Connect / query', msg);
  if (/alert number 80|tlsv1 alert internal error/i.test(msg)) console.log('      Hint: Atlas closes TLS like this when this PC\'s public IP is not on the access list: Atlas → Security → Network Access → Add Current IP Address.');
  else if (/querySrv|ENOTFOUND/i.test(msg)) console.log('      Hint: DNS lookup of the Atlas cluster failed; check the cluster name and this PC\'s internet/DNS.');
  else if (/IP|whitelist|access list|ECONNREFUSED|timed out|Server selection/i.test(msg)) console.log('      Hint: add this PC\'s public IP in Atlas → Security → Network Access.');
  if (/auth|Authentication failed/i.test(msg)) console.log('      Hint: check the database user name and password in Atlas → Security → Database Access.');
} finally {
  await client.close().catch(() => undefined);
}
console.log(ok ? '\nAtlas connection is usable for DevOS.' : '\nAtlas check FAILED.');
process.exit(ok ? 0 : 1);
