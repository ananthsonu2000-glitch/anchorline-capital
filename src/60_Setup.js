/**
 * Operator functions, run from the Apps Script editor (Run ▸ function).
 * Setup is NON-TRADING by default: nothing trades until activatePaperTrading()
 * succeeds, and that requires a passing read-only connectivity check.
 */
var Setup = (function () {
  function migrate(env) {
    var applied = [];
    Migrations.list().forEach(function (m) {
      var exists = null;
      try { exists = Db.one('SELECT version FROM schema_migrations WHERE version = $1', [m.version]); } catch (e) { exists = null; }
      if (exists) return;
      m.sql.replace(/^\s*--.*$/gm, '').split(/;\s*(?:\n|$)/).map(function (s) { return s.trim(); }).filter(String).forEach(function (stmt) { Db.query(stmt); });
      Db.query('INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [m.version]);
      applied.push(m.version);
    });
    var meta = Db.one('SELECT environment FROM deployment_meta WHERE id = 1');
    if (!meta) Db.query('INSERT INTO deployment_meta (id, environment) VALUES (1, $1)', [env]);
    else if (meta.environment !== env) throw new Error('This database belongs to the ' + meta.environment + ' environment; refusing to reuse it for ' + env);
    Config.WATCHLIST.forEach(function (w) {
      Db.query('INSERT INTO watchlist (symbol, name, sector, cik, benchmark) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (symbol) DO UPDATE SET cik = EXCLUDED.cik', w); // the code's CIKs are authoritative
    });
    Db.query('INSERT INTO policy_versions (version, settings, changes, source, effective_at) VALUES (1, \'{}\'::jsonb, \'[]\'::jsonb, \'default\', $1) ON CONFLICT DO NOTHING', [Util.iso(Util.now())]);
    if (!State.get('activation', null)) State.set('activation', { activated: false, note: 'Non-trading by default' });
    if (!State.get('operator_pause', null)) State.set('operator_pause', { paused: false });
    return { applied: applied, environment: env };
  }

  function check(name, fn) {
    var t0 = Date.now();
    try { var r = fn(); return { name: name, ok: r.ok !== false, detail: r.detail || r, ms: Date.now() - t0 }; }
    catch (e) { return { name: name, ok: false, detail: Util.errMessage(e), ms: Date.now() - t0 }; }
  }

  /** Read-only checks. Places no orders and changes no broker settings. */
  function connectivity() {
    var results = [];
    results.push(check('secrets_present', function () {
      var missing = Config.SECRET_NAMES.filter(function (n) { return !Config.hasSecret(n); });
      return { ok: missing.length === 0, detail: missing.length ? 'Missing: ' + missing.join(', ') : 'All four secrets present (values not shown)' };
    }));
    results.push(check('neon_sql_over_https', function () { var s = Db.smokeTest(); return { ok: s.ok, detail: 'SELECT 1 ok in ' + s.ms + ' ms; ' + s.version }; }));
    results.push(check('neon_environment', function () { var env = Cycle.envGuard(); return { ok: true, detail: 'Database environment = ' + env }; }));
    var acct = null;
    results.push(check('alpaca_paper_account', function () {
      acct = Alpaca.account();
      var paper = /^PA/i.test(String(acct.account_number || ''));
      return { ok: paper && acct.status === 'ACTIVE' && !acct.trading_blocked, detail: 'host paper-api.alpaca.markets; account …' + String(acct.account_number).slice(-4) + ' status ' + acct.status +
        '; paper=' + paper + '; equity ' + acct.equity + '; cash ' + acct.cash + '; shorting_enabled=' + acct.shorting_enabled + '; multiplier ' + acct.multiplier };
    }));
    results.push(check('alpaca_account_safety', function () {
      var c = Alpaca.accountConfig();
      var ok = c.no_shorting === true && String(c.max_margin_multiplier) === '1';
      return { ok: ok, detail: 'no_shorting=' + c.no_shorting + ', max_margin_multiplier=' + c.max_margin_multiplier + (ok ? '' : ' → run applySafeAccountSettings()') };
    }));
    results.push(check('alpaca_clock_calendar', function () { var c = Alpaca.clock(); var cal = MarketCalendar.refreshFromBroker(); return { ok: true, detail: 'is_open=' + c.is_open + ', next_open ' + c.next_open + '; calendar ' + cal.source }; }));
    results.push(check('alpaca_quote', function () { var q = MarketData.quote('AAPL'); return { ok: q.ok, detail: q.ok ? 'AAPL bid ' + q.bid + ' ask ' + q.ask + ', age ' + q.age_sec + 's (IEX feed)' : q.reason + ' (normal outside market hours; entries wait for a usable quote)' }; }));
    results.push(check('alpaca_news_entitlement', function () {
      var n = Alpaca.news(['AAPL', 'MSFT', 'NVDA'], new Date(Util.now().getTime() - 3 * 86400000).toISOString(), 5);
      var items = n.news || [];
      var newest = items.length ? items[items.length - 1].created_at : null;
      var ageH = newest ? Math.round((Util.now() - new Date(newest)) / 360000) / 10 : null;
      return { ok: items.length > 0, detail: items.length + ' items in last 3 days; newest ' + (newest || 'none') + (ageH !== null ? ' (' + ageH + 'h old)' : '') };
    }));
    results.push(check('gemini_model', function () { return Gemini.ping(); }));
    results.push(check('sec_edgar', function () {
      var ua = Config.secUserAgent();
      if (!/@/.test(ua)) return { ok: false, detail: 'Set SEC_USER_AGENT to "Your Name your.email@example.com"' };
      var resp = Relay.fetch('https://www.sec.gov/files/company_tickers.json', { 'User-Agent': ua });
      if (resp.getResponseCode() !== 200) {
        // The filings reader uses data.sec.gov, so probe it too: the two hosts can answer differently.
        var sub = Relay.fetch('https://data.sec.gov/submissions/CIK0000320193.json', { 'User-Agent': ua });
        return { ok: false, detail: 'company_tickers.json HTTP ' + resp.getResponseCode() + '; data.sec.gov submissions HTTP ' + sub.getResponseCode() +
          (sub.getResponseCode() === 200 ? ' (filings feed works; only the CIK cross-check is skipped)' : ' (SEC filings unavailable; other sources continue)') + (Relay.applies('https://data.sec.gov/') ? ' [via relay ' + Relay.url() + ']' : ' [direct]') };
      }
      var map = {};
      var j = JSON.parse(resp.getContentText());
      Object.keys(j).forEach(function (k) { map[j[k].ticker] = String(j[k].cik_str); });
      var mismatches = [];
      Db.query('SELECT symbol, cik FROM watchlist').forEach(function (w) {
        // The SEC's ticker list is authoritative (e.g. XOM moved to a successor issuer in 2026).
        if (map[w.symbol] && map[w.symbol] !== String(w.cik)) { mismatches.push(w.symbol + ' ' + w.cik + '→' + map[w.symbol]); Db.query('UPDATE watchlist SET cik = $2 WHERE symbol = $1', [w.symbol, map[w.symbol]]); }
      });
      return { ok: true, detail: (Relay.applies('https://www.sec.gov/') ? 'Via Vercel relay. ' : '') + 'CIKs verified' + (mismatches.length ? '; updated from the SEC list: ' + mismatches.join(', ') : '') };
    }));
    results.push(check('federal_reserve_rss', function () {
      var r = UrlFetchApp.fetch('https://www.federalreserve.gov/feeds/press_all.xml', { muteHttpExceptions: true });
      var items = Sources._parseRss(r.getContentText());
      return { ok: r.getResponseCode() === 200 && items.length > 0, detail: 'HTTP ' + r.getResponseCode() + ', ' + items.length + ' items, newest ' + (items[0] ? items[0].pubDate : 'n/a') };
    }));
    results.push(check('bls_rss', function () {
      var r = Relay.fetch('https://www.bls.gov/feed/bls_latest.rss', { 'User-Agent': Config.secUserAgent() || 'Anchorline pilot' });
      return { ok: r.getResponseCode() === 200, detail: 'HTTP ' + r.getResponseCode() + (Relay.applies('https://www.bls.gov/') ? ' via relay' : ' direct') + (r.getResponseCode() === 200 ? '' : ' — BLS will show as unavailable; other sources continue') };
    }));
    [['business_wire', 'https://feed.businesswire.com/rss/home/?rss=G1QFDERJXkJeEFtRXw=='], ['pr_newswire', 'https://www.prnewswire.com/rss/news-releases-list.rss'],
     ['eia', 'https://www.eia.gov/rss/press_rss.xml'], ['bea', 'https://apps.bea.gov/rss/rss.xml'], ['census', 'https://www.census.gov/economic-indicators/indicator.xml']].forEach(function (f) {
      results.push(check(f[0] + '_feed', function () {
        var hdr = { 'User-Agent': Config.secUserAgent() || 'Anchorline pilot', 'Accept': 'application/rss+xml, application/xml, text/xml, */*;q=0.1' };
        var d = UrlFetchApp.fetch(f[1], { muteHttpExceptions: true, headers: hdr, followRedirects: true });
        var code = d.getResponseCode(), via = 'direct', body = d.getContentText();
        if ((code === 403 || code === 429) && Relay.canFallback(f[1])) { var r = Relay.fetch(f[1], hdr, true); code = r.getResponseCode(); body = r.getContentText(); via = 'via relay (direct was HTTP ' + d.getResponseCode() + ')'; }
        var items = code === 200 ? Sources._parseRss(body) : [];
        return { ok: code === 200 && items.length > 0, detail: 'HTTP ' + code + ' ' + via + ', ' + items.length + ' items' + (code === 200 ? '' : '; starts: ' + Util.truncate(Util.stripHtml(body), 120)) };
      }));
    });
    results.push(check('gmail', function () {
      return { ok: true, detail: 'Authorized as ' + Session.getEffectiveUser().getEmail() + '; remaining daily sends ' + MailApp.getRemainingDailyQuota() + '; MAIL_MODE=' + Config.mailMode() };
    }));
    var critical = ['secrets_present', 'neon_sql_over_https', 'neon_environment', 'alpaca_paper_account', 'alpaca_account_safety', 'gemini_model'];
    var passed = results.filter(function (r) { return critical.indexOf(r.name) >= 0; }).every(function (r) { return r.ok; });
    var out = { at: Util.iso(Util.now()), critical_passed: passed, results: results, start_equity: acct ? Number(acct.equity) : null };
    try { State.set('connectivity_check', out, Session.getEffectiveUser().getEmail()); } catch (e) { /* DB may be the failing piece */ }
    return out;
  }

  return { migrate: migrate, connectivity: connectivity };
})();

// ---------------- Editor-run functions ----------------
//
// Apps Script lets the web app's client call ANY public top-level function via
// google.script.run. Every operator function therefore starts with
// requireOperator_(): it runs only when the active user IS the script owner
// (running it from the editor). Web visitors — anonymous, link-token holders or
// other domain users — are refused. Names ending in "_" are not callable from
// the client at all.

function requireOperator_() {
  var active = '', effective = '';
  try { active = Session.getActiveUser().getEmail() || ''; } catch (e) { active = ''; }
  try { effective = Session.getEffectiveUser().getEmail() || ''; } catch (e2) { effective = ''; }
  if (!active || active.toLowerCase() !== effective.toLowerCase()) {
    throw new Error('Operator functions can only be run by the script owner from the Apps Script editor.');
  }
}

function setupDatabase() {
  requireOperator_();
  var r = Setup.migrate(Config.appEnv());
  console.log('Migrations applied: ' + (r.applied.join(', ') || 'none (already current)') + '; environment ' + r.environment);
  return r;
}

function runConnectivityChecks() {
  requireOperator_();
  var r = Setup.connectivity();
  r.results.forEach(function (x) { console.log((x.ok ? 'PASS ' : 'FAIL ') + x.name + ' — ' + Util.redact(typeof x.detail === 'string' ? x.detail : JSON.stringify(x.detail))); });
  console.log(r.critical_passed ? 'Critical checks passed. You may run activatePaperTrading().' : 'Critical checks failed. Do not activate.');
  return r;
}

/** Changes Alpaca PAPER account settings: disable shorting and margin. Run deliberately. */
function applySafeAccountSettings() {
  requireOperator_();
  var r = Alpaca.setAccountConfig({ no_shorting: true, max_margin_multiplier: '1' });
  State.audit(Session.getEffectiveUser().getEmail(), 'apply_safe_account_settings', { no_shorting: r.no_shorting, max_margin_multiplier: r.max_margin_multiplier });
  console.log('no_shorting=' + r.no_shorting + ', max_margin_multiplier=' + r.max_margin_multiplier);
}

function installTrigger() {
  requireOperator_();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'runCycle') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('runCycle').timeBased().everyMinutes(5).create();
  console.log('Installed one 5-minute trigger for runCycle.');
}

/** Deliberate activation. Records the ACTUAL activation time; never backdated. */
function activatePaperTrading() {
  requireOperator_();
  if (Config.appEnv() !== 'paper') throw new Error('Activation is only for APP_ENV=paper');
  var cur = State.get('activation', {}) || {};
  if (cur.activated) { console.log('Already active since ' + Ny.format(cur.activated_at)); return cur; }
  var chk = State.get('connectivity_check', null);
  if (!chk || !chk.critical_passed) throw new Error('Run runConnectivityChecks() first; critical checks must pass.');
  if ((Util.now() - new Date(chk.at)) / 3600000 > 12) throw new Error('Connectivity check is older than 12 hours; run it again.');
  var hasTrigger = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'runCycle'; });
  if (!hasTrigger) throw new Error('Run installTrigger() first.');
  var acct = Alpaca.account();
  var v = { activated: true, activated_at: Util.iso(Util.now()), by: Session.getEffectiveUser().getEmail(), start_equity: Number(acct.equity),
    account_suffix: String(acct.account_number).slice(-4), mail_mode: Config.mailMode() };
  State.set('activation', v, v.by);
  State.audit(v.by, 'activate_paper_trading', v);
  console.log('Autonomous PAPER trading activated at ' + Ny.format(v.activated_at) + ' (start equity ' + v.start_equity + ').');
  return v;
}

/** Stops new entries permanently until re-activated. Reconciliation, exits and reports continue. */
function deactivatePaperTrading() {
  requireOperator_();
  var cur = State.get('activation', {}) || {};
  cur.activated = false; cur.deactivated_at = Util.iso(Util.now());
  State.set('activation', cur, Session.getEffectiveUser().getEmail());
  console.log('New entries deactivated; exits and reconciliation continue.');
}

function addDashboardUser(email, role, familyId) {
  requireOperator_();
  Db.query('INSERT INTO dashboard_users (email, role, family_id, active) VALUES (lower($1), $2, $3, true) ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, family_id = EXCLUDED.family_id, active = true',
    [email, role, familyId || null]);
  console.log('Authorized ' + email + ' as ' + role + (familyId ? ' (' + familyId + ')' : ''));
}

function removeDashboardUser(email) { requireOperator_(); Db.query('UPDATE dashboard_users SET active = false WHERE lower(email) = lower($1)', [email]); }

function setFamilyAllocation(familyId, label, sharePct) {
  requireOperator_();
  Db.query('INSERT INTO family_allocations (family_id, label, share_pct, effective_at, source) VALUES ($1,$2,$3,$4,\'operator\')', [familyId, label, sharePct, Util.iso(Util.now())]);
  console.log('Family ' + familyId + ' share set to ' + sharePct + '%');
}

/** Signed, expiring dashboard link for an authorized user outside your Workspace domain. */
function createDashboardLink(email, days) {
  requireOperator_();
  var u = Db.one('SELECT role FROM dashboard_users WHERE lower(email) = lower($1) AND active', [email]);
  if (!u) throw new Error('Add the user first with addDashboardUser()');
  var url = ScriptApp.getService().getUrl() + '?k=' + Auth.makeToken(email, days || 7);
  console.log('Link for ' + email + ' (' + u.role + ', ' + (days || 7) + ' days): ' + url);
  return url;
}

function sendTestReportNow() {
  requireOperator_();
  var r = Reports.build(Ny.parts(Util.now()).date);
  var to = Config.setting('TEST_MAIL_TO', '');
  if (!to) throw new Error('Set TEST_MAIL_TO in Script Properties');
  GmailApp.sendEmail(to, '[PREVIEW] ' + r.subject, r.text, { htmlBody: r.html, name: 'Anchorline Capital (preview)' });
  console.log('Test report sent to TEST_MAIL_TO.');
}

/**
 * Zero-argument access setup for the editor's Run button. Reads Script Properties:
 *   DASHBOARD_USERS     email:role[:FAMILY-ID], separated by commas or new lines
 *                       roles: investment_head | owner | family
 *                       e.g. karthik@x.com:investment_head, owner@x.com:owner, fam@x.com:family:FAMILY-01
 *   FAMILY_ALLOCATIONS  FAMILY-ID:percent:label, separated by commas or new lines
 *                       e.g. FAMILY-01:7.5:Representative family
 * Users not listed are deactivated. A changed allocation becomes a new dated row (history kept).
 */
function syncDashboardAccess() {
  requireOperator_();
  var split = function (s) { return String(s || '').split(/[,\n]/).map(function (x) { return x.trim(); }).filter(String); };
  var wanted = {}, out = [];
  split(Config.setting('DASHBOARD_USERS', '')).forEach(function (entry) {
    var p = entry.split(':').map(function (x) { return x.trim(); });
    var email = (p[0] || '').toLowerCase(), role = p[1], fam = p[2] || null;
    if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('DASHBOARD_USERS: bad email in "' + entry + '"');
    if (['investment_head', 'owner', 'family'].indexOf(role) < 0) throw new Error('DASHBOARD_USERS: role must be investment_head, owner or family in "' + entry + '"');
    if (role === 'family' && !fam) throw new Error('DASHBOARD_USERS: a family user needs a family id, e.g. ' + email + ':family:FAMILY-01');
    Db.query('INSERT INTO dashboard_users (email, role, family_id, active) VALUES ($1, $2, $3, true) ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, family_id = EXCLUDED.family_id, active = true',
      [email, role, role === 'family' ? fam : null]);
    wanted[email] = true;
    out.push(email + ' → ' + role + (role === 'family' ? ' (' + fam + ')' : ''));
  });
  Db.query('SELECT email FROM dashboard_users WHERE active').forEach(function (u) {
    if (!wanted[u.email]) { Db.query('UPDATE dashboard_users SET active = false WHERE email = $1', [u.email]); out.push(u.email + ' → deactivated'); }
  });
  split(Config.setting('FAMILY_ALLOCATIONS', '')).forEach(function (entry) {
    var p = entry.split(':');
    var id = (p[0] || '').trim(), pct = Number(p[1]), label = p.slice(2).join(':').trim() || id;
    if (!id || !(pct > 0 && pct <= 100)) throw new Error('FAMILY_ALLOCATIONS: expected FAMILY-ID:percent:label in "' + entry + '"');
    var cur = Db.one('SELECT share_pct, label FROM family_allocations WHERE family_id = $1 ORDER BY effective_at DESC, id DESC LIMIT 1', [id]);
    if (!cur || Number(cur.share_pct) !== pct || cur.label !== label) {
      Db.query('INSERT INTO family_allocations (family_id, label, share_pct, effective_at, source) VALUES ($1,$2,$3,$4,\'operator\')', [id, label, pct, Util.iso(Util.now())]);
      out.push(id + ' share → ' + pct + '% (' + label + ')');
    }
  });
  State.audit(Session.getEffectiveUser().getEmail(), 'sync_dashboard_access', { changes: out });
  console.log(out.length ? out.join('\n') : 'No changes.');
  return out;
}

/** Logs a signed, expiring link (LINK_DAYS, default 7) for every active dashboard user. Send each person only their own link. */
function createDashboardLinks() {
  requireOperator_();
  var days = Number(Config.setting('LINK_DAYS', '7')) || 7;
  var base = ScriptApp.getService().getUrl();
  var users = Db.query('SELECT email, role, family_id FROM dashboard_users WHERE active ORDER BY role, email');
  users.forEach(function (u) {
    console.log(u.email + ' (' + u.role + (u.family_id ? ' ' + u.family_id : '') + ', ' + days + ' days): ' + base + '?k=' + Auth.makeToken(u.email, days));
  });
  console.log('Evaluator demo (fixture data, no login): ' + base + '?view=demo');
  return users.length;
}

/**
 * Re-reads stories from the last max_event_age_hours that were judged on
 * incomplete text or failed, and re-queues them for the normal model + code
 * checks on the next 5-minute run. Places no orders itself.
 */
function reviewMissedStories() {
  requireOperator_();
  var r = Sources.reviewMissed();
  console.log('Checked ' + r.checked + ' stories since ' + r.window_start + ': ' + r.requeued + ' re-queued (' + r.refreshed + ' with fuller text), ' + r.unchanged + ' unchanged.');
  r.items.forEach(function (x) { console.log(' - ' + x); });
  console.log('The next scheduler runs will re-evaluate them; results appear on the dashboard under Decisions.');
  return r;
}

/** Re-opens today's ideas that were skipped only for lacking a quoted prior state, when the news is a first-time announcement. Places no orders itself. */
function reopenBaselineSkips() {
  requireOperator_();
  var r = Decision.reopenBaselineSkips();
  console.log('Checked ' + r.checked + ' skipped ideas; re-opened ' + r.reopened.length + ': ' + (r.reopened.join(', ') || 'none') + '. The next run re-checks them.');
  return r;
}

/** Read-only: logs each service's stored status and last error (already redacted when stored). */
function showServiceHealth() {
  Db.query('SELECT service, status, last_success_at, last_attempt_at, last_error FROM service_health ORDER BY service').forEach(function (h) {
    Logger.log(h.service + ' | ' + h.status + ' | ok ' + (h.last_success_at || '-') + ' | tried ' + (h.last_attempt_at || '-') + ' | ' + (h.last_error || ''));
  });
  Db.query("SELECT status, count(*)::int AS n FROM event_clusters GROUP BY status ORDER BY status").forEach(function (r) { Logger.log('clusters ' + r.status + ': ' + r.n); });
}

/** Read-only: lists the Gemini models this key can generate with, and the active fallback chain. */
function probeGeminiModels() {
  requireOperator_();
  var cand = ['gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.5-flash',
    'gemini-flash-latest', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-pro-latest', 'gemini-3.1-pro-preview'];
  // One model per batch so a slow model cannot hide the others' results; each line is logged as it finishes.
  cand.forEach(function (m) {
    var t0 = Date.now(), r;
    try { r = Gemini.probe([m])[0]; console.log(m + ' -> HTTP ' + r.code + ' in ' + (Date.now() - t0) + ' ms'); }
    catch (e) { console.log(m + ' -> failed after ' + (Date.now() - t0) + ' ms: ' + String(e).slice(0, 80)); }
  });
}

/** Re-measures the benchmark for every closed position and corrects any learning verdict that changes. Places no orders. */
function rescoreClosedPositions() {
  requireOperator_();
  Db.query('SELECT position_id FROM learning_updates ORDER BY position_id').forEach(function (r) {
    var res = Learning.rescore(Number(r.position_id));
    console.log('position ' + r.position_id + ': ' + JSON.stringify(res));
  });
}

/** Logs the benchmark bars used for one closed position's learning verdict. Read-only. */
function showBenchmarkBars() {
  requireOperator_();
  Db.query('SELECT id, symbol, first_fill_at, last_exit_fill_at, prediction FROM positions WHERE status = \'closed\' ORDER BY id').forEach(function (p) {
    var b = p.prediction && p.prediction.benchmark;
    [p.first_fill_at, p.last_exit_fill_at].forEach(function (at) {
      var end = new Date(at), res = Alpaca.bars(b, '1Min', new Date(end.getTime() - 2 * 3600 * 1000).toISOString(), end.toISOString(), 10000);
      var bars = (res && res.bars) || [];
      console.log(p.symbol + ' ' + b + ' at ' + Util.iso(at) + ': ' + bars.length + ' bars; last ' + JSON.stringify(bars.slice(-3)) + '; next_page ' + (res && res.next_page_token ? 'yes' : 'no'));
    });
  });
}

function showGeminiModels() {
  Logger.log('Active fallback chain: ' + Gemini.chain().join(' → '));
  Logger.log('Models this key can call generateContent on:\n' + Gemini.listModels().join('\n'));
  Logger.log(Gemini.ping().detail);
}

/**
 * Read-only: for every position closed by its stop, how the stop compared with the stock's normal
 * daily movement, whether the exit came from an overnight gap, and what the price did afterwards.
 * Places no orders and writes nothing.
 */
function reviewStops() {
  requireOperator_();
  var now = Util.now();
  Db.query('SELECT id, symbol, avg_entry_price, avg_exit_price, first_fill_at, last_exit_fill_at, exit_reason, exit_plan AS plan FROM positions WHERE status = \'closed\' ORDER BY id').forEach(function (p) {
    var sym = p.symbol, entry = Number(p.avg_entry_price), exit = Number(p.avg_exit_price);
    var exitAt = new Date(p.last_exit_fill_at), entryAt = new Date(p.first_fill_at);
    var daily = (Alpaca.bars(sym, '1Day', new Date(entryAt.getTime() - 40 * 86400000).toISOString(), now.toISOString(), 60) || {}).bars || [];
    var exitDay = Ny.parts(exitAt).date, entryDay = Ny.parts(entryAt).date;
    var before = daily.filter(function (b) { return Ny.parts(new Date(b.t)).date < entryDay; }).slice(-20);
    var rng = before.length ? before.reduce(function (s, b) { return s + (b.h - b.l) / b.c; }, 0) / before.length : null;
    var moves = before.slice(1).map(function (b, i) { return Math.abs(b.c / before[i].c - 1); });
    var cc = moves.length ? moves.reduce(function (s, x) { return s + x; }, 0) / moves.length : null;
    var prev = daily.filter(function (b) { return Ny.parts(new Date(b.t)).date < exitDay; }).pop();
    var day = daily.filter(function (b) { return Ny.parts(new Date(b.t)).date === exitDay; })[0];
    var after = (Alpaca.bars(sym, '1Min', exitAt.toISOString(), now.toISOString(), 10000) || {}).bars || [];
    var hi = after.length ? Math.max.apply(null, after.map(function (b) { return b.h; })) : null;
    var last = after.length ? after[after.length - 1].c : null;
    var plan = p.plan || {};
    console.log([sym, p.exit_reason, 'entry ' + entry, 'exit ' + exit + ' (' + Util.pct(exit / entry - 1, 2) + ')', 'stop ' + Util.pct(-(plan.stop_pct || 0), 1),
      'avg daily range ' + Util.pct(rng, 2), 'avg close-to-close ' + Util.pct(cc, 2),
      'prev close ' + (prev ? prev.c : 'n/a') + ', exit-day open ' + (day ? day.o : 'n/a') + (prev && day ? ' (gap ' + Util.pct(day.o / prev.c - 1, 2) + ')' : ''),
      'since exit high ' + hi + ' (' + (hi ? Util.pct(hi / entry - 1, 2) + ' vs entry' : 'n/a') + '), last ' + last + ' (' + (last ? Util.pct(last / entry - 1, 2) + ' vs entry' : 'n/a') + ')'].join(' | '));
  });
}
