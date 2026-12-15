'use strict';
/**
 * Runs the FIXTURE demo journey end to end through the real application code
 * (src/), against a local PGlite database that stands in for Neon, a fake
 * broker and fake feeds. Writes:
 *   local/.data/demo/            persistent demo database (used by `npm run preview`)
 *   fixtures/demo-snapshot.json  static snapshot embedded in the deployed ?view=demo page
 * Usage: node local/demo.js [--quiet]
 */
const fs = require('node:fs');
const path = require('node:path');
const { PgSync } = require('./pg-bridge');
const { createRuntime, createProject, createClock, ROOT } = require('./runtime');
const { FakeWorld } = require('./fake-world');
const scenario = require('../fixtures/demo-scenario');

const quiet = process.argv.includes('--quiet');
const log = (...a) => { if (!quiet) console.log(...a); };

function buildDemo(dataDir) {
  if (dataDir && fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  if (dataDir) fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  const pg = new PgSync(dataDir);
  const clock = createClock(scenario.et('2026-12-14', '07:00'));
  const world = new FakeWorld(scenario, clock);
  const project = createProject();
  const rt = () => createRuntime({ pg, world, project, clock });

  let r = rt();
  r.setupDatabase();
  clock.set(scenario.activation);
  r = rt();
  r.State.set('activation', { activated: true, activated_at: scenario.activation, by: 'demo operator (FIXTURE)', start_equity: scenario.startCash, note: 'DEMO activation on a simulated clock' }, 'demo');
  r.Db.query("INSERT INTO family_allocations (family_id, label, share_pct, effective_at, source) VALUES ($1, $2, $3, $4, 'operator')",
    [scenario.family.id, scenario.family.label, scenario.family.share_pct, scenario.activation]);

  for (const [date, times] of scenario.cycles) {
    for (const hm of times) {
      clock.set(scenario.et(date, hm));
      world.tick();
      const res = rt().runCycle();
      const failed = (res.steps || []).filter((s) => !s.ok).map((s) => s.step + ': ' + s.error);
      log(date + ' ' + hm + ' ET  ' + res.status + (failed.length ? '  [' + failed.join(' | ') + ']' : ''));
    }
  }
  clock.set(scenario.endTime);
  world.tick();
  return { pg, clock, world, project, rt };
}

function snapshot(ctx) {
  const r = ctx.rt();
  const roles = {};
  for (const role of ['investment_head', 'owner', 'family']) roles[role] = r.api_session(null, role);
  const views = { head: r.api_view('head', null, 'investment_head'), owner: r.api_view('owner', null, 'owner'), family: r.api_view('family', null, 'family') };
  const trades = {};
  r.Db.query('SELECT id FROM positions').forEach((p) => { trades[p.id] = r.api_trade(p.id, null, 'investment_head'); });
  const decisions = {};
  r.Db.query('SELECT id FROM decisions').forEach((d) => { decisions[d.id] = r.api_decision(d.id, null, 'investment_head'); });
  return JSON.parse(JSON.stringify({ label: 'DEMO · FIXTURE DATA', source: 'fixtures/demo-scenario.js run through src/ with a simulated clock', simulated_now: ctx.clock.iso(), roles, views, trades, decisions }));
}

if (require.main === module) {
  const dataDir = path.join(ROOT, 'local', '.data', 'demo');
  const t0 = Date.now();
  const ctx = buildDemo(dataDir);
  const snap = snapshot(ctx);
  fs.writeFileSync(path.join(ROOT, 'fixtures', 'demo-snapshot.json'), JSON.stringify(snap, null, 1));
  const k = snap.views.head.kpis;
  console.log('\nDEMO (fixture) complete in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log('  equity ' + k.equity + ' | realized ' + k.realized_pnl_total + ' | unrealized ' + k.unrealized_pnl + ' | completed ' + snap.views.head.progress.completed + '/20');
  console.log('  broker orders submitted: ' + ctx.world.submitCount + ' | gemini calls: ' + (ctx.world.geminiCalls || 0) + ' | attention items: ' + snap.views.head.attention.length);
  console.log('  wrote fixtures/demo-snapshot.json; database at local/.data/demo');
  ctx.pg.close();
}

module.exports = { buildDemo, snapshot };
