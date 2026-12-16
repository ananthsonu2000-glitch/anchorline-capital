'use strict';
/**
 * Read-only dashboard data for the Vercel site.
 *
 * Every figure comes from Neon, which the Apps Script scheduler keeps current
 * every 5 minutes from Alpaca (account snapshots, positions, confirmed fills).
 * `sql(text, params)` is injected: Neon's HTTP driver on Vercel, the local demo
 * database in the preview. Nothing here writes, and nothing here sees a secret
 * other than the connection itself.
 */

const TARGET_TRADES = 20;

function num(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }
function r2(v) { return v === null ? null : Math.round(v * 100) / 100; }
function toIso(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  let s = String(v);
  // Postgres text form: "2026-12-16 15:30:00+00" → ISO 8601.
  if (/^\d{4}-\d{2}-\d{2} /.test(s)) s = s.replace(' ', 'T');
  s = s.replace(/([+-]\d{2})$/, '$1:00');
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString();
}
function obj(v) { if (v === null || v === undefined) return null; if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return null; } } return v; }

/** Downsample a series to at most `max` points, always keeping the last one. */
function thin(rows, max) {
  if (rows.length <= max) return rows;
  const step = Math.ceil(rows.length / max);
  return rows.filter((_, i) => i % step === 0 || i === rows.length - 1);
}

const EXIT_LABEL = { stop: 'Stop loss', target: 'Profit target', time: 'Holding limit (3 sessions)', final_day: 'Pilot end', trim: 'Size cap trim', manual: 'Manual' };
const SOURCE_LABEL = { alpaca: 'Alpaca broker', alpaca_news: 'Alpaca news', gemini: 'Gemini', sec_edgar: 'SEC filings', federal_reserve: 'Federal Reserve', bls: 'Labor statistics (BLS)', business_wire: 'Business Wire', pr_newswire: 'PR Newswire', eia: 'Energy (EIA)', bea: 'Economic Analysis (BEA)', census: 'Census Bureau', gmail: 'Email' };

/** Where the news comes from. Fixed list; status and counts are read from Neon. */
const NEWS_SOURCES = [
  { key: 'alpaca_news', name: 'Alpaca news', what: 'Company headlines for the 30 watchlist stocks (earnings, deals, guidance, analyst moves), delivered through the Alpaca market-data news API.', home: 'https://alpaca.markets/docs/api-references/market-data-api/news-data/', official: false },
  { key: 'sec_edgar', name: 'SEC EDGAR filings', what: 'Form 8-K filings and earnings exhibits that the watchlist companies file with the US Securities and Exchange Commission.', home: 'https://www.sec.gov/edgar/search/', official: true },
  { key: 'federal_reserve', name: 'Federal Reserve', what: 'Every press release from the Federal Reserve Board: rate decisions, FOMC statements, bank supervision and speeches.', home: 'https://www.federalreserve.gov/newsevents/pressreleases.htm', official: true },
  { key: 'bls', name: 'Bureau of Labor Statistics', what: 'US jobs, inflation (CPI, PPI) and wage releases from the Bureau of Labor Statistics.', home: 'https://www.bls.gov/bls/newsrels.htm', official: true },
  { key: 'business_wire', name: 'Business Wire', what: 'Press releases issued by the watchlist companies themselves (earnings, guidance, deals, dividends). Releases by other companies that only mention them are left out.', home: 'https://www.businesswire.com/newsroom', official: true },
  { key: 'pr_newswire', name: 'PR Newswire', what: 'Press releases issued by the watchlist companies themselves, from companies that publish through PR Newswire. Mentions by other companies are left out.', home: 'https://www.prnewswire.com/news-releases/', official: true },
  { key: 'eia', name: 'Energy Information Administration', what: 'US government energy releases: oil and gas price forecasts, production, inventories and storage. Linked only to energy, industrial and utility stocks.', home: 'https://www.eia.gov/pressroom/releases.php', official: true },
  { key: 'bea', name: 'Bureau of Economic Analysis', what: 'GDP, personal income and spending (PCE inflation) and trade releases. State and county statistics are recorded but not traded.', home: 'https://www.bea.gov/news/current-releases', official: true },
  { key: 'census', name: 'Census Bureau', what: 'Monthly economic indicators: retail sales, durable goods, construction, housing, wholesale and trade.', home: 'https://www.census.gov/economic-indicators/', official: true }
];
/** Calendar date in New York (YYYY-MM-DD), DST-aware. */
function nyDate(d) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
function arr(v) { if (Array.isArray(v)) return v; if (typeof v === 'string') return v.replace(/^\{|\}$/g, '').split(',').filter(Boolean).map((s) => s.replace(/"/g, '')); return []; }
/** A short reason a person can read; never a raw driver message. */
function plainError(e) {
  const s = String(e || '');
  if (/403/.test(s)) return 'The site refuses requests from the scheduler\'s Google servers (HTTP 403).';
  if (/429/.test(s)) return 'Rate limited by the source. It is retried next cycle.';
  if (/timeout|timed out/i.test(s)) return 'The source did not answer in time. It is retried next cycle.';
  if (/5\d\d/.test(s)) return 'The source had a server error. It is retried next cycle.';
  return s ? 'The last request failed. It is retried next cycle.' : null;
}

async function one(sql, text, params) { const rows = await sql(text, params || []); return rows[0] || null; }

async function state(sql, key) {
  const row = await one(sql, 'SELECT value, updated_at FROM system_state WHERE key = $1', [key]);
  return row ? Object.assign({ _at: toIso(row.updated_at) }, obj(row.value)) : null;
}

async function dashboard(sql, opts) {
  opts = opts || {};
  const now = opts.now ? new Date(opts.now) : new Date();
  const meta = await one(sql, 'SELECT environment FROM deployment_meta WHERE id = 1');
  const env = meta ? meta.environment : 'unknown';
  const activation = (await state(sql, 'activation')) || { activated: false };
  const pause = await state(sql, 'operator_pause');
  const lossPause = await state(sql, 'daily_loss_pause');
  const marketGate = await state(sql, 'market_gate');
  const broker = await state(sql, 'broker_state');

  const acct = await one(sql, 'SELECT * FROM account_snapshots ORDER BY taken_at DESC LIMIT 1');
  const first = await one(sql, 'SELECT equity, taken_at FROM account_snapshots ORDER BY taken_at ASC LIMIT 1');
  const startEquity = num(activation.start_equity) || (first ? num(first.equity) : null);

  const curveRows = await sql('SELECT taken_at, equity FROM account_snapshots ORDER BY taken_at ASC');
  const curve = thin(curveRows.map((r) => ({ t: toIso(r.taken_at), v: num(r.equity) })), 400);

  const fills = (await sql(
    'SELECT f.activity_id, f.symbol, f.side, f.qty, f.price, f.filled_at, i.position_id, i.purpose, i.decision_price ' +
    'FROM fills f LEFT JOIN order_intents i ON i.broker_order_id = f.broker_order_id ORDER BY f.filled_at DESC')).map((f) => ({
    id: f.activity_id, symbol: f.symbol, side: f.side, qty: num(f.qty), price: num(f.price), value: r2(num(f.qty) * num(f.price)),
    at: toIso(f.filled_at), position_id: num(f.position_id), purpose: f.purpose || null, decision_price: num(f.decision_price)
  }));
  const bought = fills.filter((f) => f.side === 'buy');
  const sold = fills.filter((f) => f.side === 'sell');

  const bp = await sql('SELECT * FROM broker_positions ORDER BY market_value DESC NULLS LAST');
  const meta2 = await sql(
    'SELECT p.id, p.symbol, p.status, p.first_fill_at, p.exit_deadline, p.exit_plan, p.avg_entry_price, p.qty_filled, i.payload, w.name ' +
    'FROM positions p JOIN ideas i ON i.id = p.idea_id LEFT JOIN watchlist w ON w.symbol = p.symbol WHERE p.status IN (\'pending_entry\', \'open\', \'closing\')');
  const bySym = {};
  meta2.forEach((m) => { bySym[m.symbol] = m; });
  const positions = bp.map((b) => {
    const m = bySym[b.symbol] || {};
    const plan = obj(m.exit_plan) || {};
    const avg = num(b.avg_entry_price);
    const payload = obj(m.payload) || {};
    return {
      symbol: b.symbol, name: m.name || null, qty: num(b.qty), avg_price: avg, price: num(b.current_price), value: num(b.market_value),
      pl: num(b.unrealized_pl), pl_pct: avg && num(b.current_price) ? num(b.current_price) / avg - 1 : null, day_pl: num(b.unrealized_intraday_pl),
      position_id: num(m.id), status: m.status || 'open', opened_at: toIso(m.first_fill_at), exit_by: toIso(m.exit_deadline),
      stop: avg && plan.stop_pct ? r2(avg * (1 - plan.stop_pct)) : null, target: avg && plan.target_pct ? r2(avg * (1 + plan.target_pct)) : null,
      why: payload.what_changed || null
    };
  });
  // Orders placed but not yet filled (no broker position yet).
  const pending = (await sql(
    'SELECT i.symbol, i.side, i.qty, i.limit_price, i.status, i.created_at, i.position_id FROM order_intents i ' +
    'WHERE i.status IN (\'intended\', \'submitting\', \'accepted\', \'partially_filled\', \'unknown\') ORDER BY i.created_at DESC')).map((o) => ({
    symbol: o.symbol, side: o.side, qty: num(o.qty), limit: num(o.limit_price), status: o.status, at: toIso(o.created_at), position_id: num(o.position_id)
  }));

  const closed = (await sql(
    'SELECT p.id, p.symbol, p.first_fill_at, p.closed_at, p.qty_filled, p.avg_entry_price, p.avg_exit_price, p.realized_pnl, p.exit_reason, ' +
    'l.prediction_result, l.excess_return, l.benchmark FROM positions p LEFT JOIN learning_updates l ON l.position_id = p.id ' +
    'WHERE p.status = \'closed\' ORDER BY p.closed_at DESC')).map((c) => {
    const entry = num(c.avg_entry_price), exit = num(c.avg_exit_price);
    return {
      position_id: num(c.id), symbol: c.symbol, opened_at: toIso(c.first_fill_at), closed_at: toIso(c.closed_at), qty: num(c.qty_filled),
      entry, exit, pnl: num(c.realized_pnl), pnl_pct: entry && exit ? exit / entry - 1 : null,
      exit_reason: EXIT_LABEL[c.exit_reason] || c.exit_reason || null, prediction: c.prediction_result || 'pending',
      vs_benchmark: num(c.excess_return), benchmark: c.benchmark || null
    };
  });

  const decisions = (await sql(
    'SELECT d.id, d.symbol, d.decided_at, d.outcome, d.reason, p.id AS position_id FROM decisions d LEFT JOIN positions p ON p.decision_id = d.id ' +
    'ORDER BY d.decided_at DESC, d.id DESC LIMIT 40')).map((d) => ({
    id: num(d.id), symbol: d.symbol, at: toIso(d.decided_at), outcome: d.outcome, reason: d.reason, position_id: num(d.position_id)
  }));

  const health = (await sql('SELECT service, status, last_success_at, last_error FROM service_health ORDER BY service')).map((h) => ({
    service: h.service, label: SOURCE_LABEL[h.service] || h.service, status: h.status, last_ok: toIso(h.last_success_at)
  }));
  // News: what each source has delivered, and the latest stories with what the system did with them.
  const dayAgo = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const perSource = {};
  (await sql('SELECT source, count(*) AS total, count(*) FILTER (WHERE first_seen_at >= $1) AS day, max(published_at) AS latest FROM events GROUP BY source', [dayAgo]))
    .forEach((r) => { perSource[r.source] = { total: num(r.total), day: num(r.day), latest: toIso(r.latest) }; });
  const healthBy = {};
  health.forEach((h) => { healthBy[h.service] = h; });
  const errBy = {};
  (await sql('SELECT service, last_error FROM service_health')).forEach((r) => { errBy[r.service] = r.last_error || null; });
  const newsSources = NEWS_SOURCES.map((s) => {
    const h = healthBy[s.key] || {};
    const c = perSource[s.key] || { total: 0, day: 0, latest: null };
    return Object.assign({}, s, { status: h.status || 'unknown', last_ok: h.last_ok || null, total: c.total, day: c.day, latest: c.latest,
      problem: h.status === 'unavailable' || h.status === 'degraded' ? plainError(errBy[s.key]) : null });
  });
  const newsItems = (await sql(
    'SELECT c.cluster_key, c.title, c.event_type, c.symbols, c.first_published_at, c.first_seen_at, c.copies, c.publishers, c.status, e.url, e.source, e.publisher ' +
    'FROM event_clusters c JOIN events e ON e.id = c.primary_event_id ORDER BY c.first_seen_at DESC, c.first_published_at DESC LIMIT 60')).map((r) => ({
    title: r.title, url: r.url, source: r.source, publisher: r.publisher, published_at: toIso(r.first_published_at), seen_at: toIso(r.first_seen_at),
    symbols: arr(r.symbols), copies: num(r.copies), status: r.status, type: r.event_type
  }));


  const equity = acct ? num(acct.equity) : startEquity;
  const lastEquity = acct ? num(acct.last_equity) : null;
  const unrealized = positions.reduce((s, p) => s + (p.pl || 0), 0);
  const realized = closed.reduce((s, c) => s + (c.pnl || 0), 0);

  const lastRun = await one(sql,'SELECT started_at, finished_at, status FROM scheduler_runs ORDER BY started_at DESC LIMIT 1');
  const policy = await one(sql, 'SELECT version, settings, effective_at FROM policy_versions ORDER BY version DESC LIMIT 1');
  // "Needs your attention": the same checks as the morning email, written plainly. red = act now, amber = be aware.
  const attention = [];
  const add = (level, title, detail) => attention.push({ level, title, detail });
  const policySettings = policy ? obj(policy.settings) : {};
  const maxAge = num(policySettings.reconciliation_max_age_min) || 10;
  const verifiedAt = broker && broker.verified_at ? new Date(broker.verified_at) : null;
  const ny = (d) => d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET' : '';
  if (env === 'paper') {
    if (!broker) add('amber', 'Broker not checked yet', 'No successful check of cash and positions with Alpaca has been recorded.');
    else if (broker.status === 'uncertain' || broker.status === 'error') add('red', 'Broker status unknown', 'An order or position could not be confirmed with Alpaca. New buys wait until it is resolved; exits continue where the state is known.');
    else if (verifiedAt && activation.activated && (now - verifiedAt) / 60000 > Math.max(maxAge, 20)) add('amber', 'Broker check is out of date', 'Cash and positions were last confirmed ' + ny(verifiedAt) + '.');
    if (!activation.activated) add('amber', 'Trading is not switched on', 'The system is in read-only mode until it is activated.');
  }
  if (pause && pause.paused) add('amber', 'New buys paused', 'Paused by ' + (pause.by || 'the operator') + (pause.reason ? ': ' + pause.reason : '') + '. Open positions are still managed.');
  const nyToday = nyDate(now);
  if (lossPause && lossPause.date === nyToday) add('amber', 'Daily loss limit reached', 'New buys resume next session. Open positions are still managed.');
  const mgFresh = marketGate && marketGate.date === nyToday && (now - new Date(marketGate.at)) / 60000 <= 20;
  if (mgFresh && marketGate.level === 'paused') add('amber', 'New buys paused: S&P 500 down ' + (-marketGate.pct * 100).toFixed(2) + '% today', 'Buying resumes when the index recovers above the pause level. Holdings, stops and exits are managed as normal.');
  if (mgFresh && marketGate.level === 'half') add('amber', 'New buys at half size: S&P 500 down ' + (-marketGate.pct * 100).toFixed(2) + '% today', 'Each new buy is halved while the index stays down. Holdings, stops and exits are managed as normal.');
  (await sql('SELECT service, status, last_error FROM service_health WHERE status IN (\'unavailable\', \'degraded\', \'not_configured\') ORDER BY service')).forEach((h) => {
    const name = SOURCE_LABEL[h.service] || h.service;
    const key = h.service === 'alpaca' || h.service === 'gemini';
    const effect = h.service === 'gemini' ? 'New AI-driven buys are stopped; holdings and exits are still managed.' : h.service === 'alpaca' ? 'Orders and prices cannot be confirmed right now.' : 'The other sources keep running.';
    add(key ? 'red' : 'amber', name + (h.status === 'degraded' ? ' is struggling' : ' is unavailable'), effect);
  });
  pending.filter((o) => o.status === 'unknown' || o.status === 'submitting').forEach((o) => add('red', 'Order not yet confirmed: ' + o.side + ' ' + o.symbol, 'Being looked up at Alpaca. It is never sent twice.'));
  positions.filter((p) => p.exit_by && new Date(p.exit_by) < now).forEach((p) => add('red', p.symbol + ' is past its exit deadline', 'The sell is retried every 5 minutes while the market is open.'));
  (await sql('SELECT result FROM inbox_messages WHERE status = \'needs_review\' ORDER BY processed_at DESC LIMIT 3')).forEach((m) => add('amber', 'An emailed instruction was not applied', (m.result || 'It was unclear or outside the allowed limits. The previous rules stay in force.')));
  (await sql('SELECT report_date, status FROM reports WHERE status IN (\'send_uncertain\', \'send_failed\') OR (status = \'sending\' AND created_at < $1)', [new Date(now.getTime() - 30 * 60000).toISOString()])).forEach((r) => add('amber', 'Morning email for ' + String(toIso(r.report_date) || r.report_date).slice(0, 10) + ' may not have arrived', 'It is not resent automatically, to avoid a duplicate.'));
  const runAge = lastRun ? (now - new Date(toIso(lastRun.started_at))) / 60000 : null;
  if (env === 'paper' && activation.activated && (runAge === null || runAge > 20)) add('red', 'The scheduler has stopped', 'No run for ' + (runAge === null ? 'a while' : Math.round(runAge) + ' minutes') + '. Figures may be out of date; check the Apps Script trigger.');
  attention.sort((x, y) => (x.level === 'red' ? 0 : 1) - (y.level === 'red' ? 0 : 1));
  const aiDown = health.some((h) => h.service === 'gemini' && h.status === 'unavailable');
  const entriesOn = !aiDown && !!activation.activated && !(pause && pause.paused) && !(lossPause && lossPause.date === nyToday) && !(mgFresh && marketGate.level === 'paused') && !(broker && broker.status === 'uncertain');
  const issues = attention.map((x) => x.title + '. ' + x.detail);

  return {
    mode: env === 'paper' ? 'paper' : 'demo', generated_at: now.toISOString(),
    account: { equity, last_equity: lastEquity, cash: acct ? num(acct.cash) : null, invested: acct ? num(acct.long_market_value) : null, as_of: acct ? toIso(acct.taken_at) : null },
    start: { equity: startEquity, activated: !!activation.activated, activated_at: activation.activated_at || null },
    totals: {
      bought: r2(bought.reduce((s, f) => s + f.value, 0)), sold: r2(sold.reduce((s, f) => s + f.value, 0)), buys: bought.length, sells: sold.length,
      realized: r2(realized), unrealized: r2(unrealized), completed: closed.length, target: TARGET_TRADES, open: positions.length,
      wins: closed.filter((c) => c.pnl > 0).length
    },
    positions, pending, closed, fills: fills.slice(0, 60), decisions, curve,
    status: {
      last_run_at: lastRun ? toIso(lastRun.started_at) : null, last_reconcile_at: broker && broker.verified_at ? broker.verified_at : (acct ? toIso(acct.taken_at) : null),
      trading_on: !!activation.activated && !(pause && pause.paused), paused: !!(pause && pause.paused), entries_on: entriesOn, ai_down: aiDown, market: mgFresh ? { level: marketGate.level, pct: marketGate.pct } : null
    },
    attention, issues, health, news: { sources: newsSources, items: newsItems },
    rules: policy ? { version: num(policy.version), settings: obj(policy.settings) } : null
  };
}

async function trade(sql, positionId) {
  const pos = await one(sql, 'SELECT * FROM positions WHERE id = $1', [positionId]);
  if (!pos) return null;
  const idea = await one(sql, 'SELECT * FROM ideas WHERE id = $1', [pos.idea_id]);
  const events = (await sql('SELECT publisher, title, url, published_at, first_seen_at, excerpt, is_official FROM events WHERE cluster_key = $1 ORDER BY published_at', [idea.cluster_key])).map((e) => ({
    publisher: e.publisher, title: e.title, url: e.url, published_at: toIso(e.published_at), seen_at: toIso(e.first_seen_at),
    excerpt: String(e.excerpt || '').slice(0, 900), official: e.is_official === true || e.is_official === 't'
  }));
  const buy = await one(sql, 'SELECT checks, sizing, price_at_decision, decided_at, reason FROM decisions WHERE id = $1', [pos.decision_id]);
  const orders = (await sql('SELECT purpose, side, qty, order_type, limit_price, decision_price, status, filled_qty, filled_avg_price, created_at, reason FROM order_intents WHERE position_id = $1 ORDER BY id', [positionId])).map((o) => ({
    purpose: o.purpose, side: o.side, qty: num(o.qty), type: o.order_type, limit: num(o.limit_price), decision_price: num(o.decision_price), status: o.status,
    filled_qty: num(o.filled_qty), avg_fill: num(o.filled_avg_price), at: toIso(o.created_at), reason: o.reason
  }));
  const fills = (await sql('SELECT f.side, f.qty, f.price, f.filled_at FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id WHERE i.position_id = $1 ORDER BY f.filled_at', [positionId])).map((f) => ({
    side: f.side, qty: num(f.qty), price: num(f.price), at: toIso(f.filled_at)
  }));
  const learn = await one(sql, 'SELECT * FROM learning_updates WHERE position_id = $1', [positionId]);
  const p = obj(idea.payload) || {};
  const checks = obj(buy && buy.checks) || [];
  const sizing = obj(buy && buy.sizing) || null;
  const avg = num(pos.avg_entry_price), dp = buy ? num(buy.price_at_decision) : null;
  return {
    id: num(pos.id), symbol: pos.symbol, status: pos.status, qty: num(pos.qty_filled), avg_entry: avg, avg_exit: num(pos.avg_exit_price),
    pnl: num(pos.realized_pnl), opened_at: toIso(pos.first_fill_at), closed_at: toIso(pos.closed_at), exit_by: toIso(pos.exit_deadline),
    exit_reason: EXIT_LABEL[pos.exit_reason] || pos.exit_reason || null, exit_detail: pos.exit_detail || null,
    plan: obj(pos.exit_plan), prediction: obj(pos.prediction),
    thesis: {
      recorded_at: toIso(idea.created_at), what_changed: p.what_changed, baseline: p.baseline, exposure: p.exposure_rationale,
      impact: p.business_impact, prediction: p.prediction, uncertainty: p.uncertainty, invalidation: p.invalidation, why_now: p.why_now || null
    },
    events,
    checks: Array.isArray(checks) ? checks.map((c) => ({ name: c.name, pass: !!c.passed, detail: c.detail })) : [],
    sizing: sizing ? { shares: sizing.shares, notional: sizing.notional, binding: sizing.binding } : null,
    slippage: avg && dp ? { decision_price: dp, avg_fill: avg, diff: r2(avg - dp), dollars: r2((avg - dp) * num(pos.qty_filled)) } : null,
    orders, fills,
    outcome: pos.status === 'closed' ? { made_money: num(pos.realized_pnl) > 0, prediction: learn ? learn.prediction_result : 'pending',
      stock_return: learn ? num(learn.stock_return) : null, benchmark: learn ? learn.benchmark : null, benchmark_return: learn ? num(learn.benchmark_return) : null,
      score_before: learn ? num(learn.signal_old_score) : null, score_after: learn ? num(learn.signal_new_score) : null, effect: learn ? learn.eligibility_effect : null } : null
  };
}

module.exports = { dashboard, trade, toIso, num };
