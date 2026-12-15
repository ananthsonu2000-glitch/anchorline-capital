'use strict';
// Email instructions, mail routing, dashboard access isolation and environment guards.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, quietScenario, et } = require('./helpers');

const KARTHIK = 'squad_1@pg27.mesaschool.co';
const PASS = 'mx.google.com; dkim=pass header.i=@pg27.mesaschool.co; spf=pass smtp.mailfrom=' + KARTHIK + '; dmarc=pass header.from=pg27.mesaschool.co';

let n = 0;
function msg(body, opts) {
  opts = opts || {};
  const id = opts.id || '<t-' + (++n) + '@fixture.invalid>';
  const from = opts.from || 'Karthik (fixture) <' + KARTHIK + '>';
  const auth = opts.auth === undefined ? PASS : opts.auth;
  return {
    getHeader: (h) => (h === 'Message-ID' ? id : ''), getId: () => 'g' + id, getFrom: () => from, getDate: () => new Date(et('2026-12-14', '06:00')),
    getPlainBody: () => body, getRawContent: () => (auth ? 'Authentication-Results: ' + auth + '\r\n' : '') + 'From: ' + from + '\r\n\r\n' + body
  };
}

let env, r;
test.before(() => { env = makeEnv(); env.clock.set(et('2026-12-14', '06:30')); r = env.rt(); });
test.after(() => env.close());
const policyVersion = () => env.one('SELECT max(version)::int AS v FROM policy_versions').v;

test('authorized, authenticated instruction becomes a versioned policy change with message ID, previous and new values', () => {
  const res = r.Inbox.processMessage(msg('Hi Karthik here\nSET entry_pct_ceiling = 4%\nThanks', { id: '<ok-1@pg27.mesaschool.co>' }));
  assert.equal(res.status, 'needs_review', 'a free-text line that is not an instruction makes the whole message ambiguous');
  const ok = r.Inbox.processMessage(msg('Hi,\nSET entry_pct_ceiling = 4%\nThanks', { id: '<ok-2@pg27.mesaschool.co>' }));
  assert.equal(ok.status, 'applied');
  const v = env.one('SELECT * FROM policy_versions ORDER BY version DESC LIMIT 1');
  assert.equal(v.source, 'email');
  assert.equal(v.source_ref, '<ok-2@pg27.mesaschool.co>');
  assert.deepEqual(v.changes, [{ key: 'entry_pct_ceiling', previous: 0.05, value: 0.04 }]);
  assert.ok(v.effective_at);
  r.Config.resetCache();
  assert.equal(env.rt().Config.policy().entry_pct_ceiling, 0.04);
});

test('the same message processed twice is applied once', () => {
  const before = policyVersion();
  const res = r.Inbox.processMessage(msg('SET entry_pct_ceiling = 4%', { id: '<ok-2@pg27.mesaschool.co>' }));
  assert.equal(res.duplicate, true);
  assert.equal(policyVersion(), before);
});

test('rejected: spoofed sender without authentication, unaligned DKIM, unrelated sender', () => {
  const before = policyVersion();
  assert.equal(r.Inbox.processMessage(msg('SET entry_pct_ceiling = 3%', { auth: '' })).status, 'rejected');
  assert.equal(r.Inbox.processMessage(msg('SET entry_pct_ceiling = 3%', { auth: 'mx.google.com; dkim=pass header.i=@evil.invalid; spf=pass' })).status, 'rejected');
  assert.equal(r.Inbox.processMessage(msg('SET entry_pct_ceiling = 3%', { from: 'Mallory <mallory@example.invalid>' })).status, 'ignored_sender');
  assert.equal(policyVersion(), before);
});

test('ambiguous, out-of-bounds and real-money requests apply nothing and keep the last valid rules', () => {
  const before = policyVersion();
  const amb = r.Inbox.processMessage(msg('Please be more aggressive so we hit 20 trades'));
  assert.equal(amb.status, 'needs_review');
  assert.match(amb.result, /continuing under the last valid rules/);
  assert.equal(r.Inbox.processMessage(msg('SET max_name_pct = 20%')).status, 'needs_review', 'cannot exceed the assignment 10% cap');
  assert.equal(r.Inbox.processMessage(msg('SET entry_pct_ceiling = 4')).status, 'needs_review', 'percent without % sign is ambiguous');
  assert.equal(r.Inbox.processMessage(msg('SET pilot_end_date = 2027')).status, 'needs_review');
  const live = r.Inbox.processMessage(msg('SET entry_pct_ceiling = 3%\nSwitch to live trading'));
  assert.equal(live.status, 'rejected');
  assert.match(live.result, /paper-only/);
  assert.equal(policyVersion(), before);
  assert.equal(r.Config.ALPACA_TRADING_BASE, 'https://paper-api.alpaca.markets');
});

test('quoted replies are ignored; pause/resume and family share instructions work', () => {
  const res = r.Inbox.processMessage(msg('SET max_spread_bps = 22\n\nOn Mon, someone wrote:\n> SET entry_pct_ceiling = 8%'));
  assert.equal(res.status, 'applied');
  r.Config.resetCache();
  assert.equal(env.rt().Config.policy().max_spread_bps, 22);
  assert.equal(env.rt().Config.policy().entry_pct_ceiling, 0.04);
  assert.equal(r.Inbox.processMessage(msg('PAUSE ENTRIES')).status, 'applied');
  assert.equal(env.rt().State.get('operator_pause').paused, true);
  assert.equal(r.Inbox.processMessage(msg('RESUME ENTRIES')).status, 'applied');
  assert.equal(env.rt().State.get('operator_pause').paused, false);
  assert.equal(r.Inbox.processMessage(msg('FAMILY FAMILY-07 SHARE 6.5% label "Family seven"')).status, 'applied');
  assert.equal(Number(env.one("SELECT share_pct FROM family_allocations WHERE family_id = 'FAMILY-07'").share_pct), 6.5);
});

// ---------------------------------------------------------------- mail routing

function mailEnv(props) {
  const e = makeEnv({ props, start: et('2026-12-14', '08:50') });
  return e;
}

test('demo environment never sends, even with MAIL_MODE=live', () => {
  const e = mailEnv({ MAIL_MODE: 'live' });
  try {
    e.cycle('2026-12-14', '08:50');
    assert.equal(e.one("SELECT status FROM reports WHERE report_date = '2026-12-14'").status, 'stored_test_mode');
    assert.equal(e.world.gmail.sent.length, 0);
  } finally { e.close(); }
});

test('paper + test mail mode sends only to TEST_MAIL_TO; paper + live sends once to the assessment address', () => {
  const t = mailEnv({ APP_ENV: 'paper', MAIL_MODE: 'test', TEST_MAIL_TO: 'dev-inbox@fixture.invalid' });
  try {
    t.cycle('2026-12-14', '08:50');
    assert.deepEqual(t.world.gmail.sent.map((m) => m.to), ['dev-inbox@fixture.invalid']);
  } finally { t.close(); }
  const l = mailEnv({ APP_ENV: 'paper', MAIL_MODE: 'live' });
  try {
    l.runCycles([['2026-12-14', ['08:20', '08:50', '08:55', '09:40']]]);
    assert.deepEqual(l.world.gmail.sent.map((m) => m.to), [KARTHIK]);
    assert.match(l.world.gmail.sent[0].subject, /Anchorline/);
    assert.match(l.world.gmail.sent[0].body, /What do we still own|Anything to act on|attention/i);
  } finally { l.close(); }
});

test('live reports copy the operator (TEST_MAIL_TO) once, and test mode copies no one', () => {
  const l = mailEnv({ APP_ENV: 'paper', MAIL_MODE: 'live', TEST_MAIL_TO: 'operator@fixture.invalid' });
  try {
    l.runCycles([['2026-12-14', ['08:50', '08:55']]]);
    assert.equal(l.world.gmail.sent.length, 1);
    assert.equal(l.world.gmail.sent[0].to, KARTHIK);
    assert.equal(l.world.gmail.sent[0].cc, 'operator@fixture.invalid');
  } finally { l.close(); }
  const t = mailEnv({ APP_ENV: 'paper', MAIL_MODE: 'test', TEST_MAIL_TO: 'operator@fixture.invalid' });
  try {
    t.cycle('2026-12-14', '08:50');
    assert.equal(t.world.gmail.sent[0].cc, null);
  } finally { t.close(); }
});

test('a failed or uncertain send is recorded and never resent automatically', () => {
  const e = mailEnv({ APP_ENV: 'paper', MAIL_MODE: 'live' });
  try {
    e.world.gmailDown = true;
    e.cycle('2026-12-14', '08:50');
    e.world.gmailDown = false;
    e.runCycles([['2026-12-14', ['08:55', '09:00']]]);
    assert.equal(e.one("SELECT status FROM reports WHERE report_date = '2026-12-14'").status, 'send_uncertain');
    assert.equal(e.world.gmail.sent.length, 0);
  } finally { e.close(); }
});

// ---------------------------------------------------------------- access

test('family access isolation in a production (paper) environment', () => {
  const e = makeEnv({ props: { APP_ENV: 'paper', DASHBOARD_LINK_SECRET: 'fixture-link-signing-key-not-a-real-secret-000' }, start: et('2026-12-14', '08:00') });
  try {
    const op = e.rt();
    op.addDashboardUser('head@fixture.invalid', 'investment_head');
    op.addDashboardUser('owner@fixture.invalid', 'owner');
    op.addDashboardUser('fam1@fixture.invalid', 'family', 'FAMILY-01');
    op.addDashboardUser('fam2@fixture.invalid', 'family', 'FAMILY-02');
    op.addDashboardUser('fam3@fixture.invalid', 'family', 'FAMILY-03');
    op.setFamilyAllocation('FAMILY-01', 'Family one (FIXTURE)', 10);
    op.setFamilyAllocation('FAMILY-02', 'Family two (FIXTURE)', 20);
    e.cycle('2026-12-14', '08:05'); // one reconciliation so there is account data

    const as = (email) => e.rt(email ? { email } : null);
    const f1 = as('fam1@fixture.invalid');
    const v1 = f1.api_view('family', null, 'investment_head'); // a demo role hint is ignored outside demo
    assert.equal(v1.family_id, 'FAMILY-01');
    assert.equal(v1.share_pct, 10);
    const s1 = JSON.stringify(v1);
    for (const leak of ['FAMILY-02', 'Family two', 'positions', 'client_order_id', 'timeline', 'decisions']) assert.ok(!s1.includes(leak), 'family view leaks ' + leak);
    for (const [fn, args] of [['api_view', ['head']], ['api_view', ['owner']], ['api_trade', [1]], ['api_decision', [1]], ['api_setEntryPause', [true, 'x']]]) {
      const out = f1[fn].apply(null, args.concat([null, 'investment_head']));
      assert.equal(out.error, 'forbidden', fn + ' ' + JSON.stringify(args));
    }
    assert.equal(f1.api_session(null, 'investment_head').role, 'family');
    assert.equal(JSON.stringify(f1.api_session(null).views), '["family"]');
    assert.equal(as('fam3@fixture.invalid').api_view('family').configured, false, 'unconfigured allocation shows no value');
    assert.equal(as('owner@fixture.invalid').api_view('head').error, 'forbidden');
    assert.ok(as('owner@fixture.invalid').api_view('owner').equity !== undefined || !as('owner@fixture.invalid').api_view('owner').error);
    assert.ok(!as('head@fixture.invalid').api_view('head').error);
    assert.equal(as('stranger@fixture.invalid').api_view('family').error, 'not_authorized');
    assert.equal(as(null).api_view('family').error, 'not_authorized');

    // Signed links for evaluators outside the Workspace domain.
    const token = op.Auth.makeToken('fam2@fixture.invalid', 7);
    assert.equal(as(null).api_view('family', token).family_id, 'FAMILY-02');
    const parts = token.split('.');
    const forged = Buffer.from('fam1@fixture.invalid|' + (Date.now() + 1e12)).toString('base64url') + '.' + parts[1];
    assert.equal(as(null).api_view('family', forged).error, 'not_authorized');
    assert.equal(as(null).api_view('family', parts[0] + '.' + '0'.repeat(32)).error, 'not_authorized');
    op.removeDashboardUser('fam2@fixture.invalid');
    assert.equal(as(null).api_view('family', token).error, 'not_authorized', 'revoked users lose access immediately');
    op.addDashboardUser('fam2@fixture.invalid', 'family', 'FAMILY-02');
    e.clock.advanceMinutes(8 * 24 * 60);
    assert.equal(as(null).api_view('family', token).error, 'not_authorized', 'links expire');
  } finally { e.close(); }
});

test('environment guard: a paper deployment refuses to run against the demo database', () => {
  const e = makeEnv();
  try {
    e.project.props.APP_ENV = 'paper';
    const res = e.rt().runCycle();
    assert.equal(res.status, 'failed');
    assert.match(res.error, /Environment mismatch/);
    assert.equal(e.orderPosts.length, 0);
  } finally { e.close(); }
});

test('placeholder secrets are treated as missing, never sent', () => {
  const e = makeEnv({ props: { ALPACA_API_KEY_ID: 'REPLACE_WITH_ALPACA_PAPER_KEY_ID', GEMINI_API_KEY: '<your-gemini-key>' } });
  try {
    const rt = e.rt();
    assert.equal(rt.Config.secret('ALPACA_API_KEY_ID'), null);
    assert.equal(rt.Config.secret('GEMINI_API_KEY'), null);
    const seen = [];
    const orig = e.world.handle.bind(e.world);
    e.world.handle = (u, o) => { seen.push(JSON.stringify(o.headers || {})); return orig(u, o); };
    e.cycle('2026-12-14', '08:00');
    assert.ok(!seen.some((h) => h.includes('REPLACE_WITH') || h.includes('<your-gemini-key>')));
    assert.ok(['unavailable', 'not_configured'].includes(e.one("SELECT status FROM service_health WHERE service = 'alpaca'").status));
    assert.notEqual(e.rt().State.get('broker_state').status, 'verified');
  } finally { e.close(); }
});

test('web visitors cannot call operator functions through google.script.run; runCycle is rate-limited', () => {
  const e = makeEnv({ props: { APP_ENV: 'paper' }, start: et('2026-12-14', '08:00') });
  try {
    const anon = e.rt(null), domainUser = e.rt({ email: 'someone@pg27.mesaschool.co' });
    for (const who of [anon, domainUser]) {
      for (const [fn, args] of [['activatePaperTrading', []], ['addDashboardUser', ['x@fixture.invalid', 'investment_head']], ['setFamilyAllocation', ['F', 'f', 50]],
        ['createDashboardLink', ['x@fixture.invalid']], ['installTrigger', []], ['applySafeAccountSettings', []], ['setupDatabase', []], ['removeDashboardUser', ['x']],
        ['deactivatePaperTrading', []], ['runConnectivityChecks', []], ['sendTestReportNow', []]]) {
        assert.throws(() => who[fn].apply(null, args), /script owner/, fn);
      }
    }
    assert.equal(e.one('SELECT count(*)::int AS n FROM dashboard_users').n, 0);
    assert.equal(e.project.triggers.length, 0);
    const owner = e.rt(); // the owner in the editor
    owner.addDashboardUser('x@fixture.invalid', 'owner');
    assert.equal(e.one('SELECT count(*)::int AS n FROM dashboard_users').n, 1);
    assert.equal(anon.runCycle().status, 'ok');
    assert.equal(anon.runCycle().status, 'skipped_recent');
    e.clock.advanceMinutes(5);
    assert.equal(anon.runCycle().status, 'ok');
  } finally { e.close(); }
});

test('syncDashboardAccess: users and family allocations come from Script Properties; unlisted users are deactivated; history is kept', () => {
  const e = makeEnv({ props: { APP_ENV: 'paper', DASHBOARD_LINK_SECRET: 'fixture-link-signing-key-not-a-real-secret-000',
    DASHBOARD_USERS: 'Head@Fixture.invalid:investment_head,\nfam@fixture.invalid:family:FAMILY-01, owner@fixture.invalid:owner',
    FAMILY_ALLOCATIONS: 'FAMILY-01:7.5:Representative family (FIXTURE)' }, start: et('2026-12-14', '08:00') });
  try {
    assert.throws(() => e.rt(null).syncDashboardAccess(), /script owner/);
    e.rt().syncDashboardAccess();
    assert.equal(e.one("SELECT role FROM dashboard_users WHERE email = 'head@fixture.invalid'").role, 'investment_head');
    assert.equal(e.rt({ email: 'fam@fixture.invalid' }).api_view('family').share_pct, 7.5);
    e.project.props.DASHBOARD_USERS = 'head@fixture.invalid:investment_head';
    e.project.props.FAMILY_ALLOCATIONS = 'FAMILY-01:8:Representative family (FIXTURE)';
    e.clock.advanceMinutes(1);
    e.rt().syncDashboardAccess();
    assert.equal(e.rt({ email: 'fam@fixture.invalid' }).api_view('family').error, 'not_authorized');
    assert.equal(e.one("SELECT count(*)::int AS n FROM family_allocations WHERE family_id = 'FAMILY-01'").n, 2);
    e.project.props.DASHBOARD_USERS = 'x@fixture.invalid:family';
    assert.throws(() => e.rt().syncDashboardAccess(), /family id/);
    assert.equal(e.rt().createDashboardLinks(), 1);
    assert.ok(e.project.log.some((l) => l.includes('?view=demo')));
  } finally { e.close(); }
});
