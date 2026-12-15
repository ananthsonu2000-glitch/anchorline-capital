'use strict';
// Failure recovery: lost broker responses, restarts, overlapping runs, Gemini and Alpaca outages.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, quietScenario, runDemo, failedSteps, et, demo } = require('./helpers');

const PRE_OPEN = ['07:30', '07:45', '08:00', '08:45', '09:35'];

/** COST 8-K only (FIXTURE), enough to produce one entry at 09:45 ET on 14 Dec. */
function costEnv(over) {
  const env = makeEnv({
    scenario: quietScenario(Object.assign({
      prices: { COST: demo.prices.COST, XLP: demo.prices.XLP },
      filings: [demo.filings[0]], gemini: [demo.gemini[0]]
    }, over))
  });
  env.activate(et('2026-12-14', '07:25'));
  env.runCycles([['2026-12-14', PRE_OPEN]]);
  return env;
}

test('Alpaca accepts the order, the response is lost, the scheduler restarts: original order found, fill reconciled, zero duplicates', () => {
  const env = costEnv({ fillImmediatelyOnTimeout: true });
  try {
    env.world.faults.timeoutAfterAcceptOnce = true;
    // Alpaca's lookup does not see the order for two minutes (index lag), so the run that lost the response cannot resolve it.
    env.world.faults.lookupNotFoundUntil = et('2026-12-14', '09:47');
    env.cycle('2026-12-14', '09:45');

    let intent = env.one("SELECT * FROM order_intents WHERE purpose = 'entry'");
    assert.equal(intent.status, 'unknown');
    assert.equal(intent.client_order_id, 'AL-' + intent.position_id + '-entry-1');
    assert.equal(env.world.orders.length, 1, 'Alpaca holds exactly one order');
    assert.equal(env.world.orders[0].status, 'filled', 'and it filled while we were blind');
    assert.equal(env.rt().State.get('broker_state').status, 'uncertain');
    const gate = env.rt().Gate.entries();
    assert.ok(gate.blocks.some((b) => /Broker state is not verified/.test(b)), 'new entries paused while broker state is uncertain');

    // Restart: a brand-new runtime (fresh process state) runs the next cycle.
    env.cycle('2026-12-14', '09:50');
    intent = env.one('SELECT * FROM order_intents WHERE id = $1', [intent.id]);
    const pos = env.one('SELECT * FROM positions WHERE id = $1', [intent.position_id]);
    assert.equal(intent.status, 'filled');
    assert.equal(intent.broker_order_id, env.world.orders[0].id);
    assert.equal(Number(pos.qty_filled), Number(intent.qty));
    assert.equal(pos.status, 'open');
    assert.equal(env.rt().State.get('broker_state').status, 'verified');

    // A few more cycles: still exactly one POST for that client_order_id.
    env.runCycles([['2026-12-14', ['09:55', '10:05', '10:10']]]);
    assert.deepEqual(env.orderPosts, [intent.client_order_id]);
    assert.equal(env.world.orders.filter((o) => o.side === 'buy').length, 1);
  } finally { env.close(); }
});

test('process killed after claiming the order (intent left "submitting"): the restart looks it up and never resends', () => {
  const env = costEnv();
  try {
    env.cycle('2026-12-14', '09:45');
    const it = env.one("SELECT * FROM order_intents WHERE purpose = 'entry'");
    assert.equal(env.orderPosts.length, 1);
    // Reproduce the database state a crash right after the POST would leave behind.
    env.q("UPDATE order_intents SET status = 'submitting', broker_order_id = NULL, broker_status = NULL, filled_qty = 0 WHERE id = $1", [it.id]);
    env.runCycles([['2026-12-14', ['09:50', '09:55']]]);
    const after = env.one('SELECT * FROM order_intents WHERE id = $1', [it.id]);
    assert.ok(['accepted', 'partially_filled', 'filled'].includes(after.status), after.status);
    assert.ok(after.broker_order_id);
    assert.equal(env.orderPosts.length, 1);
  } finally { env.close(); }
});

test('request never reached Alpaca: stays unknown through the grace period, then not_found; never resubmitted', () => {
  const env = costEnv();
  try {
    const orig = env.world.alpaca;
    let dropped = 0;
    env.world.alpaca = (u, o) => {
      if (u.pathname === '/v2/orders' && (o.method || '').toLowerCase() === 'post' && dropped === 0) { dropped++; throw new Error('Timeout: connection reset (FIXTURE)'); }
      return orig(u, o);
    };
    env.cycle('2026-12-14', '09:45');
    const it = env.one("SELECT * FROM order_intents WHERE purpose = 'entry'");
    assert.equal(it.status, 'unknown');
    env.cycle('2026-12-14', '09:50');
    assert.equal(env.one('SELECT status FROM order_intents WHERE id = $1', [it.id]).status, 'unknown');
    assert.ok(env.rt().Gate.entries().blocks.some((b) => /not verified/.test(b)));
    env.runCycles([['2026-12-14', ['09:56', '10:05']]]);
    const fin = env.one('SELECT * FROM order_intents WHERE id = $1', [it.id]);
    assert.equal(fin.status, 'not_found');
    assert.equal(env.world.orders.length, 0);
    assert.equal(env.orderPosts.length, 0, 'the dropped request never reached the broker, and nothing was resent');
    assert.equal(dropped, 1);
    assert.equal(env.one('SELECT status FROM positions WHERE id = $1', [it.position_id]).status, 'entry_failed', 'position is not left stuck as pending');
    assert.equal(env.one('SELECT count(*)::int AS n FROM order_intents WHERE client_order_id = $1', [it.client_order_id]).n, 1);
  } finally { env.close(); }
});

test('overlapping cycles: script lock, database lease and uniqueness constraints each prevent duplicates', () => {
  const env = costEnv();
  try {
    env.cycle('2026-12-14', '09:45');
    const runsBefore = env.one('SELECT count(*)::int AS n FROM scheduler_runs').n;

    env.project.lock.held = true; // another execution holds the Apps Script lock
    assert.equal(env.rt().runCycle().status, 'skipped_overlap');
    env.project.lock.held = false;

    assert.ok(env.rt().Lease.acquire('other-execution', 6)); // another execution holds the DB lease
    const r = env.rt().runCycle();
    assert.equal(r.status, 'skipped_overlap');
    assert.match(r.reason, /lease/);
    env.rt().Lease.release('other-execution');
    assert.equal(env.one('SELECT count(*)::int AS n FROM scheduler_runs').n, runsBefore);

    const it = env.one("SELECT * FROM order_intents WHERE purpose = 'entry'");
    const pos = env.one('SELECT * FROM positions WHERE id = $1', [it.position_id]);
    const dupIntent = () => env.q("INSERT INTO order_intents (client_order_id, position_id, purpose, side, symbol, qty, order_type, time_in_force, reason, status, created_at) VALUES ('AL-x', $1, 'entry', 'buy', 'COST', 1, 'limit', 'day', 'dup', 'intended', now())", [pos.id]);
    assert.throws(dupIntent, (e) => e.message.includes('order_intents_one_live') || /duplicate key/.test(e.message));
    const dupClientId = () => env.q("INSERT INTO order_intents (client_order_id, position_id, purpose, side, symbol, qty, order_type, time_in_force, reason, status, created_at) VALUES ($1, $2, 'exit', 'sell', 'COST', 1, 'market', 'day', 'dup', 'canceled', now())", [it.client_order_id, pos.id]);
    assert.throws(dupClientId, /duplicate key/);
    const dupPos = () => env.q("INSERT INTO positions (idea_id, decision_id, symbol, status, created_at, entry_session, exit_deadline, exit_plan, prediction, theme_key) VALUES ($1, $2, 'COST', 'pending_entry', now(), '2026-12-14', now(), '{}', '{}', 't')", [pos.idea_id, pos.decision_id]);
    assert.throws(dupPos, /duplicate key/);

    // The same cycle time fired twice in a row (a late trigger): no new order.
    const posts = env.orderPosts.length;
    env.cycle('2026-12-14', '09:50'); env.cycle('2026-12-14', '09:50');
    assert.equal(env.orderPosts.length, posts);
  } finally { env.close(); }
});

test('Alpaca unreachable: broker status unknown, exits wait for known state, no orders, entries blocked', () => {
  const env = costEnv();
  try {
    env.runCycles([['2026-12-14', ['09:45', '09:50', '09:55']]]);
    const posts = env.orderPosts.length;
    env.world.faults.alpacaDown = true;
    const r = env.cycle('2026-12-14', '10:05');
    const exits = r.steps.find((s) => s.step === 'exits').result;
    assert.ok(exits.skipped.some((s) => /not reconciled/.test(s)));
    assert.equal(env.orderPosts.length, posts);
    const v = env.rt().api_view('head', null, 'investment_head');
    assert.ok(v.attention.some((a) => /broker|Alpaca/i.test(a.title)), JSON.stringify(v.attention.map((a) => a.title)));
    assert.ok(env.rt().Gate.entries().blocks.some((b) => /not verified|Reconciliation failed/.test(b)));
    env.world.faults.alpacaDown = false;
    env.cycle('2026-12-14', '10:10');
    assert.equal(env.rt().State.get('broker_state').status, 'verified');
  } finally { env.close(); }
});

test('Gemini outage stops new AI-driven entries while reconciliation, exits and reports continue', () => {
  const env = runDemo((e, date, hm, when) => {
    if (when === 'before' && date === '2026-12-14' && hm === '15:00') e.world.geminiDown = true;
  });
  try {
    const failed = env.results.flatMap(failedSteps);
    assert.ok(failed.length > 0 && failed.every((s) => s === 'interpret'), JSON.stringify(failed));
    assert.equal(env.one("SELECT count(*)::int AS n FROM ideas WHERE symbol = 'LLY'").n, 0, 'no new idea without Gemini');
    assert.equal(env.one("SELECT count(*)::int AS n FROM order_intents WHERE symbol = 'LLY'").n, 0);
    const pos = Object.fromEntries(env.q('SELECT symbol, status, exit_reason FROM positions').map((p) => [p.symbol, p]));
    assert.equal(pos.COST.status, 'closed'); assert.equal(pos.COST.exit_reason, 'target');
    assert.equal(pos.NEE.status, 'closed'); assert.equal(pos.NEE.exit_reason, 'stop');
    assert.equal(env.one('SELECT count(*)::int AS n FROM learning_updates').n, 2);
    assert.ok(env.one("SELECT count(*)::int AS n FROM reports WHERE report_date IN ('2026-12-15', '2026-12-16')").n === 2);
    assert.equal(env.rt().State.get('broker_state').status, 'verified');
    assert.equal(env.one("SELECT status FROM service_health WHERE service = 'gemini'").status, 'unavailable');
    assert.ok(env.rt().Gate.entries().blocks.some((b) => /Gemini/.test(b)));
    const lly = env.one("SELECT status FROM event_clusters WHERE 'LLY' = ANY(symbols)");
    assert.ok(lly && lly.status !== 'interpreted', 'LLY evidence kept for later, not lost');
  } finally { env.close(); }
});

test('a retired Gemini model (HTTP 404) is an outage: entries stop, evidence is kept, and the connectivity check fails', () => {
  const env = runDemo((e, date, hm, when) => {
    if (when === 'before' && date === '2026-12-14' && hm === '15:00') e.world.geminiRetired = true;
  });
  try {
    assert.equal(env.one("SELECT status FROM service_health WHERE service = 'gemini'").status, 'unavailable');
    assert.ok(env.rt().Gate.entries().blocks.some((b) => /Gemini/.test(b)));
    assert.equal(env.one("SELECT count(*)::int AS n FROM order_intents WHERE symbol = 'LLY'").n, 0);
    const lly = env.one("SELECT status FROM event_clusters WHERE 'LLY' = ANY(symbols)");
    assert.ok(lly && ['new', 'expired'].includes(lly.status), 'a retired model must not burn the retry budget: ' + (lly && lly.status));
    assert.equal(env.one("SELECT count(*)::int AS n FROM event_clusters WHERE status = 'interpret_failed'").n, 0);
    const ping = env.rt().Gemini.ping();
    assert.equal(ping.ok, false);
    assert.match(ping.detail, /404.*none working.*GEMINI_MODELS/);
  } finally { env.close(); }
});

test('Gemini fallback chain: a busy best model hands the event to the next model, and the idea records which one answered', () => {
  const env = runDemo((e, date, hm, when) => {
    if (when === 'before') e.world.geminiBusyModels = ['gemini-3.5-flash'];
  });
  try {
    const chain = env.rt().Gemini.chain();
    assert.equal(chain[0], 'gemini-3.5-flash');
    assert.ok(env.world.geminiModelsCalled.includes('gemini-3.5-flash'));
    assert.ok(env.world.geminiModelsCalled.includes(chain[1]));
    assert.equal(env.one("SELECT status FROM service_health WHERE service = 'gemini'").status, 'ok');
    assert.equal(env.one('SELECT count(*)::int AS n FROM positions').n >= 2, true, 'trading continued on the fallback model');
    const ping = env.rt().Gemini.ping();
    assert.equal(ping.ok, true);
    assert.match(ping.detail, /gemini-3.5-flash → 429.*first working: /);
  } finally { env.close(); }
});
