'use strict';
/**
 * Local preview of the Vercel site: serves public/ and runs the same web/core.js
 * queries against the fixture demo database (DEMO · FIXTURE DATA).
 *   npm run demo        (once, creates the demo database)
 *   npm run preview:web → http://127.0.0.1:8788/
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { localSql } = require('../web/local-sql');
const core = require('../web/core');
const scenario = require('../fixtures/demo-scenario');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 8788);
const dataDir = path.join(ROOT, 'local', '.data', 'demo');
if (!fs.existsSync(dataDir)) { console.error('No demo database. Run: npm run demo'); process.exit(1); }
const sql = localSql(dataDir);
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

/** Labelled fixture for the Markets page in the local preview: a made-up walk, never real prices. */
function demoMarkets(range) {
  const { shape } = require('../api/markets');
  const start = { SPY: 600, DIA: 450, ONEQ: 80 };
  const bars = {}, snaps = {};
  Object.keys(start).forEach((sym, k) => {
    let v = start[sym], seed = 7 + k * 13;
    const rnd = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280 - 0.5; };
    const out = [];
    const n = range === '1m' ? 22 : 78;
    for (let i = 0; i < n; i++) {
      const t = range === '1m' ? new Date(Date.UTC(2026, 10, 13) + i * 86400e3 * 1.4) : new Date(Date.UTC(2026, 11, 14, 14, 30) + i * 300e3);
      v = v * (1 + rnd() * (range === '1m' ? 0.02 : 0.003));
      out.push({ t: t.toISOString(), c: Math.round(v * 100) / 100 });
    }
    bars[sym] = out;
    snaps[sym] = { dailyBar: { t: out[out.length - 1].t, c: out[out.length - 1].c }, prevDailyBar: { c: start[sym] }, latestTrade: { t: out[out.length - 1].t, p: out[out.length - 1].c } };
  });
  return { available: true, demo: true, at: new Date().toISOString(), range, feed: 'fixture', market_open: false, indices: shape(range, snaps, bars, false) };
}

function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); }

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/dashboard') { const d = await core.dashboard(sql, { now: scenario.endTime }); d.mode = 'demo'; return json(res, 200, d); }
    if (u.pathname === '/api/trade') { const t = await core.trade(sql, Number(u.searchParams.get('id'))); return t ? json(res, 200, t) : json(res, 404, { error: 'not_found' }); }
    if (u.pathname === '/api/live') return json(res, 200, { available: false, reason: 'demo' });
    if (u.pathname === '/api/markets') return json(res, 200, demoMarkets(u.searchParams.get('range') === '1m' ? '1m' : '1d'));
    const file = path.join(ROOT, 'public', u.pathname === '/' ? 'index.html' : path.normalize(u.pathname).replace(/^([\\/])+/, ''));
    if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { json(res, 500, { error: 'server_error', message: e.message }); }
}).listen(PORT, '127.0.0.1', () => console.log('Anchorline web preview (DEMO · FIXTURE DATA) at http://127.0.0.1:' + PORT + '/'));
