'use strict';
// FIXTURE journey: news → evaluation → risk → partial then full fill → exit → learning,
// plus the skip example, syndication grouping, email handling and replay idempotence.
const test = require('node:test');
const assert = require('node:assert/strict');
const { runDemo, failedSteps } = require('./helpers');
const { snapshot } = require('../local/demo');

let env;
const pendingSeen = [];

test.before(() => {
  env = runDemo((e, date, hm, when) => {
    if (when !== 'after') return;
    const live = e.q("SELECT symbol, qty, filled_qty FROM order_intents WHERE purpose = 'entry' AND status = 'accepted' AND filled_qty = 0");
    if (live.length) pendingSeen.push({ at: date + ' ' + hm, live, expo: e.rt().Portfolio.exposure() });
  });
});
test.after(() => env && env.close());

test('every scheduled cycle completes; only the BLS feed is degraded', () => {
  for (const r of env.results) assert.ok(['ok', 'completed_with_errors'].includes(r.status), JSON.stringify(r).slice(0, 300));
  assert.deepEqual(env.results.flatMap(failedSteps), []);
  const health = Object.fromEntries(env.q('SELECT service, status FROM service_health').map((h) => [h.service, h.status]));
  assert.equal(health.bls, 'unavailable');
  assert.equal(health.sec_edgar, 'ok');
  assert.equal(health.federal_reserve, 'ok');
  assert.equal(health.alpaca, 'ok');
});

test('duplicate headlines: an 8-K and two syndicated copies form ONE event cluster and ONE idea', () => {
  const c = env.q("SELECT cluster_key, copies FROM event_clusters WHERE 'COST' = ANY(symbols)");
  assert.equal(c.length, 1);
  assert.equal(c[0].copies, 3);
  assert.equal(env.one("SELECT count(*)::int AS n FROM ideas WHERE symbol = 'COST'").n, 1);
  assert.equal(env.one("SELECT count(*)::int AS n FROM positions WHERE symbol = 'COST'").n, 1);
});

test('partial fill then completion: two entry fills, one position, counted once as a completed trade', () => {
  const pos = env.one("SELECT * FROM positions WHERE symbol = 'COST'");
  const fills = env.q("SELECT qty FROM fills WHERE position_id = $1 AND side = 'buy' ORDER BY filled_at", [pos.id]);
  assert.equal(fills.length, 2);
  assert.equal(fills.reduce((s, f) => s + Number(f.qty), 0), Number(pos.qty_filled));
  assert.equal(pos.status, 'closed');
  assert.equal(pos.exit_reason, 'target');
  assert.equal(Number(pos.qty_exited), Number(pos.qty_filled));
  const view = env.rt().api_view('head', null, 'investment_head');
  assert.equal(view.progress.completed, 2); // COST + NEE; LLY still open
});

test('risk sizing counted the pending (unfilled) buy order as exposure', () => {
  assert.ok(pendingSeen.length > 0, 'expected to observe an accepted-but-unfilled entry');
  const p = pendingSeen[0];
  const sym = p.live[0].symbol;
  assert.ok(p.expo.bySymbol[sym].pending_buy > 0);
  assert.ok(p.expo.pendingBuyTotal > 0);
});

test('stop exit and the gap: NEE closed at a loss; fills, not the stop level, define realized P&L', () => {
  const nee = env.one("SELECT * FROM positions WHERE symbol = 'NEE'");
  assert.equal(nee.status, 'closed');
  assert.equal(nee.exit_reason, 'stop');
  const expected = (Number(nee.avg_exit_price) - Number(nee.avg_entry_price)) * Number(nee.qty_filled);
  assert.ok(Math.abs(Number(nee.realized_pnl) - expected) < 0.05);
  assert.ok(Number(nee.realized_pnl) < 0);
});

test('the skip example: DUK waited because the move had already happened, and its idea expired unbought', () => {
  const d = env.q("SELECT outcome, reason FROM decisions WHERE symbol = 'DUK'");
  assert.ok(d.length >= 1);
  assert.ok(d.every((x) => x.outcome !== 'buy'));
  assert.ok(d.some((x) => /already|moved|chase/i.test(x.reason)), d.map((x) => x.reason).join(' | '));
  assert.equal(env.one("SELECT count(*)::int AS n FROM positions WHERE symbol = 'DUK'").n, 0);
});

test('model output alone cannot authorize: JPM (predicted decline) rejected by code as long-only', () => {
  const i = env.one("SELECT status, status_reason FROM ideas WHERE symbol = 'JPM'");
  assert.equal(i.status, 'rejected');
  assert.match(i.status_reason, /long-only/);
  assert.equal(env.one("SELECT count(*)::int AS n FROM order_intents WHERE symbol = 'JPM'").n, 0);
});

test('prompt injection inside an article creates no idea and no order', () => {
  assert.equal(env.one("SELECT count(*)::int AS n FROM ideas WHERE symbol = 'XOM'").n, 0);
  assert.equal(env.one("SELECT count(*)::int AS n FROM order_intents WHERE symbol = 'XOM'").n, 0);
  assert.ok(!env.world.orders.some((o) => o.symbol === 'XOM'));
});

test('stale quote: LLY waited while its quote was stale and bought only after a fresh quote', () => {
  const d = env.q("SELECT outcome, reason, decided_at FROM decisions WHERE symbol = 'LLY' ORDER BY decided_at");
  const stale = d.find((x) => /stale/.test(x.reason));
  const buy = d.find((x) => x.outcome === 'buy');
  assert.ok(stale, 'expected a stale-quote wait');
  assert.ok(buy && new Date(buy.decided_at) > new Date(stale.decided_at));
});

test('every buy and every evaluated skip/wait carries a plain-English reason', () => {
  assert.equal(env.one("SELECT count(*)::int AS n FROM decisions WHERE length(trim(reason)) < 15").n, 0);
});

test('learning: one update per closed position; success raised and failure lowered the signal scores', () => {
  const l = env.q('SELECT l.*, p.symbol FROM learning_updates l JOIN positions p ON p.id = l.position_id ORDER BY p.symbol');
  assert.deepEqual(l.map((x) => x.symbol), ['COST', 'NEE']);
  const cost = l.find((x) => x.symbol === 'COST'), nee = l.find((x) => x.symbol === 'NEE');
  assert.equal(cost.prediction_result, 'success');
  assert.equal(Number(cost.signal_old_score), 0.5);
  assert.equal(Number(cost.signal_new_score), 0.6); // (1+2)/(1+4)
  assert.equal(nee.prediction_result, 'fail');
  assert.equal(Number(nee.signal_new_score), 0.4); // (0+2)/(1+4)
});

test('email: authorized change applied as policy v2; outsider ignored; ambiguous request flagged; nothing sent to the assessment address', () => {
  const m = Object.fromEntries(env.q('SELECT message_id, status FROM inbox_messages').map((x) => [x.message_id, x.status]));
  assert.equal(m['<fixture-001@pg27.mesaschool.co>'], 'applied');
  assert.equal(m['<fixture-002@example.invalid>'], 'ignored_sender');
  assert.equal(m['<fixture-003@pg27.mesaschool.co>'], 'needs_review');
  const v = env.one('SELECT version, settings, changes, source_ref FROM policy_versions ORDER BY version DESC LIMIT 1');
  assert.equal(v.version, 2);
  assert.equal(Number(v.settings.max_spread_bps), 20);
  assert.equal(v.changes[0].previous, 25);
  assert.equal(v.source_ref, '<fixture-001@pg27.mesaschool.co>');
  assert.equal(env.world.gmail.sent.length, 0);
  const reps = env.q('SELECT status FROM reports');
  assert.ok(reps.length >= 3 && reps.every((r) => r.status === 'stored_test_mode'));
});

test('second run of the same fixture: no duplicate order, report, event, idea or score update', () => {
  const counts = () => ({
    posts: env.orderPosts.length,
    intents: env.one('SELECT count(*)::int AS n FROM order_intents').n,
    reports: env.one('SELECT count(*)::int AS n FROM reports').n,
    learning: env.one('SELECT count(*)::int AS n FROM learning_updates').n,
    events: env.one('SELECT count(*)::int AS n FROM events').n,
    ideas: env.one('SELECT count(*)::int AS n FROM ideas').n,
    scores: JSON.stringify(env.q('SELECT signal_key, successes, scored, score FROM signal_scores ORDER BY signal_key')),
    inbox: env.one('SELECT count(*)::int AS n FROM inbox_messages').n,
    policy: env.one('SELECT max(version)::int AS v FROM policy_versions').v
  });
  const before = counts();
  // Replay the final day's cycles at the same timestamps, then force the idempotent operations directly.
  env.runCycles([['2026-12-16', ['08:45', '09:35', '09:45', '10:00', '10:30']]]);
  const r = env.rt();
  r.Db.query("SELECT id FROM positions WHERE status = 'closed'").forEach((p) => assert.equal(r.Learning.apply(p.id).applied, false));
  assert.equal(r.Reports.maybeSendMorning(false).sent, false);
  // The same emails arriving again (e.g. label lost) are recognised by Message-ID.
  env.world.gmail.inbox.forEach((m) => { m.labels = []; });
  r.Inbox.process();
  assert.deepEqual(counts(), before);
});

test('dashboard snapshot and logs contain no fixture secret values', () => {
  const snap = JSON.stringify(snapshot({ rt: env.rt, clock: env.clock }));
  for (const s of ['FIXTURE-ALPACA-SECRET', 'FIXTURE-ALPACA-KEY-ID', 'FIXTURE-GEMINI-KEY', 'fixture-not-a-secret', 'postgresql://']) {
    assert.ok(!snap.includes(s), 'snapshot leaks ' + s);
    assert.ok(!env.project.log.join('\n').includes(s), 'log leaks ' + s);
  }
  const persisted = JSON.stringify(env.q('SELECT * FROM system_state')) + JSON.stringify(env.q('SELECT * FROM service_health')) + JSON.stringify(env.q('SELECT * FROM audit_log'));
  for (const s of ['FIXTURE-ALPACA-SECRET', 'FIXTURE-GEMINI-KEY', 'fixture-not-a-secret']) assert.ok(!persisted.includes(s), 'database leaks ' + s);
});

test('rescore: a verdict whose benchmark cannot be measured near the fills moves to unscored once; the score returns to its prior; a second run changes nothing', () => {
  const nee = env.q("SELECT l.position_id, l.signal_key FROM learning_updates l JOIN positions p ON p.id = l.position_id WHERE p.symbol = 'NEE'")[0];
  const rt = env.rt();
  const orig = rt.Alpaca.bars;
  rt.Alpaca.bars = () => ({ bars: [] });
  try {
    const r1 = rt.Learning.rescore(Number(nee.position_id));
    assert.equal(r1.changed, true);
    assert.equal(r1.from, 'fail');
    assert.equal(r1.to, 'unscored');
    const s = env.q('SELECT scored, unscored, score FROM signal_scores WHERE signal_key = $1', [nee.signal_key])[0];
    assert.equal(Number(s.scored), 0);
    assert.equal(Number(s.unscored), 1);
    assert.equal(Number(s.score), 0.5);
    assert.equal(rt.Learning.rescore(Number(nee.position_id)).changed, false);
    assert.equal(env.q('SELECT prediction_result FROM learning_updates WHERE position_id = $1', [nee.position_id])[0].prediction_result, 'unscored');
    assert.equal(env.q("SELECT count(*)::int AS n FROM audit_log WHERE action = 'learning_rescored'")[0].n, 1);
  } finally { rt.Alpaca.bars = orig; }
});
