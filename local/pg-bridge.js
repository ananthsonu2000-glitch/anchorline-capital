'use strict';
// Synchronous facade over the PGlite worker (see pg-worker.mjs).
const path = require('node:path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

class PgSync {
  constructor(dataDir) {
    this.sab = new SharedArrayBuffer(4);
    this.flag = new Int32Array(this.sab);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(path.join(__dirname, 'pg-worker.mjs'), {
      workerData: { dataDir: dataDir || null, sab: this.sab, port: port2 },
      transferList: [port2]
    });
    this.worker.unref();
    this.call({ op: 'init' });
  }

  call(msg) {
    Atomics.store(this.flag, 0, 0);
    this.port.postMessage(msg);
    const r = Atomics.wait(this.flag, 0, 0, 120000);
    if (r === 'timed-out') throw new Error('PGlite worker timed out');
    const m = receiveMessageOnPort(this.port);
    if (!m) throw new Error('PGlite worker returned no message');
    if (m.message.error) {
      const e = new Error(m.message.error.message);
      e.code = m.message.error.code;
      throw e;
    }
    return m.message.result;
  }

  query(sql, params) { return this.call({ op: 'query', sql, params: params || [] }); }
  batch(queries) { return this.call({ op: 'batch', queries }); }
  close() { try { this.call({ op: 'close' }); } catch (e) { /* ignore */ } this.worker.terminate(); }
}

module.exports = { PgSync };
