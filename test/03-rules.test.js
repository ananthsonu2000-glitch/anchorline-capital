'use strict';
// Portfolio rules enforced in code: sizing, cash, calendar exits, final-day closure, loss limits, pauses.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, quietScenario, et, demo } = require('./helpers');

let env, r, P;
test.before(() => { env = makeEnv(); r = env.rt(); P = r.Config.policy(); });
test.after(() => env.close());

const acct = (equity, cash) => ({ equity, cash, non_marginable_bp: cash });
const expo = (o) => Object.assign({ account: acct(100000, 100000), bySymbol: {}, pendingBuyTotal: 0, themes: {} }, o);

test('proposed defaults are the documented ones', () => {
  assert.equal(P.entry_pct_ceiling, 0.05);
  assert.equal(P.max_name_pct, 0.10);
  assert.equal(P.min_cash_reserve_pct, 0.10);
  assert.equal(P.per_trade_risk_pct, 0.005);
  assert.equal(P.daily_loss_limit_pct, 0.02);
  assert.equal(P.max_holding_sessions, 3);
  assert.equal(P.pilot_start_date, '2026-12-14');
  assert.equal(P.pilot_end_date, '2026-12-18');
});

test('sizing: 5% is a ceiling; risk budget, name cap, cash, event cap and liquidity can each bind', () => {
  let s = r.Risk.size('COST', 100, 0.03, 't', P, expo(), 1e9);
  assert.equal(s.binding, 'ceiling'); assert.equal(s.shares, 50);
  assert.ok(s.est_loss_if_wrong <= P.per_trade_risk_pct * 100000);

  s = r.Risk.size('COST', 100, 0.03, 't', P, expo({ bySymbol: { COST: { market_value: 6000, pending_buy: 2500 } } }), 1e9);
  assert.equal(s.binding, 'name_cap'); assert.equal(s.shares, 5, 'existing holding AND the outstanding buy order count toward the 10% cap (with 1% headroom)');

  s = r.Risk.size('COST', 100, 0.03, 't', P, expo({ account: acct(100000, 16000), pendingBuyTotal: 4000 }), 1e9);
  assert.equal(s.binding, 'cash'); assert.equal(s.shares, 20, 'cash minus 10% reserve minus cash reserved for pending buys');

  s = r.Risk.size('COST', 100, 0.03, 't', P, expo({ account: acct(100000, 9000) }), 1e9);
  assert.equal(s.shares, 0, 'never dips into the cash reserve; no margin');

  s = r.Risk.size('NEE', 100, 0.03, 'macro:fed', P, expo({ themes: { 'macro:fed': { total: 9000, symbols: ['DUK'] } } }), 1e9);
  assert.equal(s.binding, 'event_cap'); assert.equal(s.shares, 10);
  assert.deepEqual(s.theme.symbols, ['DUK']);

  s = r.Risk.size('COST', 100, 0.03, 't', P, expo(), 200000);
  assert.equal(s.binding, 'liquidity'); assert.equal(s.shares, 20);

  s = r.Risk.size('COST', 100, 0.03, 't', P, expo(), null);
  assert.ok(s.notes.some((n) => /missing/.test(n)), 'missing liquidity data is marked, not invented');
});

test('sizing never increases after a loss, and a wider stop never increases risk', () => {
  for (const stop of [0.015, 0.03, 0.06]) {
    const before = r.Risk.size('COST', 100, stop, 't', P, expo(), 1e9);
    const after = r.Risk.size('COST', 100, stop, 't', P, expo({ account: acct(97000, 97000) }), 1e9);
    assert.ok(after.notional <= before.notional);
    for (const k of Object.keys(before.components)) assert.ok(after.components[k] <= before.components[k], k);
  }
  const tight = r.Risk.size('COST', 100, 0.015, 't', P, expo(), 1e9).components.risk_budget;
  const wide = r.Risk.size('COST', 100, 0.06, 't', P, expo(), 1e9).components.risk_budget;
  assert.ok(wide < tight);
});

test('exchange calendar: holidays, early closes, weekends and New York DST', () => {
  const C = r.MarketCalendar;
  assert.equal(C.nthSession('2026-12-14', 3), '2026-12-16');
  assert.equal(C.nthSession('2026-12-18', 2), '2026-12-21'); // weekend skipped
  assert.equal(C.nthSession('2026-12-23', 3), '2026-12-28'); // 24 early close, 25 holiday, weekend
  assert.equal(C.session('2026-12-25'), null);
  const xmasEve = C.session('2026-12-24');
  assert.equal(xmasEve.early, true);
  assert.equal(xmasEve.close.toISOString(), '2026-12-24T18:00:00.000Z'); // 13:00 ET
  assert.equal(r.Ny.at('2026-03-09', '09:30').toISOString(), '2026-03-09T13:30:00.000Z'); // EDT
  assert.equal(r.Ny.at('2026-12-14', '09:30').toISOString(), '2026-12-14T14:30:00.000Z'); // EST
  assert.equal(C.marketState(new Date('2026-12-25T15:00:00Z')).label, 'market_closed');
});

test('three-session exit deadline counts the entry session as day 1 and respects early closes and the pilot end', () => {
  const O = r.Orders;
  assert.equal(O.exitDeadline('2026-12-14', 3, P).toISOString(), r.Ny.at('2026-12-16', P.time_exit_et).toISOString());
  assert.equal(O.exitDeadline('2026-12-17', 3, P).toISOString(), r.Ny.at('2026-12-18', P.final_exit_start_et).toISOString());
  assert.equal(O.exitDeadline('2026-12-14', 9, P).toISOString(), r.Ny.at('2026-12-16', P.time_exit_et).toISOString(), 'model horizon cannot exceed 3 sessions');
  const later = Object.assign({}, P, { pilot_end_date: '2027-01-29' });
  assert.equal(O.exitDeadline('2026-12-23', 2, later).toISOString(), '2026-12-24T17:30:00.000Z', 'early close 13:00 ET → exit by 12:30 ET');
});

test('final day: entries close at the cutoff, open positions are closed from 14:30 ET with confirmed fills, and entries stay off after the window', () => {
  const e = makeEnv({
    start: et('2026-12-17', '07:00'),
    scenario: quietScenario({
      prices: { COST: [[et('2026-12-11', '16:00'), 900], [et('2026-12-17', '09:30'), 905], [et('2026-12-18', '16:00'), 910]], XLP: demo.prices.XLP },
      filings: [Object.assign({}, demo.filings[0], { acceptedUtc: et('2026-12-17', '07:05') })], gemini: [demo.gemini[0]]
    })
  });
  try {
    e.activate(et('2026-12-17', '07:25'));
    e.runCycles([['2026-12-17', ['07:30', '07:45', '08:00', '08:45', '09:35', '09:45', '09:50']]]);
    const pos = e.one("SELECT * FROM positions WHERE symbol = 'COST'");
    assert.equal(pos.status, 'open');
    assert.equal(new Date(pos.exit_deadline).toISOString(), r.Ny.at('2026-12-18', '14:30').toISOString());

    e.cycle('2026-12-18', '13:05');
    assert.ok(e.rt().Gate.entries().blocks.some((b) => /Pilot entries are closed/.test(b)));
    e.cycle('2026-12-18', '14:25');
    assert.equal(e.one('SELECT status FROM positions WHERE id = $1', [pos.id]).status, 'open');
    e.runCycles([['2026-12-18', ['14:35', '14:40']]]);
    const closed = e.one('SELECT * FROM positions WHERE id = $1', [pos.id]);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.exit_reason, 'final_day');
    assert.equal(Number(closed.qty_exited), Number(closed.qty_filled));
    assert.ok(e.one("SELECT count(*)::int AS n FROM fills WHERE position_id = $1 AND side = 'sell'", [pos.id]).n >= 1, 'closure is confirmed by a broker fill');

    e.cycle('2026-12-21', '09:45');
    assert.ok(e.rt().Gate.entries().blocks.some((b) => /Pilot entries are closed/.test(b)));
  } finally { e.close(); }
});

test('a position still open at the deadline is shown honestly', () => {
  const e = makeEnv({ start: et('2026-12-17', '07:00'), scenario: quietScenario({
    prices: { COST: [[et('2026-12-11', '16:00'), 905]], XLP: demo.prices.XLP },
    filings: [Object.assign({}, demo.filings[0], { acceptedUtc: et('2026-12-17', '07:05') })], gemini: [demo.gemini[0]] }) });
  try {
    e.activate(et('2026-12-17', '07:25'));
    e.runCycles([['2026-12-17', ['07:30', '07:45', '08:00', '08:45', '09:35', '09:45', '09:50']]]);
    e.world.faults.alpacaDown = true; // broker unreachable for the whole final window
    e.runCycles([['2026-12-18', ['14:35', '15:00', '15:55']]]);
    e.world.faults.alpacaDown = false;
    e.clock.set(et('2026-12-18', '16:10'));
    const v = e.rt().api_view('head', null, 'investment_head');
    assert.ok(v.attention.some((a) => /COST still open past its exit deadline/.test(a.title)), JSON.stringify(v.attention.map((a) => a.title)));
  } finally { e.close(); }
});

test('daily loss limit pauses new entries, keeps exits running, records reason and resume conditions, and clears next session', () => {
  const e = makeEnv({ scenario: quietScenario({
    prices: { COST: demo.prices.COST, XLP: demo.prices.XLP }, filings: [demo.filings[0]], gemini: [demo.gemini[0]] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:35', '09:45', '09:50', '09:55']]]);
    const policyBefore = e.one('SELECT max(version)::int AS v FROM policy_versions').v;
    e.world.cash -= 2600; // FIXTURE: an unrelated loss in the account
    e.world.s.prices.COST = [[et('2026-12-11', '16:00'), 860]]; // and COST gaps below its stop
    e.cycle('2026-12-14', '10:05');
    const st = e.rt().State.get('daily_loss_pause');
    assert.ok(st && /Daily loss limit reached/.test(st.reason));
    assert.match(st.resume, /next session open/);
    assert.ok(e.rt().Gate.entries().blocks.some((b) => /Daily loss limit/.test(b)));
    const exit = e.one("SELECT * FROM order_intents WHERE symbol = 'COST' AND purpose = 'exit'");
    assert.ok(exit, 'stop exit still placed during the pause');
    e.cycle('2026-12-14', '10:10');
    assert.equal(e.one("SELECT status FROM positions WHERE symbol = 'COST'").status, 'closed');
    assert.equal(e.one('SELECT max(version)::int AS v FROM policy_versions').v, policyBefore, 'no rule was loosened');
    e.runCycles([['2026-12-14', ['16:05']], ['2026-12-15', ['09:45']]]);
    assert.equal(e.rt().State.get('daily_loss_pause'), null);
  } finally { e.close(); }
});

test('operator "Pause new entries" blocks entries but reconciliation and exits keep running', () => {
  const e = makeEnv({ scenario: quietScenario({
    prices: { COST: demo.prices.COST, XLP: demo.prices.XLP }, filings: [demo.filings[0]], gemini: [demo.gemini[0]] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.rt().api_setEntryPause(true, 'testing', null, 'investment_head');
    e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:35', '09:45', '09:50']]]);
    assert.equal(e.orderPosts.length, 0);
    const d = e.q("SELECT outcome, reason FROM decisions WHERE symbol = 'COST' ORDER BY id DESC LIMIT 1")[0];
    assert.ok(d && d.outcome !== 'buy' && /Operator paused/.test(d.reason), d && d.reason);
    assert.equal(e.rt().State.get('broker_state').status, 'verified');
    e.rt().api_setEntryPause(false, '', null, 'investment_head');
    e.cycle('2026-12-14', '09:55');
    assert.equal(e.orderPosts.length, 1, 'resumes on the next cycle with a fresh quote');
  } finally { e.close(); }
});

test('setup is non-trading by default', () => {
  const e = makeEnv({ scenario: quietScenario({ prices: { COST: demo.prices.COST, XLP: demo.prices.XLP }, filings: [demo.filings[0]], gemini: [demo.gemini[0]] }) });
  try {
    e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:45', '09:50']]]);
    assert.equal(e.orderPosts.length, 0);
    assert.equal(e.world.geminiCalls || 0, 0, 'no Gemini spend before activation');
    assert.ok(e.rt().Gate.entries().blocks.some((b) => /not activated/.test(b)));
  } finally { e.close(); }
});

test('first-time announcement with no quoted baseline: pre-news price is the baseline, at half size; other event types are still skipped', () => {
  const noBaseline = JSON.parse(JSON.stringify(demo.gemini[0]));
  noBaseline.response.ideas[0].baseline_quote = '';
  noBaseline.response.ideas[0].baseline = 'not in evidence';
  const run = (gem, items) => {
    const e = makeEnv({ scenario: quietScenario({ prices: { COST: demo.prices.COST, XLP: demo.prices.XLP },
      filings: [Object.assign({}, demo.filings[0], items ? { items } : {})], gemini: [gem] }) });
    try {
      e.activate(et('2026-12-14', '07:25'));
      e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:45', '09:50']]]);
      const buys = e.q("SELECT qty FROM order_intents WHERE side = 'buy' AND symbol = 'COST'");
      const d = e.q("SELECT outcome, reason, checks FROM decisions WHERE symbol = 'COST' ORDER BY id DESC LIMIT 1")[0];
      return { qty: buys.length ? Number(buys[0].qty) : 0, buys: buys.length, d };
    } finally { e.close(); }
  };
  const normal = run(demo.gemini[0]);
  assert.equal(normal.buys, 1);
  const priced = run(noBaseline);                 // items 2.02 → earnings: a first-time announcement
  assert.equal(priced.buys, 1);
  assert.ok(Math.abs(priced.qty - Math.floor(normal.qty * 0.5)) <= 1, 'half size: ' + priced.qty + ' vs ' + normal.qty);
  assert.match(JSON.stringify(priced.d.checks), /baseline is the share price just before publication/);
  const other = run(noBaseline, '8.01,9.01');     // company_update: not a first-time announcement type
  assert.equal(other.buys, 0);
  assert.match(other.d.reason, /cannot establish what was previously known/);
});

test('the pre-news-price baseline needs an official source: an article labelled "earnings" with no stated baseline is skipped', () => {
  const article = JSON.parse(JSON.stringify(demo.gemini[0]));
  article.match = 'Costco November comparable sales';
  article.response.ideas[0].baseline_quote = '';
  article.response.ideas[0].baseline = 'not in evidence';
  article.response.ideas[0].new_information_quote = 'comparable sales for the month increased 9.1%';
  article.response.ideas[0].supporting_evidence = [{ event_id: '{{url:' + demo.news[0].url + '}}', quote: 'comparable sales for the month increased 9.1%' }];
  const news = [Object.assign({}, demo.news[0], { headline: '[FIXTURE] Costco November comparable sales rise 9.1%', symbols: ['COST'] })];
  const e = makeEnv({ scenario: quietScenario({ prices: { COST: demo.prices.COST, XLP: demo.prices.XLP }, news, gemini: [article] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:45', '09:50']]]);
    assert.equal(e.q("SELECT count(*)::int AS n FROM order_intents WHERE side = 'buy' AND symbol = 'COST'")[0].n, 0);
    const d = e.q("SELECT outcome, reason, checks FROM decisions WHERE symbol = 'COST' ORDER BY id DESC LIMIT 1")[0];
    assert.ok(d, 'the idea was evaluated');
    assert.match(JSON.stringify(d.checks), /only for an official announcement/);
  } finally { e.close(); }
});

test('market direction: S&P 500 down 1% halves new buys, down 2% pauses them; exits and reconciliation carry on; missing data never blocks', () => {
  // SPY closes the prior session at 100, then trades at the given level from before the open.
  const spy = (level) => [['2026-12-13T23:00:00Z', 100], ['2026-12-14T14:00:00Z', level]];
  const run = (level) => {
    const prices = { COST: demo.prices.COST, XLP: demo.prices.XLP };
    if (level !== null) prices.SPY = spy(level);
    const e = makeEnv({ scenario: quietScenario({ prices, filings: [demo.filings[0]], gemini: [demo.gemini[0]], missingBars: level === null ? ['SPY'] : [] }) });
    try {
      e.activate(et('2026-12-14', '07:25'));
      e.runCycles([['2026-12-14', ['07:30', '07:45', '08:00', '08:45', '09:45', '09:50']]]);
      const buys = e.q("SELECT qty FROM order_intents WHERE side = 'buy' AND symbol = 'COST'");
      const d = e.q("SELECT outcome, reason, checks FROM decisions WHERE symbol = 'COST' ORDER BY id DESC LIMIT 1")[0];
      const rt = e.rt();
      return { qty: buys.length ? Number(buys[0].qty) : 0, buys: buys.length, d, attention: rt.Views.attention(), gate: rt.State.get('market_gate'), broker: rt.State.get('broker_state').status };
    } finally { e.close(); }
  };
  const flat = run(100);
  assert.equal(flat.buys, 1);
  assert.match(JSON.stringify(flat.d.checks), /S&P 500 \(SPY\) \+0\.00% today.*normal size/);
  assert.equal(flat.gate.level, 'normal');

  const down15 = run(98.5);
  assert.equal(down15.buys, 1);
  assert.ok(Math.abs(down15.qty - Math.floor(flat.qty * 0.5)) <= 1, 'half size: ' + down15.qty + ' vs ' + flat.qty);
  assert.match(JSON.stringify(down15.d.checks), /-1\.50% today.*this buy is halved/);
  assert.ok(down15.attention.some((a) => /New buys at half size: S&P 500 down 1\.50%/.test(a.title)));

  const down25 = run(97.5);
  assert.equal(down25.buys, 0);
  assert.equal(down25.d.outcome, 'wait');
  assert.match(down25.d.reason, /S&P 500 is down 2\.50% today/);
  assert.ok(down25.attention.some((a) => /New buys paused: S&P 500 down 2\.50%/.test(a.title)));
  assert.equal(down25.broker, 'verified', 'reconciliation keeps running');

  const unknown = run(null);
  assert.equal(unknown.buys, 1, 'missing market data does not block');
  assert.match(JSON.stringify(unknown.d.checks), /S&P 500 move unavailable/);
});

test('weak-news rules: an analyst price-target change alone is skipped; a price that moved against the idea waits; a macro idea with no figure is skipped', () => {
  // 1. Analyst note from a news wire (not an official source), with a stated baseline.
  const KO_NEWS = { id: 'fx-ko-1', headline: '[FIXTURE] Citigroup raises Coca-Cola price target to $107 from $103', author: 'Fixture Wire A', source: 'fixture-wire-a',
    created_at: et('2026-12-14', '07:30'), updated_at: et('2026-12-14', '07:30'),
    summary: '[FIXTURE] Citigroup raised its price target on The Coca-Cola Company to $107 from $103.', url: 'https://fixtures.anchorline.invalid/news/ko-pt', symbols: ['KO'] };
  const koIdea = JSON.parse(JSON.stringify(demo.gemini[0]));
  koIdea.match = 'Coca-Cola price target';
  Object.assign(koIdea.response.ideas[0], {
    symbol: 'KO', source_company_symbol: 'KO', what_changed: 'Citigroup raised its price target for The Coca-Cola Company to $107 from $103.',
    new_information_quote: 'raised its price target on The Coca-Cola Company to $107', baseline: 'The previous price target was $103.', baseline_quote: 'to $107 from $103',
    baseline_event_id: '{{url:https://fixtures.anchorline.invalid/news/ko-pt}}', exposure_rationale: 'The note is about Coca-Cola itself.',
    supporting_evidence: [{ event_id: '{{url:https://fixtures.anchorline.invalid/news/ko-pt}}', quote: 'to $107 from $103' }], prediction: 'KO outperforms XLP over 3 sessions.' });
  let e = makeEnv({ scenario: quietScenario({ news: [KO_NEWS], gemini: [koIdea] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.runCycles([['2026-12-14', ['07:35', '09:45', '09:50']]]);
    assert.equal(e.orderPosts.length, 0);
    const d = e.q("SELECT outcome, reason, checks FROM decisions WHERE symbol = 'KO' ORDER BY id DESC LIMIT 1")[0];
    assert.equal(d.outcome, 'skip');
    assert.match(d.reason, /analyst.*opinion, not new information/);
  } finally { e.close(); }

  // 2. Official COST filing, but the price fell after publication: the market disagrees, so wait.
  const falling = [[et('2026-12-11', '16:00'), 900], [et('2026-12-14', '07:05'), 905], [et('2026-12-14', '09:30'), 880], [et('2026-12-16', '16:00'), 880]];
  e = makeEnv({ scenario: quietScenario({ prices: { COST: falling, XLP: demo.prices.XLP }, filings: [demo.filings[0]], gemini: [demo.gemini[0]] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.runCycles([['2026-12-14', ['07:30', '07:45', '09:45', '09:50']]]);
    assert.equal(e.orderPosts.length, 0);
    const d = e.q("SELECT outcome, reason FROM decisions WHERE symbol = 'COST' ORDER BY id DESC LIMIT 1")[0];
    assert.equal(d.outcome, 'wait');
    assert.match(d.reason, /market does not agree yet/);
  } finally { e.close(); }

  // 3. Fed release linked to a utility only in general terms (no figure): skipped.
  const fed = JSON.parse(JSON.stringify(demo.gemini[1]));
  fed.response.ideas.forEach((i) => { i.exposure_rationale = 'Utilities are sensitive to interest rates, so lower rates help this company in general.'; });
  e = makeEnv({ scenario: quietScenario({ prices: { NEE: demo.prices.NEE, XLU: demo.prices.XLU }, fed: demo.fed, pages: demo.pages, gemini: [fed] }) });
  try {
    e.activate(et('2026-12-14', '07:25'));
    e.runCycles([['2026-12-14', ['07:30', '09:45', '09:50', '14:30', '14:45']], ['2026-12-15', ['09:45', '09:50']]]);
    const nee = e.q("SELECT outcome, reason FROM decisions WHERE symbol = 'NEE' ORDER BY id DESC LIMIT 1")[0];
    assert.ok(nee, 'NEE was evaluated');
    assert.equal(nee.outcome, 'skip');
    assert.match(nee.reason, /only in general terms/);
    assert.equal(e.q("SELECT count(*)::int AS n FROM order_intents WHERE symbol = 'NEE'")[0].n, 0);
  } finally { e.close(); }
});
