// PGlite (real Postgres compiled to WASM) running in a worker thread.
// The main thread blocks on Atomics.wait so Apps Script-style synchronous
// code (UrlFetchApp.fetch → Neon /sql) can query it.
import { workerData } from 'node:worker_threads';
import { PGlite } from '@electric-sql/pglite';

const { dataDir, sab, port } = workerData;
const flag = new Int32Array(sab);
let db;

// Return Postgres text output unparsed, exactly like Neon's Neon-Raw-Text-Output: true.
const RAW = {};
for (const t of [16, 20, 21, 23, 25, 26, 700, 701, 1700, 114, 3802, 1082, 1114, 1184, 1009, 1015, 1007, 1016, 1043, 1231]) RAW[t] = (x) => x;
// Neon receives every parameter as Postgres text; pass ours through unchanged too.
const RAW_IN = {};
for (const t of Object.keys(RAW)) RAW_IN[t] = (x) => (typeof x === 'string' ? x : String(x));
const OPTS = { rowMode: 'array', parsers: RAW, serializers: RAW_IN };

function shape(r) {
  return {
    fields: r.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
    rows: r.rows,
    rowCount: r.affectedRows ?? r.rows.length,
    command: null
  };
}

port.on('message', async (msg) => {
  let reply;
  try {
    if (msg.op === 'init') {
      db = dataDir ? new PGlite(dataDir) : new PGlite();
      await db.waitReady;
      await db.exec("SET TIME ZONE 'UTC'");
      reply = { result: true };
    } else if (msg.op === 'query') {
      reply = { result: shape(await db.query(msg.sql, msg.params, OPTS)) };
    } else if (msg.op === 'batch') {
      const results = await db.transaction(async (tx) => {
        const out = [];
        for (const q of msg.queries) out.push(shape(await tx.query(q.query, q.params, OPTS)));
        return out;
      });
      reply = { result: { results } };
    } else if (msg.op === 'close') {
      await db.close();
      reply = { result: true };
    }
  } catch (e) {
    reply = { error: { message: e.message, code: e.code } };
  }
  port.postMessage(reply);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
