'use strict';
/** Bakes the fixture demo into web/demo-data.json, served by Vercel only when DATABASE_URL is not set. Run `npm run demo` first. */
const fs = require('node:fs');
const path = require('node:path');
const { localSql } = require('../web/local-sql');
const core = require('../web/core');
const scenario = require('../fixtures/demo-scenario');

(async () => {
  const sql = localSql(path.join(__dirname, '..', 'local', '.data', 'demo'));
  const dashboard = await core.dashboard(sql, { now: scenario.endTime });
  dashboard.mode = 'demo';
  const trades = {};
  for (const r of await sql('SELECT id FROM positions WHERE first_fill_at IS NOT NULL')) trades[r.id] = await core.trade(sql, Number(r.id));
  fs.writeFileSync(path.join(__dirname, '..', 'web', 'demo-data.json'), JSON.stringify({ dashboard, trades }));
  console.log('wrote web/demo-data.json (' + Object.keys(trades).length + ' trades)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
