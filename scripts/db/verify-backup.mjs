#!/usr/bin/env node
// Verify a backup file without restoring it:
//   node scripts/db/verify-backup.mjs backups/devos-<time>.ejson.gz
// .ejson.gz: gzip integrity, header present, every line valid JSON, and the
//            document count equals the count recorded in the end record.
// .archive.gz: gzip integrity only (mongodump format).
import fs from 'node:fs';
import readline from 'node:readline';
import zlib from 'node:zlib';

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('usage: node scripts/db/verify-backup.mjs <backup file>');
  process.exit(2);
}
const stream = fs.createReadStream(file).pipe(zlib.createGunzip());
if (file.endsWith('.archive.gz')) {
  let bytes = 0;
  stream.on('data', (d) => (bytes += d.length));
  stream.on('error', (e) => { console.error(`CORRUPT: ${e.message}`); process.exit(1); });
  stream.on('end', () => { console.log(`OK gzip intact (${bytes} bytes uncompressed)`); });
} else {
  let header = null, end = null, docs = 0, n = 0;
  const perCollection = {};
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line) continue;
      n++;
      const rec = JSON.parse(line);
      if (rec.type === 'header') header = rec;
      else if (rec.type === 'end') end = rec;
      else if (rec.c) { docs++; perCollection[rec.c] = (perCollection[rec.c] ?? 0) + 1; }
    }
  } catch (e) {
    console.error(`CORRUPT at line ${n + 1}: ${e.message}`);
    process.exit(1);
  }
  if (!header) { console.error('INVALID: no header record'); process.exit(1); }
  if (!end) { console.error('INCOMPLETE: no end record (backup was cut off)'); process.exit(1); }
  if (end.documents !== docs) { console.error(`INCOMPLETE: end record says ${end.documents} documents, file has ${docs}`); process.exit(1); }
  console.log(`OK ${docs} documents in ${header.collections.length} collections from "${header.database}" (${header.createdAt})`);
  for (const [c, k] of Object.entries(perCollection)) console.log(`   ${c}: ${k}`);
}
