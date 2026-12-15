/**
 * US equity exchange calendar (America/New_York).
 *
 * Source of truth at runtime: Alpaca GET /v2/calendar (includes holidays and
 * early closes), cached in system_state 'market_calendar'. The static NYSE
 * table below is the fallback if that call fails, and is what tests use.
 */
var MarketCalendar = (function () {
  var HOLIDAYS = {
    '2026-01-01': 1, '2026-01-19': 1, '2026-02-16': 1, '2026-04-03': 1, '2026-05-25': 1,
    '2026-06-19': 1, '2026-07-03': 1, '2026-09-07': 1, '2026-11-26': 1, '2026-12-25': 1,
    '2027-01-01': 1, '2027-01-18': 1, '2027-02-15': 1, '2027-03-26': 1
  };
  var EARLY_CLOSE = { '2026-11-27': '13:00', '2026-12-24': '13:00' };

  var override = null; // { 'YYYY-MM-DD': {open:'09:30', close:'16:00'} } from Alpaca

  function loadOverride() {
    if (override !== null) return override;
    override = {};
    try {
      var cached = State.get('market_calendar', null);
      if (cached && cached.days) override = cached.days;
    } catch (e) { override = {}; }
    return override;
  }

  /** Refresh from Alpaca once per day; failures keep the static fallback. */
  function refreshFromBroker() {
    var today = Ny.parts(Util.now()).date;
    var cached = State.get('market_calendar', null);
    if (cached && cached.fetched_for === today) return { source: 'cache' };
    var days = Alpaca.calendar(Ny.addDays(today, -10), Ny.addDays(today, 20));
    var map = {};
    days.forEach(function (d) { map[d.date] = { open: d.open, close: d.close }; });
    State.set('market_calendar', { fetched_for: today, days: map });
    override = map;
    return { source: 'alpaca', days: days.length };
  }

  function session(dateStr) {
    var ov = loadOverride();
    var keys = Object.keys(ov);
    if (keys.length) {
      var inRange = keys.some(function (k) { return k <= dateStr; }) && keys.some(function (k) { return k >= dateStr; });
      if (inRange) {
        var d = ov[dateStr];
        if (!d) return null;
        return { date: dateStr, open: Ny.at(dateStr, d.open), close: Ny.at(dateStr, d.close), early: d.close !== '16:00', source: 'alpaca' };
      }
    }
    var p = dateStr.split('-').map(Number);
    var dow = new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
    if (dow === 0 || dow === 6 || HOLIDAYS[dateStr]) return null;
    var close = EARLY_CLOSE[dateStr] || '16:00';
    return { date: dateStr, open: Ny.at(dateStr, '09:30'), close: Ny.at(dateStr, close), early: close !== '16:00', source: 'static' };
  }

  function isTradingDay(dateStr) { return !!session(dateStr); }

  function nextTradingDay(dateStr) {
    var d = dateStr;
    for (var i = 0; i < 15; i++) { d = Ny.addDays(d, 1); if (isTradingDay(d)) return d; }
    throw new Error('No trading day found after ' + dateStr);
  }

  function previousTradingDay(dateStr) {
    var d = dateStr;
    for (var i = 0; i < 15; i++) { d = Ny.addDays(d, -1); if (isTradingDay(d)) return d; }
    throw new Error('No trading day found before ' + dateStr);
  }

  /** The Nth session counting the entry session as session 1. */
  function nthSession(entryDate, n) {
    var d = entryDate;
    if (!isTradingDay(d)) d = nextTradingDay(d);
    for (var i = 1; i < n; i++) d = nextTradingDay(d);
    return d;
  }

  /** Market state at an instant. */
  function marketState(at) {
    var p = Ny.parts(at);
    var s = session(p.date);
    if (!s) return { open: false, label: 'market_closed', reason: 'Not a trading day (' + p.date + ')', session: null, date: p.date };
    var t = new Date(at).getTime();
    if (t < s.open.getTime()) return { open: false, label: 'pre_market', reason: 'Before the 09:30 ET open', session: s, date: p.date };
    if (t >= s.close.getTime()) return { open: false, label: 'market_closed', reason: 'After the ' + Ny.formatTime(s.close) + ' close', session: s, date: p.date };
    return { open: true, label: 'open', reason: 'Regular session', session: s, date: p.date };
  }

  return {
    session: session, isTradingDay: isTradingDay, nextTradingDay: nextTradingDay, previousTradingDay: previousTradingDay,
    nthSession: nthSession, marketState: marketState, refreshFromBroker: refreshFromBroker,
    _reset: function () { override = null; }
  };
})();

/** Service health and daily usage/cost accounting. */
var Health = (function () {
  // Cost basis per service. 'verified_zero' means the service has no usage
  // charge for this pilot's usage pattern; 'estimate' and 'unknown' are shown as such.
  var COST_BASIS = {
    alpaca: { kind: 'verified_zero', text: 'Alpaca Paper trading and its free market-data tier have no usage charge.' },
    sec_edgar: { kind: 'verified_zero', text: 'SEC EDGAR is a free public service (fair-access limit 10 req/s).' },
    federal_reserve: { kind: 'verified_zero', text: 'Federal Reserve RSS feeds are free public feeds.' },
    bls: { kind: 'verified_zero', text: 'BLS RSS feeds are free public feeds.' },
    alpaca_news: { kind: 'verified_zero', text: 'Alpaca news on the paper/free data plan has no usage charge.' },
    gemini: { kind: 'estimate', text: 'Tokens × configured USD/1M-token rates (policy gemini_usd_per_mtok_*). Free-tier usage may be $0; not verified against billing.' },
    neon: { kind: 'unknown', text: 'Neon compute is billed by plan; $0 only if the project stays within the free plan. Not visible to the app.' },
    apps_script: { kind: 'verified_zero', text: 'Apps Script triggers and Gmail sends are included in the Google account (quota-limited, no charge).' },
    gmail: { kind: 'verified_zero', text: 'Gmail sends through Apps Script are quota-limited, no charge.' }
  };

  function record(service, status, error, details) {
    var at = Util.iso(Util.now());
    try {
      Db.query(
        'INSERT INTO service_health (service, status, last_success_at, last_attempt_at, last_error, details) ' +
        'VALUES ($1, $2, CASE WHEN $2 = \'ok\' THEN $3::timestamptz ELSE NULL END, $3, $4, $5::jsonb) ' +
        'ON CONFLICT (service) DO UPDATE SET status = EXCLUDED.status, last_attempt_at = EXCLUDED.last_attempt_at, ' +
        'last_success_at = CASE WHEN EXCLUDED.status = \'ok\' THEN EXCLUDED.last_attempt_at ELSE service_health.last_success_at END, ' +
        'last_error = EXCLUDED.last_error, details = EXCLUDED.details',
        [service, status, at, error ? Util.truncate(Util.redact(error), 400) : null, JSON.stringify(details || {})]);
    } catch (e) { console.log('health record failed: ' + Util.errMessage(e)); }
  }

  function get(service) {
    return Db.one('SELECT * FROM service_health WHERE service = $1', [service]);
  }

  function all() { return Db.query('SELECT * FROM service_health ORDER BY service'); }

  function usage(service, opts) {
    opts = opts || {};
    var day = Ny.parts(Util.now()).date;
    var basis = COST_BASIS[service] || { kind: 'unknown', text: 'No cost basis recorded.' };
    var cost = null;
    if (basis.kind === 'verified_zero') cost = 0;
    if (service === 'gemini') {
      var p = Config.policy();
      cost = ((opts.input_tokens || 0) * p.gemini_usd_per_mtok_in + (opts.output_tokens || 0) * p.gemini_usd_per_mtok_out) / 1e6;
    }
    try {
      Db.query(
        'INSERT INTO service_usage (day, service, calls, errors, input_tokens, output_tokens, est_cost_usd, cost_basis) ' +
        'VALUES ($1, $2, 1, $3, $4, $5, $6, $7) ON CONFLICT (day, service) DO UPDATE SET ' +
        'calls = service_usage.calls + 1, errors = service_usage.errors + EXCLUDED.errors, ' +
        'input_tokens = service_usage.input_tokens + EXCLUDED.input_tokens, output_tokens = service_usage.output_tokens + EXCLUDED.output_tokens, ' +
        'est_cost_usd = CASE WHEN EXCLUDED.est_cost_usd IS NULL OR service_usage.est_cost_usd IS NULL THEN NULL ELSE service_usage.est_cost_usd + EXCLUDED.est_cost_usd END',
        [day, service, opts.error ? 1 : 0, opts.input_tokens || 0, opts.output_tokens || 0, cost, basis.kind]);
    } catch (e) { console.log('usage record failed: ' + Util.errMessage(e)); }
  }

  return { record: record, get: get, all: all, usage: usage, COST_BASIS: COST_BASIS };
})();
