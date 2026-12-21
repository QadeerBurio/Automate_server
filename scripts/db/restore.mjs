#!/usr/bin/env node
// Restore a backup made by scripts/db/backup.mjs.
//
//   node scripts/db/restore.mjs <backup file> --uri mongodb://127.0.0.1:27017/devos_restore [--drop]
//
// Safety: --uri is required (no default, so the live database is never the
// target by accident), and a target database that already has data is
// refused unless --drop is given.
//   .ejson.gz   restored with the Node driver (documents and indexes)
//   .archive.gz restored with mongorestore (needs MongoDB Database Tools)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { ensureDnsServers } from '../lib/dns-fix.mjs';
ensureDnsServers((m) => console.log(m));

const file = process.argv[2];
const i = process.argv.indexOf('--uri');
// RESTORE_URI keeps a URI with credentials off the command line (process lists, shell history).
const uri = i > 0 ? process.argv[i + 1] : process.env.RESTORE_URI;
const drop = process.argv.includes('--drop');
if (!file || !uri || !fs.existsSync(file)) {
  console.error('usage: node scripts/db/restore.mjs <backup file> --uri <target mongodb uri> [--drop]');
  process.exit(2);
}

const { MongoClient, BSON } = await import('mongodb');
const client = await MongoClient.connect(uri);
try {
  const db = client.db();
  const existing = (await db.listCollections({}, { nameOnly: true }).toArray()).filter((c) => !c.name.startsWith('system.'));
  if (existing.length && !drop) {
    console.error(`target database "${db.databaseName}" already has ${existing.length} collection(s); pass --drop to replace it`);
    process.exit(1);
  }
  if (file.endsWith('.archive.gz')) {
    await client.close();
    const r = spawnSync('mongorestore', [`--uri=${uri}`, `--archive=${file}`, '--gzip', ...(drop ? ['--drop'] : [])], { stdio: 'inherit' });
    process.exit(r.error ? 1 : (r.status ?? 1));
  }
  if (drop) for (const c of existing) await db.collection(c.name).drop();

  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let batch = [];
  let current = null;
  let count = 0;
  let expected = null;
  const flush = async () => {
    if (batch.length) await db.collection(current).insertMany(batch, { ordered: true });
    count += batch.length;
    batch = [];
  };
  for await (const line of rl) {
    if (!line) continue;
    const rec = JSON.parse(line);
    if (rec.type === 'collection') {
      await flush();
      current = rec.name;
      await db.createCollection(current).catch(() => undefined);
      for (const { key, name, v: _v, ns: _ns, ...opts } of rec.indexes) await db.collection(current).createIndex(key, { name, ...opts });
    } else if (rec.type === 'end') {
      expected = rec.documents;
    } else if (rec.c) {
      batch.push(BSON.EJSON.deserialize(rec.d, { relaxed: false }));
      if (batch.length >= 500) await flush();
    }
  }
  await flush();
  if (expected !== null && expected !== count) {
    console.error(`restored ${count} documents but the backup says ${expected}: backup incomplete or corrupt`);
    process.exit(1);
  }
  console.log(`restored ${count} documents into "${db.databaseName}"`);
} finally {
  await client.close().catch(() => undefined);
}
