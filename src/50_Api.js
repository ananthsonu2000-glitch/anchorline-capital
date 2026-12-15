/**
 * Dashboard web app (Apps Script HTML Service) and its server API.
 *
 * Access is enforced here, on the server. Each api_* call resolves the caller:
 *   1. Session.getActiveUser().getEmail()  (works when the web app is deployed
 *      "Execute as: Me" + "Anyone within <your Workspace domain>"), or
 *   2. a signed, expiring link token (?k=…) created by createDashboardLink()
 *      for evaluators outside the domain; HMAC key DASHBOARD_LINK_SECRET.
 * The resolved email must be an active row in dashboard_users. A family user
 * only ever receives that family's pro-rata numbers.
 *
 * ?view=demo serves a static, clearly labelled fixture snapshot (no database
 * access at all), so evaluators can explore without credentials.
 */
var Auth = (function () {
  function b64url(s) { return Utilities.base64EncodeWebSafe(s).replace(/=+$/, ''); }
  function unb64url(s) { return Utilities.newBlob(Utilities.base64DecodeWebSafe(s + '==='.slice((s.length + 3) % 4))).getDataAsString(); }

  function makeToken(email, days) {
    var key = Config.secret('DASHBOARD_LINK_SECRET');
    if (!key) throw new Error('Set DASHBOARD_LINK_SECRET in Script Properties first (any long random string)');
    var payload = email.toLowerCase() + '|' + (Util.now().getTime() + (days || 7) * 86400000);
    return b64url(payload) + '.' + Util.hmacHex(payload, key).slice(0, 32);
  }

  function verifyToken(token) {
    if (!token || token.indexOf('.') < 0) return null;
    var key = Config.secret('DASHBOARD_LINK_SECRET');
    if (!key) return null;
    var parts = token.split('.');
    var payload;
    try { payload = unb64url(parts[0]); } catch (e) { return null; }
    var expected = Util.hmacHex(payload, key).slice(0, 32);
    if (expected !== parts[1]) return null;
    var f = payload.split('|');
    if (Number(f[1]) < Util.now().getTime()) return null;
    return f[0];
  }

  function resolve(token, demoRole) {
    if (Config.appEnv() === 'demo') {
      // Fixture demo only: role switching is allowed and clearly labelled.
      var role = ['investment_head', 'owner', 'family'].indexOf(demoRole) >= 0 ? demoRole : 'investment_head';
      return { email: 'demo@fixture.invalid', role: role, family_id: role === 'family' ? 'FAMILY-DEMO' : null, demo: true, via: 'demo' };
    }
    var email = '';
    try { email = Session.getActiveUser().getEmail() || ''; } catch (e) { email = ''; }
    var via = 'google';
    if (!email) { email = verifyToken(token) || ''; via = 'link'; }
    if (!email) return { role: null, reason: 'Not signed in. Open the dashboard with your Google Workspace account or a signed link.' };
    var u = Db.one('SELECT email, role, family_id FROM dashboard_users WHERE lower(email) = lower($1) AND active', [email]);
    if (!u) return { role: null, reason: 'This account is not authorized for the Anchorline dashboard.' };
    return { email: u.email, role: u.role, family_id: u.family_id, demo: false, via: via };
  }

  return { resolve: resolve, makeToken: makeToken, verifyToken: verifyToken };
})();

function doGet(e) {
  var params = (e && e.parameter) || {};
  var t = HtmlService.createTemplateFromFile('Dashboard');
  var boot = { mode: 'live', token: params.k || null };
  if (params.view === 'demo') boot = { mode: 'static_demo', snapshot: DemoSnapshot.get() };
  t.bootstrap = JSON.stringify(boot).replace(/</g, '\\u003c');
  return t.evaluate().setTitle('Anchorline Capital').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function apiGuard_(token, demoRole, allowed) {
  var who = Auth.resolve(token, demoRole);
  if (!who.role) return { error: 'not_authorized', message: who.reason };
  if (allowed && allowed.indexOf(who.role) < 0) return { error: 'forbidden', message: 'Your role (' + who.role + ') cannot open this view.' };
  return { who: who };
}

function api_session(token, demoRole) {
  var g = apiGuard_(token, demoRole);
  if (g.error) return g;
  return { role: g.who.role, family_id: g.who.family_id, demo: g.who.demo, email: g.who.demo ? null : g.who.email, env: Views.envLabel(),
    views: g.who.role === 'investment_head' ? ['head', 'family', 'owner'] : (g.who.role === 'owner' ? ['owner'] : ['family']) };
}

function api_view(name, token, demoRole) {
  if (name === 'head') {
    var g = apiGuard_(token, demoRole, ['investment_head']);
    return g.error ? g : Views.overview();
  }
  if (name === 'owner') {
    var g2 = apiGuard_(token, demoRole, ['investment_head', 'owner']);
    return g2.error ? g2 : Views.owner();
  }
  if (name === 'family') {
    var g3 = apiGuard_(token, demoRole, ['investment_head', 'family']);
    if (g3.error) return g3;
    var fam = g3.who.role === 'family' ? g3.who.family_id : (Config.setting('REPRESENTATIVE_FAMILY_ID', '') || (Config.appEnv() === 'demo' ? 'FAMILY-DEMO' : 'FAMILY-01'));
    return Views.family(fam);
  }
  return { error: 'unknown_view' };
}

function api_trade(positionId, token, demoRole) {
  var g = apiGuard_(token, demoRole, ['investment_head']);
  if (g.error) return g;
  return Views.trade(Number(positionId)) || { error: 'not_found' };
}

function api_decision(decisionId, token, demoRole) {
  var g = apiGuard_(token, demoRole, ['investment_head']);
  if (g.error) return g;
  return Views.decision(Number(decisionId)) || { error: 'not_found' };
}

/** Persistent "Pause new entries" control. Reconciliation and exits keep running. */
function api_setEntryPause(paused, reason, token, demoRole) {
  var g = apiGuard_(token, demoRole, ['investment_head']);
  if (g.error) return g;
  var v = { paused: !!paused, by: g.who.email, at: Util.iso(Util.now()), reason: paused ? Util.truncate(String(reason || 'Paused from dashboard'), 160) : null };
  State.set('operator_pause', v, g.who.email);
  State.audit(g.who.email, paused ? 'pause_entries' : 'resume_entries', v);
  return { ok: true, pause: v };
}
