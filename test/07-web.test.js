'use strict';
/** The Vercel dashboard's read-only data layer, run against the full FIXTURE journey. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { runDemo, demo } = require('./helpers');
const { localSql } = require('../web/local-sql');
const core = require('../web/core');

test('dashboard figures come from confirmed fills and reconciled snapshots, and every trade opens', async () => {
  const e = runDemo();
  try {
    const sql = localSql(e.pg);
    const d = await core.dashboard(sql, { now: e.clock.iso() });
    assert.equal(d.mode, 'demo');
    assert.equal(d.totals.completed, 2);
    assert.equal(d.totals.target, 20);
    // Totals reconcile to the fills table.
    const f = e.q('SELECT side, SUM(qty * price)::float8 AS v, count(*)::int AS n FROM fills GROUP BY side');
    const by = Object.fromEntries(f.map((r) => [r.side, r]));
    assert.equal(d.totals.bought, Math.round(by.buy.v * 100) / 100);
    assert.equal(d.totals.sold, Math.round(by.sell.v * 100) / 100);
    assert.equal(d.totals.buys, by.buy.n);
    // Realized profit equals the sum over closed positions; holdings match the broker positions.
    const real = e.q("SELECT COALESCE(SUM(realized_pnl), 0)::float8 AS r FROM positions WHERE status = 'closed'")[0].r;
    assert.equal(d.totals.realized, Math.round(real * 100) / 100);
    assert.deepEqual(d.positions.map((p) => p.symbol), e.q('SELECT symbol FROM broker_positions ORDER BY market_value DESC').map((r) => r.symbol));
    assert.ok(d.curve.length > 10 && d.curve.every((p) => p.t && p.v > 0));
    assert.ok(d.decisions.every((x) => x.reason && x.reason.length > 10));
    assert.equal(d.start.equity, demo.startCash);
    for (const c of d.closed) {
      const t = await core.trade(sql, c.position_id);
      assert.equal(t.symbol, c.symbol);
      assert.ok(t.thesis.what_changed && t.events.length && t.fills.length >= 2);
      assert.ok(t.outcome && ['success', 'fail', 'unscored'].includes(t.outcome.prediction));
    }
    assert.equal(await core.trade(sql, 999999), null);
    // Nothing secret or personal leaks into the public payload.
    const blob = JSON.stringify(d);
    assert.doesNotMatch(blob, /postgres(ql)?:\/\/|APCA|AIza|@fixture\.invalid|squad_1@/);
  } finally { e.close(); }
});

test('a scheduler that stops running is surfaced as a plain issue', async () => {
  const e = runDemo();
  try {
    e.q("UPDATE deployment_meta SET environment = 'paper'");
    const later = new Date(new Date(e.clock.iso()).getTime() + 45 * 60000).toISOString();
    const d = await core.dashboard(localSql(e.pg), { now: later });
    assert.equal(d.mode, 'paper');
    const item = d.attention.find((x) => /scheduler has stopped/i.test(x.title));
    assert.ok(item, JSON.stringify(d.attention));
    assert.equal(item.level, 'red');
    assert.match(item.detail, /No run for 45 minutes/);
    assert.equal(d.attention[0].level, 'red', 'urgent items come first');
    assert.equal(d.status.entries_on, true);
  } finally { e.close(); }
});

test('news page lists all nine sources with counts and every story links to its original', async () => {
  const e = runDemo();
  try {
    const d = await core.dashboard(localSql(e.pg), { now: e.clock.iso() });
    assert.deepEqual(d.news.sources.map((s) => s.key), ['alpaca_news', 'sec_edgar', 'federal_reserve', 'bls', 'business_wire', 'pr_newswire', 'eia', 'bea', 'census']);
    const total = e.q('SELECT count(*)::int AS n FROM events')[0].n;
    assert.equal(d.news.sources.reduce((s, x) => s + x.total, 0), total);
    assert.equal(d.news.items.length, e.q('SELECT count(*)::int AS n FROM event_clusters')[0].n);
    assert.ok(d.news.items.every((x) => /^https?:\/\//.test(x.url) && x.title && x.status));
    // A blocked source explains itself in plain words, without the raw error.
    const bad = d.news.sources.filter((s) => s.status === 'unavailable');
    assert.ok(bad.every((s) => s.problem && !/Error|stack|https?:/.test(s.problem)));
  } finally { e.close(); }
});

test('markets: each index is tracked through its fund, session bars only, change vs previous close', () => {
  const { shape, INDICES } = require('../api/markets');
  assert.deepEqual(INDICES.map((i) => i.etf), ['SPY', 'DIA', 'ONEQ']);
  const snaps = { SPY: { dailyBar: { t: '2026-12-14T05:00:00Z', c: 101 }, prevDailyBar: { c: 100 }, latestTrade: { t: '2026-12-15T13:00:00Z', p: 101.4 } } };
  const bars = { SPY: [
    { t: '2026-12-11T15:00:00Z', c: 98 },  // earlier session: dropped
    { t: '2026-12-14T13:00:00Z', c: 99 },  // pre-market: dropped
    { t: '2026-12-14T14:30:00Z', c: 100.5 }, { t: '2026-12-14T20:55:00Z', c: 101 },
    { t: '2026-12-14T22:00:00Z', c: 101.2 } // after hours: dropped
  ] };
  const closed = shape('1d', snaps, bars, false)[0];
  assert.equal(closed.session, '2026-12-14');
  assert.deepEqual(closed.points.map((p) => p.v), [100.5, 101]);
  assert.equal(closed.price, 101);          // closed market: the session close, not an extended-hours trade
  assert.equal(Math.round(closed.change_pct * 1e4), 100);
  assert.equal(closed.base, 100);
  assert.equal(shape('1d', snaps, bars, true)[0].price, 101.4); // open market: latest trade
  const missing = shape('1d', {}, {}, false)[2];
  assert.equal(missing.price, null);
  assert.equal(missing.change_pct, null);
});
