'use strict';
/**
 * Local dashboard preview: the SAME src/Dashboard.html and the SAME server API
 * (api_* functions from src/50_Api.js) against the fixture demo database.
 *
 *   http://127.0.0.1:8787/             live local API over the demo DB (role switcher, pause control works)
 *   http://127.0.0.1:8787/?view=demo   the static snapshot exactly as the deployed ?view=demo page shows it
 *
 * Run `npm run demo` first (creates local/.data/demo and fixtures/demo-snapshot.json).
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { PgSync } = require('./pg-bridge');
const { createRuntime, createProject, createClock, ROOT } = require('./runtime');
const { FakeWorld } = require('./fake-world');
const scenario = require('../fixtures/demo-scenario');

const PORT = Number(process.env.PORT || 8787);
const dataDir = path.join(ROOT, 'local', '.data', 'demo');
if (!fs.existsSync(dataDir)) { console.error('No demo database. Run: npm run demo'); process.exit(1); }

const pg = new PgSync(dataDir);
const clock = createClock(scenario.endTime);
const world = new FakeWorld(scenario, clock);
const project = createProject();
const ALLOWED = new Set(['api_session', 'api_view', 'api_trade', 'api_decision', 'api_setEntryPause']);
// Read on every request so UI edits show up on reload.
function page(boot) { const html = fs.readFileSync(path.join(ROOT, 'src', 'Dashboard.html'), 'utf8'); return html.replace('<?!= bootstrap ?>', JSON.stringify(boot).replace(/</g, '\\u003c')); }

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && u.pathname === '/') {
    let boot = { mode: 'local_rpc' };
    if (u.searchParams.get('view') === 'demo') {
      const snapFile = path.join(ROOT, 'fixtures', 'demo-snapshot.json');
      boot = { mode: 'static_demo', snapshot: JSON.parse(fs.readFileSync(snapFile, 'utf8')) };
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(page(boot));
  }
  if (req.method === 'POST' && u.pathname === '/rpc') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let out;
      try {
        const { fn, args } = JSON.parse(body);
        if (!ALLOWED.has(fn)) throw new Error('Function not exposed');
        const rt = createRuntime({ pg, world, project, clock });
        out = rt[fn].apply(null, Array.isArray(args) ? args : []);
      } catch (e) { out = { error: 'server_error', message: e.message }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out === undefined ? null : out));
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});
server.listen(PORT, '127.0.0.1', () => console.log('Anchorline preview (DEMO · FIXTURE DATA) at http://127.0.0.1:' + PORT + '/  — static deployed-demo view at /?view=demo'));
