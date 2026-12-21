#!/usr/bin/env node
// MongoDB backup into backups/ (keeps the newest N, default 14).
//
//   node scripts/db/backup.mjs [--uri mongodb://127.0.0.1:27017/devos] [--out backups] [--keep 14] [--driver]
//
// Uses mongodump (MongoDB Database Tools) when it is on PATH, producing
// devos-<time>.archive.gz. Without mongodump (or with --driver) it uses the
// Node MongoDB driver and writes devos-<time>.ejson.gz: one JSON line per
// document in canonical Extended JSON, so ObjectIds, dates and binary data
// round-trip exactly. Restore either kind with scripts/db/restore.mjs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { ensureDnsServers } from '../lib/dns-fix.mjs';
ensureDnsServers((m) => console.log(m));

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const uri = arg('uri', process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/devos');
const out = path.resolve(arg('out', 'backups'));
const keep = Number(arg('keep', '14'));
const forceDriver = process.argv.includes('--driver');
const redact = (u) => u.replace(/\/\/[^@/]*@/, '//***@');

fs.mkdirSync(out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

const hasMongodump = !forceDriver && !spawnSync('mongodump', ['--version'], { stdio: 'ignore' }).error;
let file;
if (hasMongodump) {
  file = path.join(out, `devos-${stamp}.archive.gz`);
  const r = spawnSync('mongodump', [`--uri=${uri}`, `--archive=${file}`, '--gzip'], { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
} else {
  const { MongoClient, BSON } = await import('mongodb');
  file = path.join(out, `devos-${stamp}.ejson.gz`);
  const client = await MongoClient.connect(uri);
  try {
    const db = client.db();
    const collections = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'));
    let total = 0;
    async function* lines() {
      yield JSON.stringify({ type: 'header', database: db.databaseName, createdAt: new Date().toISOString(), collections }) + '\n';
      for (const name of collections) {
        const indexes = await db.collection(name).indexes();
        yield JSON.stringify({ type: 'collection', name, indexes: indexes.filter((i) => i.name !== '_id_') }) + '\n';
        for await (const doc of db.collection(name).find({})) {
          total++;
          yield JSON.stringify({ c: name, d: BSON.EJSON.serialize(doc, { relaxed: false }) }) + '\n';
        }
      }
      yield JSON.stringify({ type: 'end', documents: total }) + '\n';
    }
    await pipeline(Readable.from(lines()), zlib.createGzip(), fs.createWriteStream(file));
    console.log(`${collections.length} collections, ${total} documents from ${redact(uri)}`);
  } finally {
    await client.close();
  }
}
console.log(`backup written: ${file} (${fs.statSync(file).size} bytes)`);

const old = fs
  .readdirSync(out)
  .filter((f) => /^devos-.*\.(archive|ejson)\.gz$/.test(f))
  .sort()
  .reverse()
  .slice(keep);
for (const f of old) fs.rmSync(path.join(out, f));
if (old.length) console.log(`removed ${old.length} old backup(s)`);
