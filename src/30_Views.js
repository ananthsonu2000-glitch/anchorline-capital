/**
 * View models shared by the dashboard and the morning email, so both tell the
 * same story. Exceptions first; dollars from confirmed fills; missing data is
 * labelled as missing, never shown as zero.
 */
var Views = (function () {
  function envLabel() {
    return Config.appEnv() === 'demo'
      ? { env: 'demo', label: 'DEMO · FIXTURE DATA', detail: 'Simulated clock, fake broker and scripted news. Not Alpaca Paper results.' }
      : { env: 'paper', label: 'ALPACA PAPER', detail: 'Paper-trading account. No real money.' };
  }

  function activation() { return State.get('activation', { activated: false }) || { activated: false }; }

  function startEquity() {
    var a = activation();
    if (a.start_equity) return Number(a.start_equity);
    var first = Db.one('SELECT equity FROM account_snapshots ORDER BY taken_at ASC LIMIT 1');
    return first ? Number(first.equity) : null;
  }

  function attention() {
    var items = [];
    var now = Util.now();
    var p = Config.policy();
    var broker = State.get('broker_state', null);
    if (!broker) items.push({ level: 'amber', title: 'Broker not yet reconciled', detail: 'No successful Alpaca reconciliation has been recorded.' });
    else if (broker.status === 'error') items.push({ level: 'red', title: 'Broker state error', detail: broker.reason });
    else if (broker.status === 'uncertain') items.push({ level: 'red', title: 'Broker status unknown', detail: (broker.reason || 'Reconciliation incomplete') + '. New entries are paused; exits continue where state is known.' });
    else if ((now - new Date(broker.verified_at)) / 60000 > p.reconciliation_max_age_min) items.push({ level: 'amber', title: 'Reconciliation is stale', detail: 'Last verified ' + Ny.format(broker.verified_at) + '.' });
    var op = State.get('operator_pause', null);
    if (op && op.paused) items.push({ level: 'amber', title: 'New entries paused by operator', detail: (op.by || 'operator') + ' at ' + Ny.format(op.at) + (op.reason ? ' — ' + op.reason : '') + '. Reconciliation and exits keep running.' });
    var dl = State.get('daily_loss_pause', null);
    if (dl && dl.date === Ny.parts(now).date) items.push({ level: 'amber', title: 'Daily loss limit reached', detail: dl.reason + ' ' + dl.resume });
    var mg = State.get('market_gate', null);
    if (mg && mg.date === Ny.parts(now).date && (now - new Date(mg.at)) / 60000 <= 20 && (mg.level === 'paused' || mg.level === 'half'))
      items.push({ level: 'amber', title: mg.level === 'paused' ? 'New buys paused: S&P 500 down ' + Util.pct(-mg.pct, 2) + ' today' : 'New buys at half size: S&P 500 down ' + Util.pct(-mg.pct, 2) + ' today',
        detail: (mg.level === 'paused' ? 'Buying resumes when the index recovers above the pause level.' : 'Each new buy is halved while the index stays down.') + ' Holdings, stops and exits are managed as normal.' });
    var act = activation();
    if (!act.activated) items.push({ level: 'amber', title: 'Autonomous trading not activated', detail: 'Setup is non-trading by default. Run the read-only checks, then activatePaperTrading().' });
    Db.query('SELECT service, status, last_error, last_success_at FROM service_health WHERE status IN (\'unavailable\', \'degraded\', \'not_configured\') ORDER BY service').forEach(function (h) {
      var lvl = (h.service === 'alpaca' || h.service === 'gemini') ? 'red' : 'amber';
      var what = h.service === 'gemini' ? ' AI-driven entries are stopped; monitoring and exits continue.' : (h.service === 'alpaca' ? '' : ' Other sources continue.');
      items.push({ level: lvl, title: label(h.service) + ' ' + h.status.replace('_', ' '), detail: (h.last_error || '') + what + (h.last_success_at ? ' Last success ' + Ny.format(h.last_success_at) + '.' : '') });
    });
    Db.query('SELECT client_order_id, symbol, side, unknown_since FROM order_intents WHERE status IN (\'unknown\', \'submitting\')').forEach(function (o) {
      items.push({ level: 'red', title: 'Order outcome unknown: ' + o.side + ' ' + o.symbol, detail: 'client_order_id ' + o.client_order_id + ' since ' + Ny.format(o.unknown_since) + '. Being looked up at Alpaca; never resent blindly.' });
    });
    Db.query('SELECT client_order_id, symbol, side, last_error FROM order_intents WHERE status = \'not_found\' AND created_at > $1', [new Date(now.getTime() - 2 * 86400000).toISOString()]).forEach(function (o) {
      items.push({ level: 'amber', title: 'Order never reached Alpaca: ' + o.side + ' ' + o.symbol, detail: o.last_error });
    });
    Db.query('SELECT symbol, exit_deadline FROM positions WHERE status IN (\'open\', \'closing\') AND exit_deadline < $1', [now.toISOString()]).forEach(function (x) {
      items.push({ level: 'red', title: x.symbol + ' still open past its exit deadline', detail: 'Deadline was ' + Ny.format(x.exit_deadline) + '. The exit is retried every cycle while the market is open.' });
    });
    Db.query('SELECT message_id, result FROM inbox_messages WHERE status = \'needs_review\' ORDER BY processed_at DESC LIMIT 3').forEach(function (m) {
      items.push({ level: 'amber', title: 'Email instruction needs review', detail: m.result });
    });
    Db.query('SELECT report_date, status FROM reports WHERE status IN (\'send_uncertain\', \'send_failed\') OR (status = \'sending\' AND created_at < $1)', [new Date(now.getTime() - 30 * 60000).toISOString()]).forEach(function (r) {
      items.push({ level: 'amber', title: 'Morning report ' + r.report_date + ' delivery uncertain', detail: 'Status ' + r.status + '. Not resent automatically to avoid a duplicate.' });
    });
    var lastRun = Db.one('SELECT started_at FROM scheduler_runs ORDER BY started_at DESC LIMIT 1');
    if (act.activated && lastRun && (now - new Date(lastRun.started_at)) / 60000 > 20) items.push({ level: 'red', title: 'Scheduler has not run for ' + Math.round((now - new Date(lastRun.started_at)) / 60000) + ' minutes', detail: 'Check the Apps Script trigger.' });
    items.sort(function (a, b) { return (a.level === 'red' ? 0 : 1) - (b.level === 'red' ? 0 : 1); });
    return items;
  }

  var LABELS = { alpaca: 'Alpaca Paper', alpaca_news: 'Alpaca news', sec_edgar: 'SEC EDGAR', federal_reserve: 'Federal Reserve', bls: 'BLS', gemini: 'Gemini', gmail: 'Gmail', neon: 'Neon' };
  function label(s) { return LABELS[s] || s; }

  function statusLine() {
    var broker = State.get('broker_state', null);
    var parts = [];
    if (broker && broker.verified_at) parts.push('Cash and positions last verified at ' + Ny.format(broker.verified_at) + (broker.status === 'verified' ? '' : ' (state now ' + broker.status + ')'));
    else parts.push('Cash and positions not yet verified with Alpaca');
    var gate = Gate.entries();
    if (gate.blocks.length) parts.push('new entries paused: ' + gate.blocks[0]);
    else if (gate.timing.length) parts.push('new entries waiting: ' + gate.timing[0]);
    else parts.push('new entries enabled');
    return { text: parts.join('; ') + '.', gate: gate };
  }

  function realizedTotals() {
    var today = Ny.parts(Util.now()).date;
    var r = Db.one('SELECT COALESCE(SUM(realized_pnl), 0) AS total, count(*)::int AS n FROM positions WHERE status = \'closed\'');
    // Realized today: sells filled today against each position's average entry.
    var t = Db.query('SELECT f.symbol, f.qty, f.price, p.avg_entry_price, f.filled_at FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id ' +
      'JOIN positions p ON p.id = i.position_id WHERE i.side = \'sell\' AND f.filled_at >= $1', [Ny.at(today, '00:00').toISOString()]);
    var bySym = {}, today$ = 0;
    t.forEach(function (f) { var v = (Number(f.price) - Number(f.avg_entry_price)) * Number(f.qty); today$ += v; bySym[f.symbol] = (bySym[f.symbol] || 0) + v; });
    return { total: Number(r.total), completed: r.n, today: today$, todayBySymbol: bySym };
  }

  function overview() {
    var p = Config.policy();
    var acct = Portfolio.latestAccount();
    var bp = Db.query('SELECT * FROM broker_positions ORDER BY market_value DESC');
    var real = realizedTotals();
    var unreal = bp.length ? bp.reduce(function (s, x) { return s + Number(x.unrealized_pl || 0); }, 0) : 0;
    var exposure = bp.reduce(function (s, x) { return s + Number(x.market_value || 0); }, 0);
    var contrib = {};
    bp.forEach(function (x) { contrib[x.symbol] = Number(x.unrealized_intraday_pl || 0); });
    Object.keys(real.todayBySymbol).forEach(function (s) { contrib[s] = (contrib[s] || 0) + real.todayBySymbol[s]; });
    var contributors = Object.keys(contrib).map(function (s) { return { symbol: s, pnl: Util.round(contrib[s]) }; })
      .sort(function (a, b) { return Math.abs(b.pnl) - Math.abs(a.pnl); }).slice(0, 6);
    var broker = State.get('broker_state', null);
    var news = Db.one('SELECT MAX(last_success_at) AS t FROM service_health WHERE service IN (\'sec_edgar\', \'federal_reserve\', \'bls\', \'alpaca_news\')');
    var act = activation();
    var start = startEquity();
    var sl = statusLine();
    var completed = real.completed;
    var obsStart = act.activated_at || null;
    var sessions = 0;
    if (obsStart) { var d = Ny.parts(obsStart).date, end = Ny.parts(Util.now()).date; while (d <= end) { if (MarketCalendar.isTradingDay(d)) sessions++; d = Ny.addDays(d, 1); } }
    var ms = MarketCalendar.marketState(Util.now());
    return {
      env: envLabel(), generated_at: Util.iso(Util.now()), generated_et: Ny.format(Util.now()),
      status_line: sl.text, attention: attention(),
      market: { label: ms.label, reason: ms.reason },
      kpis: {
        equity: acct ? Number(acct.equity) : null,
        last_close_equity: acct && acct.last_equity ? Number(acct.last_equity) : null,
        change_since_close: acct && acct.last_equity ? Util.round(Number(acct.equity) - Number(acct.last_equity)) : null,
        change_since_close_pct: acct && acct.last_equity ? Number(acct.equity) / Number(acct.last_equity) - 1 : null,
        realized_pnl_total: Util.round(real.total), realized_pnl_today: Util.round(real.today),
        unrealized_pnl: acct ? Util.round(unreal) : null,
        cash: acct ? Number(acct.cash) : null, open_exposure: acct ? Util.round(exposure) : null,
        start_equity: start, return_since_start: (acct && start) ? Number(acct.equity) / start - 1 : null,
        last_reconciled_at: broker && broker.verified_at ? broker.verified_at : null, broker_status: broker ? broker.status : 'unknown',
        last_news_check_at: news ? news.t : null
      },
      contributors: contributors,
      progress: { completed: completed, target: p.target_completed_trades, open: bp.length,
        observation: obsStart ? { from: obsStart, sessions: sessions } : null,
        note: completed + ' completed trade' + (completed === 1 ? '' : 's') + (obsStart ? ' over ' + sessions + ' trading session' + (sessions === 1 ? '' : 's') + ' since activation (' + Ny.format(obsStart) + ')' : ' (not activated)') +
          '. A short run is an observed outcome, not evidence of a durable trading edge.' },
      costs: costs(), equity_curve: equityCurve(), timeline: timeline(40), positions: openPositions(), trades: closedTrades(),
      learning: learningTable(), health: healthTable(), policy: policySummary(p), pause: State.get('operator_pause', { paused: false }),
      activation: act
    };
  }

  function costs() {
    var day = Ny.parts(Util.now()).date;
    var rows = Db.query('SELECT service, calls, errors, input_tokens, output_tokens, est_cost_usd, cost_basis FROM service_usage WHERE day = $1 ORDER BY service', [day]);
    var known = 0, unknown = [];
    rows.forEach(function (r) { if (r.est_cost_usd === null) unknown.push(r.service); else known += Number(r.est_cost_usd); });
    ['neon'].forEach(function (s) { if (unknown.indexOf(s) < 0) unknown.push(s); });
    return { day: day, rows: rows.map(function (r) { r.basis_text = (Health.COST_BASIS[r.service] || {}).text || ''; return r; }),
      known_total_usd: Util.round(known, 4), unknown_services: unknown,
      neon_basis: Health.COST_BASIS.neon.text, summary: Util.money(known) + ' estimated/verified' + (unknown.length ? ' + unknown (' + unknown.join(', ') + ')' : '') };
  }

  function equityCurve() {
    var rows = Db.query('SELECT taken_at, equity FROM account_snapshots ORDER BY taken_at ASC');
    var step = Math.max(1, Math.ceil(rows.length / 300));
    return rows.filter(function (_, i) { return i % step === 0 || i === rows.length - 1; }).map(function (r) { return { t: r.taken_at, equity: Number(r.equity) }; });
  }

  function timeline(limit) {
    var items = [];
    Db.query('SELECT d.id, d.idea_id, d.symbol, d.decided_at, d.outcome, d.reason, p.id AS position_id FROM decisions d LEFT JOIN positions p ON p.idea_id = d.idea_id ORDER BY d.decided_at DESC, d.id DESC LIMIT $1', [limit]).forEach(function (d) {
      items.push({ kind: 'decision', at: d.decided_at, symbol: d.symbol, outcome: d.outcome, text: d.reason, decision_id: d.id, position_id: d.outcome === 'buy' ? d.position_id : null });
    });
    Db.query('SELECT f.activity_id, f.symbol, f.side, f.qty, f.price, f.filled_at, i.position_id, i.purpose, i.status FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id ORDER BY f.filled_at DESC LIMIT $1', [limit]).forEach(function (f) {
      items.push({ kind: 'fill', at: f.filled_at, symbol: f.symbol, outcome: f.side, text: (f.side === 'buy' ? 'Bought ' : 'Sold ') + Number(f.qty) + ' ' + f.symbol + ' @ ' + Number(f.price) + ' (' + f.purpose + (f.status === 'partially_filled' ? ', partial' : '') + ')', position_id: f.position_id });
    });
    Db.query('SELECT p.id, p.symbol, p.closed_at, p.realized_pnl, p.exit_reason, l.prediction_result FROM positions p LEFT JOIN learning_updates l ON l.position_id = p.id WHERE p.status = \'closed\' ORDER BY p.closed_at DESC LIMIT $1', [limit]).forEach(function (p) {
      items.push({ kind: 'closed', at: p.closed_at, symbol: p.symbol, outcome: Number(p.realized_pnl) >= 0 ? 'gain' : 'loss', text: 'Closed ' + p.symbol + ' (' + (p.exit_reason || 'exit') + '): ' + Util.signedMoney(Number(p.realized_pnl)) + '; prediction ' + (p.prediction_result || 'pending'), position_id: p.id });
    });
    items.sort(function (a, b) { return new Date(b.at) - new Date(a.at); });
    return items.slice(0, limit);
  }

  function openPositions() {
    return Db.query('SELECT p.id, p.symbol, p.status, p.qty_filled, p.qty_exited, p.avg_entry_price, p.exit_deadline, p.exit_plan, p.prediction, p.first_fill_at, ' +
      'b.qty AS broker_qty, b.current_price, b.market_value, b.unrealized_pl, b.unrealized_intraday_pl, i.payload->>\'what_changed\' AS why ' +
      'FROM positions p JOIN ideas i ON i.id = p.idea_id LEFT JOIN broker_positions b ON b.symbol = p.symbol WHERE p.status IN (\'pending_entry\', \'open\', \'closing\') ORDER BY p.id').map(function (r) {
      var avg = Number(r.avg_entry_price);
      return { id: r.id, symbol: r.symbol, status: r.status, qty: r.broker_qty === null ? null : Number(r.broker_qty), avg_entry: avg || null,
        price: r.current_price === null ? null : Number(r.current_price), market_value: r.market_value === null ? null : Number(r.market_value),
        unrealized: r.unrealized_pl === null ? null : Number(r.unrealized_pl), today: r.unrealized_intraday_pl === null ? null : Number(r.unrealized_intraday_pl),
        why: r.why, prediction: r.prediction.statement, benchmark: r.prediction.benchmark,
        stop: avg ? Util.round(avg * (1 - r.exit_plan.stop_pct), 2) : null, target: avg ? Util.round(avg * (1 + r.exit_plan.target_pct), 2) : null,
        exit_deadline: r.exit_deadline, exit_deadline_et: Ny.format(r.exit_deadline) };
    });
  }

  function closedTrades() {
    return Db.query('SELECT p.id, p.symbol, p.qty_filled, p.avg_entry_price, p.avg_exit_price, p.realized_pnl, p.closed_at, p.exit_reason, p.first_fill_at, ' +
      'l.prediction_result, l.excess_return, l.benchmark, l.stock_return, l.benchmark_return FROM positions p LEFT JOIN learning_updates l ON l.position_id = p.id ' +
      'WHERE p.status = \'closed\' ORDER BY p.closed_at DESC').map(function (r) {
      return { id: r.id, symbol: r.symbol, qty: Number(r.qty_filled), entry: Number(r.avg_entry_price), exit: Number(r.avg_exit_price), pnl: Number(r.realized_pnl),
        made_money: Number(r.realized_pnl) > 0, prediction_result: r.prediction_result || 'pending', excess_return: r.excess_return === null ? null : Number(r.excess_return),
        stock_return: r.stock_return === null ? null : Number(r.stock_return), benchmark: r.benchmark, benchmark_return: r.benchmark_return === null ? null : Number(r.benchmark_return),
        exit_reason: r.exit_reason, opened_et: Ny.format(r.first_fill_at), closed_et: Ny.format(r.closed_at) };
    });
  }

  function learningTable() {
    return Db.query('SELECT * FROM signal_scores ORDER BY kind DESC, updated_at DESC').map(function (r) {
      var p = Config.policy();
      return { key: r.signal_key, kind: r.kind, successes: r.successes, scored: r.scored, unscored: r.unscored, score: Number(r.score),
        gated: r.kind === 'signal' && r.scored >= p.score_min_scored_for_gate && Number(r.score) < p.score_confirm_below };
    });
  }

  function healthTable() {
    var rows = Db.query('SELECT service, status, last_success_at, last_attempt_at, last_error FROM service_health ORDER BY service');
    var known = {};
    rows.forEach(function (r) { known[r.service] = 1; r.label = label(r.service); });
    ['alpaca', 'gemini', 'sec_edgar', 'federal_reserve', 'bls', 'alpaca_news', 'gmail'].forEach(function (s) {
      if (!known[s]) rows.push({ service: s, label: label(s), status: 'unknown', last_success_at: null, last_attempt_at: null, last_error: 'Not checked yet' });
    });
    return rows;
  }

  function policySummary(p) {
    return { version: p._version, effective_at: p._effective_at, settings: [
      ['Starting allocation ceiling', Util.pct(p.entry_pct_ceiling, 1) + ' of equity'], ['Single-stock cap', Util.pct(p.max_name_pct, 0) + ' (sized to ' + Util.pct(p.max_name_pct - p.name_headroom_pct, 0) + ')'],
      ['Minimum cash reserve', Util.pct(p.min_cash_reserve_pct, 0)], ['Per-trade risk', Util.pct(p.per_trade_risk_pct, 2) + ' of equity at stop × ' + p.gap_factor + ' gap factor'],
      ['Daily loss limit', Util.pct(p.daily_loss_limit_pct, 1) + ' vs prior close'], ['Event exposure cap', Util.pct(p.event_exposure_cap_pct, 0)],
      ['Default stop / target', Util.pct(p.default_stop_pct, 1) + ' / ' + Util.pct(p.default_target_pct, 1)], ['Holding limit', p.max_holding_sessions + ' sessions (entry day = 1)'],
      ['Max spread / quote age', p.max_spread_bps + ' bps / ' + p.max_quote_age_sec + ' s'], ['Chase limit', Math.round(p.max_chase_fraction * 100) + '% of expected move'],
      ['Signal gate', 'score < ' + Util.pct(p.score_confirm_below, 0) + ' after ' + p.score_min_scored_for_gate + ' scored → needs confirmation'],
      ['Pilot window', p.pilot_start_date + ' → ' + p.pilot_end_date + ' (entries stop ' + p.final_entry_cutoff_et + ' ET last day)'],
      ['Margin / shorting', 'Disabled']] };
  }

  /** Evidence panel for one position. */
  function trade(positionId) {
    var pos = Db.one('SELECT * FROM positions WHERE id = $1', [positionId]);
    if (!pos) return null;
    var idea = Db.one('SELECT * FROM ideas WHERE id = $1', [pos.idea_id]);
    var events = Events.clusterEvents(idea.cluster_key).map(function (e) {
      return { id: e.id, source: e.source, publisher: e.publisher, title: e.title, url: e.url, published_et: Ny.format(e.published_at), first_seen_et: Ny.format(e.first_seen_at), excerpt: Util.truncate(e.excerpt, 1200), official: e.is_official };
    });
    var cluster = Db.one('SELECT copies, publishers, event_type FROM event_clusters WHERE cluster_key = $1', [idea.cluster_key]);
    var decisions = Db.query('SELECT id, decided_at, outcome, reason, checks, sizing, quote, price_at_publication, price_at_decision FROM decisions WHERE idea_id = $1 ORDER BY decided_at, id', [idea.id]);
    var intents = Db.query('SELECT client_order_id, purpose, side, qty, order_type, limit_price, decision_price, status, broker_status, filled_qty, filled_avg_price, created_at, submitted_at, reason, last_error FROM order_intents WHERE position_id = $1 ORDER BY id', [positionId]);
    var fills = Db.query('SELECT f.activity_id, f.side, f.qty, f.price, f.filled_at, i.client_order_id, i.decision_price FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id WHERE i.position_id = $1 ORDER BY f.filled_at', [positionId]);
    var learn = Db.one('SELECT * FROM learning_updates WHERE position_id = $1', [positionId]);
    var buy = decisions.filter(function (d) { return d.outcome === 'buy'; })[0];
    var entryIntent = intents.filter(function (i) { return i.purpose === 'entry'; })[0];
    var slip = null;
    if (buy && buy.price_at_decision && pos.avg_entry_price) {
      var diff = Number(pos.avg_entry_price) - Number(buy.price_at_decision);
      slip = { decision_price: Number(buy.price_at_decision), avg_fill: Number(pos.avg_entry_price), diff: Util.round(diff, 4), bps: Util.round(diff / Number(buy.price_at_decision) * 10000, 1),
        dollars: Util.round(diff * Number(pos.qty_filled), 2), note: 'Positive = paid more than the ask observed at decision time.' };
    } else slip = { missing: true, note: 'Decision price or fill price unavailable; slippage not computed.' };
    var exitSlip = null;
    var exitIntents = intents.filter(function (i) { return i.purpose !== 'entry' && i.decision_price; });
    if (exitIntents.length && pos.avg_exit_price) {
      var ed = Number(pos.avg_exit_price) - Number(exitIntents[0].decision_price);
      exitSlip = { decision_price: Number(exitIntents[0].decision_price), avg_fill: Number(pos.avg_exit_price), diff: Util.round(ed, 4), dollars: Util.round(ed * Number(pos.qty_exited), 2) };
    }
    return {
      env: envLabel(), position: {
        id: pos.id, symbol: pos.symbol, status: pos.status, qty_filled: Number(pos.qty_filled), qty_exited: Number(pos.qty_exited),
        avg_entry: pos.avg_entry_price === null ? null : Number(pos.avg_entry_price), avg_exit: pos.avg_exit_price === null ? null : Number(pos.avg_exit_price),
        realized_pnl: pos.realized_pnl === null ? null : Number(pos.realized_pnl), exit_reason: pos.exit_reason, exit_detail: pos.exit_detail,
        opened_et: Ny.format(pos.first_fill_at), closed_et: pos.closed_at ? Ny.format(pos.closed_at) : null, exit_plan: pos.exit_plan, prediction: pos.prediction,
        exit_deadline_et: Ny.format(pos.exit_deadline), theme_key: pos.theme_key
      },
      events: events, cluster: cluster,
      original_rationale: { recorded_at: idea.created_at, recorded_et: Ny.format(idea.created_at), model: idea.model, prompt_version: idea.prompt_version, payload: idea.payload, validation: idea.validation, signal_key: idea.signal_key },
      decisions: decisions.map(function (d) { d.decided_et = Ny.format(d.decided_at); return d; }),
      orders: intents.map(function (i) { i.created_et = Ny.format(i.created_at); i.submitted_et = i.submitted_at ? Ny.format(i.submitted_at) : null; return i; }),
      fills: fills.map(function (f) { f.filled_et = Ny.format(f.filled_at); return f; }),
      slippage: slip, exit_slippage: exitSlip, entry_order: entryIntent ? entryIntent.client_order_id : null,
      outcome: pos.status === 'closed' ? { made_money: Number(pos.realized_pnl) > 0, realized_pnl: Number(pos.realized_pnl),
        prediction: learn ? learn.prediction_result : 'pending' } : null,
      learning: learn
    };
  }

  function decision(decisionId) {
    var d = Db.one('SELECT * FROM decisions WHERE id = $1', [decisionId]);
    if (!d) return null;
    var idea = d.idea_id ? Db.one('SELECT * FROM ideas WHERE id = $1', [d.idea_id]) : null;
    var events = idea ? Events.clusterEvents(idea.cluster_key).map(function (e) {
      return { publisher: e.publisher, title: e.title, url: e.url, published_et: Ny.format(e.published_at), first_seen_et: Ny.format(e.first_seen_at), excerpt: Util.truncate(e.excerpt, 800) };
    }) : [];
    var pos = idea ? Db.one('SELECT id FROM positions WHERE idea_id = $1', [idea.id]) : null;
    d.decided_et = Ny.format(d.decided_at);
    return { env: envLabel(), decision: d, idea: idea ? { symbol: idea.symbol, status: idea.status, payload: idea.payload, validation: idea.validation, signal_key: idea.signal_key, recorded_et: Ny.format(idea.created_at) } : null,
      events: events, position_id: pos ? pos.id : null };
  }

  function latestMaterialChange() {
    var f = Db.one('SELECT p.symbol, p.status, p.realized_pnl, p.exit_reason, p.closed_at, i.payload->>\'what_changed\' AS why, p.first_fill_at FROM positions p JOIN ideas i ON i.id = p.idea_id ' +
      'WHERE p.first_fill_at IS NOT NULL ORDER BY GREATEST(p.first_fill_at, COALESCE(p.closed_at, p.first_fill_at)) DESC LIMIT 1');
    if (!f) return 'No trades yet. The system is collecting evidence; quiet periods are expected when evidence is weak.';
    if (f.status === 'closed' && f.closed_at && f.closed_at >= f.first_fill_at) {
      return 'Closed ' + f.symbol + ' at ' + Ny.format(f.closed_at) + ' (' + (f.exit_reason || 'exit') + ') for ' + Util.signedMoney(Number(f.realized_pnl)) + '. It was bought because: ' + f.why;
    }
    return 'Bought ' + f.symbol + ' at ' + Ny.format(f.first_fill_at) + ' because: ' + f.why;
  }

  function owner() {
    var o = overview();
    return { env: o.env, generated_et: o.generated_et, status_line: o.status_line,
      equity: o.kpis.equity, change_since_close: o.kpis.change_since_close, change_since_close_pct: o.kpis.change_since_close_pct,
      return_since_start: o.kpis.return_since_start, start_equity: o.kpis.start_equity, cash: o.kpis.cash, realized: o.kpis.realized_pnl_total, unrealized: o.kpis.unrealized_pnl,
      progress: o.progress, latest_change: latestMaterialChange(), equity_curve: o.equity_curve,
      problems: o.attention.filter(function (a) { return a.level === 'red'; }).map(function (a) { return a.title; }) };
  }

  function family(familyId) {
    var alloc = Db.one('SELECT family_id, label, share_pct, effective_at, source FROM family_allocations WHERE family_id = $1 AND effective_at <= $2 ORDER BY effective_at DESC, id DESC LIMIT 1', [familyId, Util.iso(Util.now())]);
    var acct = Portfolio.latestAccount();
    var start = startEquity();
    var base = { env: envLabel(), family_id: familyId, generated_et: Ny.format(Util.now()) };
    if (!alloc) { base.configured = false; base.message = 'Allocation not configured yet. Anchorline has not been given this family\'s ownership share, so no value is shown.'; return base; }
    var share = Number(alloc.share_pct) / 100;
    base.configured = true;
    base.label = alloc.label; base.share_pct = Number(alloc.share_pct); base.allocation_effective_et = Ny.format(alloc.effective_at);
    base.value = acct ? Util.round(Number(acct.equity) * share) : null;
    base.change_since_close = acct && acct.last_equity ? Util.round((Number(acct.equity) - Number(acct.last_equity)) * share) : null;
    base.return_since_start = acct && start ? Number(acct.equity) / start - 1 : null;
    base.as_of_et = acct ? Ny.format(acct.taken_at) : null;
    base.note = 'Your share is ' + alloc.share_pct + '% of the pooled pilot portfolio. Figures are pro-rata; individual trades are not attributed to families.';
    return base;
  }

  return { overview: overview, trade: trade, decision: decision, owner: owner, family: family, attention: attention, statusLine: statusLine, envLabel: envLabel, latestMaterialChange: latestMaterialChange };
})();
