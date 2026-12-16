/**
 * Portfolio state, the system-wide entry gate, and position sizing.
 * Sizing only ever shrinks from the 5% ceiling; nothing here reads past P&L
 * to make a trade bigger.
 */
var Portfolio = (function () {
  function latestAccount() {
    return Db.one('SELECT * FROM account_snapshots ORDER BY taken_at DESC LIMIT 1');
  }

  /** Exposure by symbol and theme, including outstanding buy orders. */
  function exposure() {
    var acct = latestAccount();
    var bp = Db.query('SELECT symbol, qty, market_value, current_price FROM broker_positions');
    var bySymbol = {};
    bp.forEach(function (p) { bySymbol[p.symbol] = { market_value: Number(p.market_value) || 0, pending_buy: 0, qty: Number(p.qty) }; });
    var pend = Db.query(
      'SELECT symbol, qty, filled_qty, limit_price, decision_price FROM order_intents ' +
      'WHERE side = \'buy\' AND status IN (\'intended\', \'submitting\', \'accepted\', \'partially_filled\', \'unknown\')');
    var pendingTotal = 0;
    pend.forEach(function (o) {
      var px = Number(o.limit_price || o.decision_price) || 0;
      var amt = Math.max(0, Number(o.qty) - Number(o.filled_qty || 0)) * px;
      bySymbol[o.symbol] = bySymbol[o.symbol] || { market_value: 0, pending_buy: 0, qty: 0 };
      bySymbol[o.symbol].pending_buy += amt;
      pendingTotal += amt;
    });
    var themes = {};
    Db.query('SELECT symbol, theme_key FROM positions WHERE status IN (\'pending_entry\', \'open\', \'closing\')').forEach(function (p) {
      var e = bySymbol[p.symbol] || { market_value: 0, pending_buy: 0 };
      themes[p.theme_key] = themes[p.theme_key] || { total: 0, symbols: [] };
      themes[p.theme_key].total += e.market_value + e.pending_buy;
      themes[p.theme_key].symbols.push(p.symbol);
    });
    return { account: acct, bySymbol: bySymbol, pendingBuyTotal: pendingTotal, themes: themes };
  }

  return { latestAccount: latestAccount, exposure: exposure };
})();

var Gate = (function () {
  /** Daily loss check. Breach pauses NEW entries only; exits keep running. */
  function evaluateDailyLoss() {
    var p = Config.policy();
    var acct = Portfolio.latestAccount();
    var today = Ny.parts(Util.now()).date;
    var current = State.get('daily_loss_pause', null);
    if (current && current.date !== today) { State.set('daily_loss_pause', null); current = null; }
    if (!acct || !acct.last_equity) return { breached: !!current, state: current, detail: 'No reconciled equity yet' };
    var change = Number(acct.equity) - Number(acct.last_equity);
    var limit = -p.daily_loss_limit_pct * Number(acct.last_equity);
    if (!current && change <= limit) {
      current = {
        date: today, at: Util.iso(Util.now()),
        reason: 'Daily loss limit reached: equity ' + Util.money(acct.equity) + ' is ' + Util.signedMoney(change) +
          ' vs prior close ' + Util.money(acct.last_equity) + ' (limit ' + Util.pct(p.daily_loss_limit_pct) + ' = ' + Util.money(-limit) + ').',
        resume: 'New entries resume automatically at the next session open (' + MarketCalendar.nextTradingDay(today) +
          ' 09:40 ET) once a fresh Alpaca reconciliation succeeds. Exits and reconciliation continue meanwhile. The limit is not loosened to resume.'
      };
      State.set('daily_loss_pause', current);
      State.audit('system', 'daily_loss_pause', current);
    }
    return { breached: !!current, state: current, change: change, limit: limit };
  }

  /**
   * Whether NEW entries may be considered right now. Returns blocking reasons
   * (system-wide) separately from timing reasons (market hours), because the
   * former pause the pilot while the latter just mean "wait".
   */
  function entries(opts) {
    opts = opts || {};
    var p = Config.policy();
    var now = Util.now();
    var blocks = [], timing = [];
    var env = Config.appEnv();
    var act = State.get('activation', null);
    if (!act || !act.activated) blocks.push('Autonomous paper trading is not activated (setup is non-trading by default)');
    else if (new Date(act.activated_at) > now) blocks.push('Activation time is in the future');
    var finalCutoff = Ny.at(p.pilot_end_date, p.final_entry_cutoff_et);
    var nyDate = Ny.parts(now).date;
    if (nyDate < p.pilot_start_date) blocks.push('Before the pilot window (' + p.pilot_start_date + ')');
    if (now >= finalCutoff) blocks.push('Pilot entries are closed (final-day cutoff ' + Ny.format(finalCutoff) + ')');
    var op = State.get('operator_pause', null);
    if (op && op.paused) blocks.push('Operator paused new entries' + (op.by ? ' (' + op.by + ')' : '') + (op.reason ? ': ' + op.reason : ''));
    var dl = State.get('daily_loss_pause', null);
    if (dl && dl.date === nyDate) blocks.push(dl.reason);
    var broker = State.get('broker_state', null);
    if (!broker || broker.status !== 'verified') blocks.push('Broker state is not verified: ' + ((broker && broker.reason) || 'no reconciliation yet'));
    else if ((now - new Date(broker.verified_at)) / 60000 > p.reconciliation_max_age_min) blocks.push('Last Alpaca reconciliation is older than ' + p.reconciliation_max_age_min + ' minutes');
    var g = Health.get('gemini');
    if (g && (g.status === 'unavailable' || g.status === 'not_configured')) blocks.push('Gemini is ' + g.status + '; AI-driven entries are stopped');
    var ms = MarketCalendar.marketState(now);
    if (!ms.open) timing.push(ms.reason);
    else {
      var mins = Ny.parts(now).minutes;
      var closeMins = Ny.parts(ms.session.close).minutes;
      var winEnd = Math.min(Ny.hmToMinutes(p.entry_window_end_et), closeMins - 45);
      if (mins < Ny.hmToMinutes(p.entry_window_start_et)) timing.push('Inside the opening window; entries start ' + p.entry_window_start_et + ' ET');
      if (mins >= winEnd) timing.push('Too close to the close for a new entry');
    }
    var openCount = Db.one('SELECT count(*)::int AS n FROM positions WHERE status IN (\'pending_entry\', \'open\', \'closing\')').n;
    if (openCount >= p.max_open_positions) timing.push('Maximum open positions (' + p.max_open_positions + ') reached');
    // Broad market direction, read once per run while the market is open. A red day shrinks or
    // pauses NEW buys only; exits, stops and holdings are not affected. Missing data never blocks.
    var mkt = null, marketLevel = 'unknown';
    if (ms.open) {
      mkt = MarketData.dayMove(p.market_proxy);
      if (mkt) {
        marketLevel = mkt.pct <= -p.market_pause_drop_pct ? 'paused' : (mkt.pct <= -p.market_halfsize_drop_pct ? 'half' : 'normal');
        if (marketLevel === 'paused') blocks.push('The S&P 500 is down ' + Util.pct(-mkt.pct, 2) + ' today (pause at −' + Util.pct(p.market_pause_drop_pct, 1) + '); new buys resume when it recovers');
      }
      State.set('market_gate', { level: marketLevel, pct: mkt ? mkt.pct : null, price: mkt ? mkt.price : null, prev_close: mkt ? mkt.prev_close : null, at: Util.iso(now), date: nyDate }, 'system');
    }
    return { ok: blocks.length === 0 && timing.length === 0, blocks: blocks, timing: timing, env: env, market: ms, marketMove: mkt, marketLevel: marketLevel };
  }

  return { entries: entries, evaluateDailyLoss: evaluateDailyLoss };
})();

var Risk = (function () {
  /**
   * Size a new long position. Every component is reported so the evidence
   * panel can show which constraint bound the size.
   */
  function size(symbol, entryPrice, stopPct, themeKey, policy, expo, adv) {
    var acct = expo.account;
    var equity = Number(acct.equity), cash = Number(acct.cash);
    var nmbp = acct.non_marginable_bp !== null && acct.non_marginable_bp !== undefined ? Number(acct.non_marginable_bp) : cash;
    var sym = expo.bySymbol[symbol] || { market_value: 0, pending_buy: 0 };
    var theme = expo.themes[themeKey] || { total: 0, symbols: [] };
    var lossFrac = stopPct * policy.gap_factor;
    var c = {
      ceiling: policy.entry_pct_ceiling * equity,
      risk_budget: (policy.per_trade_risk_pct * equity) / lossFrac,
      name_cap: (policy.max_name_pct - policy.name_headroom_pct) * equity - sym.market_value - sym.pending_buy,
      cash: Math.min(cash, nmbp) - policy.min_cash_reserve_pct * equity - expo.pendingBuyTotal,
      event_cap: policy.event_exposure_cap_pct * equity - theme.total
    };
    if (adv) c.liquidity = policy.liquidity_max_adv_fraction * adv;
    var binding = null, notional = Infinity;
    Object.keys(c).forEach(function (k) { if (c[k] < notional) { notional = c[k]; binding = k; } });
    var notes = [];
    if (!adv) notes.push('Average dollar volume unavailable; liquidity cap not applied (marked missing).');
    notional = Math.max(0, notional);
    var shares = Math.floor(notional / entryPrice);
    var finalNotional = shares * entryPrice;
    return {
      shares: shares, notional: Util.round(finalNotional), binding: binding,
      components: Object.keys(c).reduce(function (o, k) { o[k] = Util.round(c[k]); return o; }, {}),
      est_loss_if_wrong: Util.round(finalNotional * lossFrac),
      est_loss_basis: 'stop ' + Util.pct(stopPct, 1) + ' × gap factor ' + policy.gap_factor + ' (an exit order cannot guarantee its fill price)',
      theme: { key: themeKey, existing: Util.round(theme.total), symbols: theme.symbols, after: Util.round(theme.total + finalNotional), cap: Util.round(policy.event_exposure_cap_pct * equity) },
      equity: equity, notes: notes
    };
  }
  return { size: size };
})();
