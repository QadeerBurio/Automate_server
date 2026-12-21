#!/usr/bin/env node
/**
 * Compare two MongoDB databases: document count and index names per collection.
 * URIs come from the environment (SRC_URI, DST_URI) so credentials never appear
 * on a command line or in output. Exit 0 only if every collection matches.
 */
import { ensureDnsServers } from '../lib/dns-fix.mjs';
ensureDnsServers(() => undefined);
const { MongoClient } = await import('mongodb');

const src = process.env.SRC_URI, dst = process.env.DST_URI;
if (!src || !dst) { console.error('set SRC_URI and DST_URI'); process.exit(2); }

async function describe(uri) {
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const db = client.db();
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
    const out = { name: db.databaseName, cols: {} };
    for (const n of names) {
      out.cols[n] = {
        count: await db.collection(n).countDocuments(),
        indexes: (await db.collection(n).indexes()).map((i) => i.name).sort().join(','),
      };
    }
    return out;
  } finally { await client.close(); }
}

const a = await describe(src), b = await describe(dst);
let ok = true, total = 0;
console.log(`source "${a.name}"  ->  target "${b.name}"`);
for (const n of new Set([...Object.keys(a.cols), ...Object.keys(b.cols)])) {
  const x = a.cols[n], y = b.cols[n];
  const same = x && y && x.count === y.count && x.indexes === y.indexes;
  if (!same) ok = false;
  total += x?.count ?? 0;
  console.log(`${same ? 'OK  ' : 'DIFF'}  ${n.padEnd(22)} docs ${String(x?.count ?? '-').padStart(5)} / ${String(y?.count ?? '-').padStart(5)}   indexes ${x?.indexes === y?.indexes ? 'same' : `${x?.indexes ?? '-'} / ${y?.indexes ?? '-'}`}`);
}
console.log(ok ? `MATCH: ${Object.keys(a.cols).length} collections, ${total} documents` : 'MISMATCH');
process.exit(ok ? 0 : 1);
