#!/usr/bin/env node
/**
 * Data integrity check: counts per collection, and every stored project secret
 * decrypts with ENCRYPTION_KEY from backend/.env (AES-256-GCM, same format as
 * backend/src/utils). Prints counts only, never a value.
 *   node scripts/db/check-data.mjs              # database in backend/.env MONGODB_URI
 *   CHECK_URI=... node scripts/db/check-data.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDnsServers } from '../lib/dns-fix.mjs';
ensureDnsServers(() => undefined);
const { MongoClient } = await import('mongodb');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = Object.fromEntries(fs.readFileSync(path.join(root, 'backend', '.env'), 'utf8').split(/\r?\n/)
  .map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
const uri = process.env.CHECK_URI || env.MONGODB_URI;
const raw = env.ENCRYPTION_KEY;
const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');

function decrypt(payload) {
  const [v, iv, tag, data] = payload.split(':');
  if (v !== 'v1') throw new Error('version');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

const host = (uri.match(/@([^/?]+)/) || uri.match(/\/\/([^/?]+)/))[1];
const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 20000 });
let failed = false;
try {
  const db = client.db();
  console.log(`database "${db.databaseName}" on ${host}`);
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
  for (const n of names) console.log(`  ${n.padEnd(22)} ${await db.collection(n).countDocuments()}`);
  const users = await db.collection('users').countDocuments().catch(() => 0);
  const hashed = await db.collection('users').countDocuments({ passwordHash: { $exists: true, $ne: '' } }).catch(() => 0);
  console.log(`users: ${users}, with a password hash: ${hashed}`);
  let ok = 0, bad = 0;
  for await (const p of db.collection('projects').find({ 'secrets.0': { $exists: true } }, { projection: { secrets: 1 } })) {
    for (const s of p.secrets) { try { decrypt(s.value); ok++; } catch { bad++; } }
  }
  console.log(`project secrets: ${ok} decrypt with the current ENCRYPTION_KEY, ${bad} do not`);
  if (bad) failed = true;
} finally { await client.close(); }
process.exit(failed ? 1 : 0);
