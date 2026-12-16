/**
 * Configuration, policy and secrets.
 *
 * Secrets live ONLY in Apps Script Script Properties (Project Settings →
 * Script Properties). They are read here, on the server, and never returned
 * to the browser, written to the database, or logged.
 */
var Config = (function () {
  // Hard-coded: the only broker host this application will ever call.
  // There is deliberately no setting that points it at a live-money endpoint.
  var ALPACA_TRADING_BASE = 'https://paper-api.alpaca.markets';
  var ALPACA_DATA_BASE = 'https://data.alpaca.markets';

  var SECRET_NAMES = ['ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'DATABASE_URL', 'GEMINI_API_KEY'];

  /** Proposed pilot defaults. Every value is documented in docs/RISK_POLICY.md. */
  var DEFAULT_POLICY = {
    pilot_start_date: '2026-12-14',
    pilot_end_date: '2026-12-18',
    target_completed_trades: 20,
    final_entry_cutoff_et: '13:00',     // last-day: no new entries after this
    final_exit_start_et: '14:30',       // last-day: begin closing everything
    entry_window_start_et: '09:40',     // avoid the opening auction noise
    entry_window_end_et: '15:15',
    time_exit_et: '15:30',              // day-3 forced exit time (count entry day as day 1)
    max_holding_sessions: 3,

    entry_pct_ceiling: 0.05,            // proposed starting allocation ceiling, not an order size
    max_name_pct: 0.10,                 // assignment rule: no stock > 10% of equity
    name_headroom_pct: 0.01,            // size to 9% so price drift does not breach 10%
    min_cash_reserve_pct: 0.10,
    per_trade_risk_pct: 0.005,          // max estimated loss if thesis fails: 0.5% of equity
    gap_factor: 1.5,                    // assume exits can fill 50% worse than the stop
    default_stop_pct: 0.03,
    min_stop_pct: 0.015,
    max_stop_pct: 0.06,
    default_target_pct: 0.04,
    event_exposure_cap_pct: 0.10,       // combined exposure to one economic event
    daily_loss_limit_pct: 0.02,         // vs Alpaca last_equity (prior close)
    max_open_positions: 10,
    min_order_usd: 500,
    liquidity_max_adv_fraction: 0.01,   // order ≤ 1% of 20-day average dollar volume

    max_event_age_hours: 20,            // allows overnight news to be traded at the open
    max_quote_age_sec: 120,
    max_spread_bps: 25,
    max_chase_fraction: 0.5,            // wait if ≥50% of expected move already happened
    max_against_fraction: 0.5,          // wait if the price moved AGAINST the idea by ≥50% of the expected move since publication
    analyst_notes_need_official: true,  // an analyst rating or price-target change is not enough on its own
    price_baseline_size_factor: 0.5,
    market_proxy: 'SPY',                // the S&P 500, through the fund that tracks it
    market_halfsize_drop_pct: 0.01,     // S&P 500 down this much on the day: new buys at half size
    market_pause_drop_pct: 0.02,        // down this much: no new buys (re-checked every run; exits unaffected)    // first-time announcement with no stated prior state: the pre-news price is the baseline, at this fraction of normal size (0 turns it off)
    min_model_confidence: 0.55,         // a filter only; never sufficient on its own
    entry_limit_offset_bps: 10,
    entry_order_ttl_min: 15,
    unknown_order_grace_min: 10,
    reconciliation_max_age_min: 10,

    score_prior_successes: 2,
    score_prior_total: 4,
    score_min_scored_for_gate: 3,
    score_confirm_below: 0.40,

    report_lead_minutes: 45,
    report_recipient: 'squad_1@pg27.mesaschool.co',
    authorized_instruction_sender: 'squad_1@pg27.mesaschool.co',

    // Fallback chain, best first. Names checked against this key's model list on 2026-12-15.
    gemini_models: ['gemini-3.5-flash', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest'],
    interpret_budget_sec: 150,
    gemini_usd_per_mtok_in: 0.30,       // estimate basis; edit to your billing plan
    gemini_usd_per_mtok_out: 2.50,
    max_interpretations_per_cycle: 6
  };

  /** Keys Karthik may change by email, with hard bounds. */
  var EMAIL_MUTABLE = {
    entry_pct_ceiling: { min: 0.005, max: 0.08, kind: 'pct' },
    max_name_pct: { min: 0.02, max: 0.10, kind: 'pct' },
    min_cash_reserve_pct: { min: 0.05, max: 0.60, kind: 'pct' },
    per_trade_risk_pct: { min: 0.001, max: 0.01, kind: 'pct' },
    daily_loss_limit_pct: { min: 0.005, max: 0.05, kind: 'pct' },
    event_exposure_cap_pct: { min: 0.02, max: 0.20, kind: 'pct' },
    default_stop_pct: { min: 0.01, max: 0.08, kind: 'pct' },
    default_target_pct: { min: 0.01, max: 0.15, kind: 'pct' },
    max_spread_bps: { min: 5, max: 100, kind: 'number' },
    price_baseline_size_factor: { min: 0, max: 0.5, kind: 'number' },
    market_halfsize_drop_pct: { min: 0.003, max: 0.05, kind: 'pct' },
    max_against_fraction: { min: 0.1, max: 0.5, kind: 'number' },
    market_pause_drop_pct: { min: 0.005, max: 0.08, kind: 'pct' },
    max_open_positions: { min: 1, max: 15, kind: 'int' },
    report_lead_minutes: { min: 15, max: 120, kind: 'int' },
    min_model_confidence: { min: 0.5, max: 0.95, kind: 'number' }
  };

  /**
   * Initial watchlist: 30 liquid large caps across 9 sectors, chosen because
   * (a) tight spreads make 5-minute paper execution realistic, (b) each has
   * frequent 8-K activity, and (c) the set gives both directions of macro
   * exposure (rate-sensitive banks/utilities, consumer demand, energy, health).
   * CIKs are re-verified against SEC company_tickers.json by the setup check.
   */
  var WATCHLIST = [
    ['AAPL', 'Apple', 'Technology', '320193', 'XLK'],
    ['MSFT', 'Microsoft', 'Technology', '789019', 'XLK'],
    ['NVDA', 'NVIDIA', 'Technology', '1045810', 'XLK'],
    ['AMD', 'Advanced Micro Devices', 'Technology', '2488', 'XLK'],
    ['CRM', 'Salesforce', 'Technology', '1108524', 'XLK'],
    ['GOOGL', 'Alphabet', 'Communication', '1652044', 'XLC'],
    ['META', 'Meta Platforms', 'Communication', '1326801', 'XLC'],
    ['AMZN', 'Amazon', 'ConsumerDiscretionary', '1018724', 'XLY'],
    ['HD', 'Home Depot', 'ConsumerDiscretionary', '354950', 'XLY'],
    ['MCD', "McDonald's", 'ConsumerDiscretionary', '63908', 'XLY'],
    ['TSLA', 'Tesla', 'ConsumerDiscretionary', '1318605', 'XLY'],
    ['WMT', 'Walmart', 'ConsumerStaples', '104169', 'XLP'],
    ['COST', 'Costco', 'ConsumerStaples', '909832', 'XLP'],
    ['PG', 'Procter & Gamble', 'ConsumerStaples', '80424', 'XLP'],
    ['KO', 'Coca-Cola', 'ConsumerStaples', '21344', 'XLP'],
    ['JPM', 'JPMorgan Chase', 'Financials', '19617', 'XLF'],
    ['BAC', 'Bank of America', 'Financials', '70858', 'XLF'],
    ['WFC', 'Wells Fargo', 'Financials', '72971', 'XLF'],
    ['GS', 'Goldman Sachs', 'Financials', '886982', 'XLF'],
    ['XOM', 'Exxon Mobil', 'Energy', '2115436', 'XLE'], // ExxonMobil Holdings Corp, successor issuer since Jul 2026 (was 34088)
    ['CVX', 'Chevron', 'Energy', '93410', 'XLE'],
    ['UNH', 'UnitedHealth', 'HealthCare', '731766', 'XLV'],
    ['JNJ', 'Johnson & Johnson', 'HealthCare', '200406', 'XLV'],
    ['LLY', 'Eli Lilly', 'HealthCare', '59478', 'XLV'],
    ['PFE', 'Pfizer', 'HealthCare', '78003', 'XLV'],
    ['CAT', 'Caterpillar', 'Industrials', '18230', 'XLI'],
    ['GE', 'GE Aerospace', 'Industrials', '40545', 'XLI'],
    ['UPS', 'United Parcel Service', 'Industrials', '1090727', 'XLI'],
    ['NEE', 'NextEra Energy', 'Utilities', '753308', 'XLU'],
    ['DUK', 'Duke Energy', 'Utilities', '1326160', 'XLU']
  ];

  /**
   * Economy → company exposure map. A macro event can only support a trade
   * in a sector listed here; the model cannot invent a new link.
   */
  var MACRO_EXPOSURE = {
    fed_rates: ['Financials', 'Utilities', 'ConsumerDiscretionary', 'Technology'],
    employment: ['ConsumerDiscretionary', 'ConsumerStaples', 'Financials', 'Industrials'],
    inflation: ['ConsumerStaples', 'ConsumerDiscretionary', 'Financials', 'Utilities', 'Energy'],
    energy: ['Energy', 'Industrials', 'Utilities'],
    industry: ['Industrials', 'Technology', 'HealthCare', 'Energy'],
    trade_policy: ['Industrials', 'Technology', 'ConsumerDiscretionary'],
    growth: ['Industrials', 'Financials', 'ConsumerDiscretionary', 'Technology'],
    consumer_demand: ['ConsumerDiscretionary', 'ConsumerStaples']
  };

  /**
   * Names a watchlist company uses as the issuer of its own press release, besides its
   * watchlist name. Used to tell a company's own release from one that merely mentions it.
   */
  var ISSUER_ALIASES = {
    AMD: ['AMD'], GOOGL: ['Google'], HD: ['The Home Depot'], COST: ['Costco Wholesale'],
    PG: ['P&G', 'Procter and Gamble'], KO: ['The Coca-Cola Company'], JPM: ['JPMorgan', 'J.P. Morgan', 'JPMorganChase'],
    GS: ['The Goldman Sachs Group'], XOM: ['ExxonMobil', 'Exxon'], UNH: ['UnitedHealth Group'], LLY: ['Eli Lilly and Company'],
    JNJ: ['J&J', 'Johnson and Johnson'], UPS: ['UPS'], GE: ['GE Aerospace'], MCD: ['McDonalds']
  };

  function props() { return PropertiesService.getScriptProperties(); }

  function secret(name) {
    if (SECRET_NAMES.indexOf(name) < 0 && name !== 'DASHBOARD_LINK_SECRET') throw new Error('Unknown secret ' + name);
    var v = props().getProperty(name);
    if (!v || /^REPLACE_|^<|placeholder/i.test(v)) return null;
    return v;
  }

  function hasSecret(name) { return !!secret(name); }

  function setting(name, fallback) {
    var v = props().getProperty(name);
    return (v === null || v === undefined || v === '') ? fallback : v;
  }

  /** 'paper' (Neon + Alpaca Paper) or 'demo' (local fixture harness). */
  function appEnv() {
    var env = setting('APP_ENV', 'paper');
    if (env !== 'paper' && env !== 'demo') throw new Error('APP_ENV must be paper or demo');
    return env;
  }

  /** 'test' (default): reports go to TEST_MAIL_TO or are only stored. 'live': assessment address. */
  function mailMode() { return setting('MAIL_MODE', 'test') === 'live' ? 'live' : 'test'; }

  function secUserAgent() { return setting('SEC_USER_AGENT', ''); }

  var cachedPolicy = null;

  /** Active policy = defaults overlaid with the latest policy version in Neon. */
  function policy() {
    if (cachedPolicy) return cachedPolicy;
    var row = Db.one('SELECT version, settings, effective_at FROM policy_versions WHERE effective_at <= $1 ORDER BY version DESC LIMIT 1', [Util.iso(Util.now())]);
    var p = {};
    Object.keys(DEFAULT_POLICY).forEach(function (k) { p[k] = DEFAULT_POLICY[k]; });
    if (row) Object.keys(row.settings || {}).forEach(function (k) { if (k in DEFAULT_POLICY) p[k] = row.settings[k]; });
    p._version = row ? row.version : 0;
    p._effective_at = row ? row.effective_at : null;
    cachedPolicy = p;
    return p;
  }

  function resetCache() { cachedPolicy = null; }

  function watchlistMap() {
    var rows = Db.query('SELECT symbol, name, sector, cik, benchmark, active FROM watchlist WHERE active ORDER BY symbol');
    var m = {};
    rows.forEach(function (r) { m[r.symbol] = r; });
    return m;
  }

  return {
    ALPACA_TRADING_BASE: ALPACA_TRADING_BASE,
    ALPACA_DATA_BASE: ALPACA_DATA_BASE,
    SECRET_NAMES: SECRET_NAMES,
    DEFAULT_POLICY: DEFAULT_POLICY,
    EMAIL_MUTABLE: EMAIL_MUTABLE,
    WATCHLIST: WATCHLIST,
    MACRO_EXPOSURE: MACRO_EXPOSURE, ISSUER_ALIASES: ISSUER_ALIASES,
    secret: secret, hasSecret: hasSecret, setting: setting, appEnv: appEnv, mailMode: mailMode,
    secUserAgent: secUserAgent, policy: policy, resetCache: resetCache, watchlistMap: watchlistMap
  };
})();
