'use strict';
/**
 * Loads src/*.js into one vm context with mocked Apps Script services, the way
 * Apps Script itself shares one global scope across files. The SAME source
 * runs here and in Apps Script.
 *
 * Every external call goes through the mocked UrlFetchApp, which routes:
 *   api.<neon host>/sql      → Neon SQL-over-HTTP emulator backed by PGlite
 *   paper-api / data.alpaca  → FakeWorld broker
 *   generativelanguage       → FakeWorld Gemini
 *   sec.gov / fed / bls / …  → FakeWorld feeds
 * Nothing leaves the machine. All values are FIXTURES.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const FIXTURE_DATABASE_URL = 'postgresql://fixture_user:fixture-not-a-secret@ep-fixture-demo.local.neon.invalid/anchorline?sslmode=require';

function fixtureProps(extra) {
  return Object.assign({
    APP_ENV: 'demo',
    DATABASE_URL: FIXTURE_DATABASE_URL,
    ALPACA_API_KEY_ID: 'FIXTURE-ALPACA-KEY-ID',
    ALPACA_API_SECRET_KEY: 'FIXTURE-ALPACA-SECRET',
    GEMINI_API_KEY: 'FIXTURE-GEMINI-KEY',
    SEC_USER_AGENT: 'Anchorline Demo fixture-contact@anchorline.invalid',
    MAIL_MODE: 'test',
    TEST_MAIL_TO: ''
  }, extra || {});
}

function migrationsList() {
  const dir = path.join(ROOT, 'migrations');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => ({ version: f.replace(/\.sql$/, ''), sql: fs.readFileSync(path.join(dir, f), 'utf8') }));
}

function signedBytes(buf) { return Array.from(buf).map((b) => (b > 127 ? b - 256 : b)); }

function makeResponse(code, body, headers) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { getResponseCode: () => code, getContentText: () => text, getHeaders: () => headers || {} };
}

/** Shared "project" state so two runtimes behave like two executions of one script. */
function createProject(opts) {
  return { props: fixtureProps(opts && opts.props), lock: { held: false }, triggers: [], log: [] };
}

function createRuntime({ pg, world, project, clock, user }) {
  const props = project.props;
  const calls = []; // every outbound request, for assertions

  function neon(url, options) {
    const conn = (options.headers || {})['Neon-Connection-String'];
    if (conn !== props.DATABASE_URL) return makeResponse(401, { message: 'authentication failed' });
    const body = JSON.parse(options.payload);
    try {
      if (body.queries) return makeResponse(200, pg.batch(body.queries));
      return makeResponse(200, pg.query(body.query, body.params));
    } catch (e) {
      return makeResponse(400, { message: e.message, code: e.code });
    }
  }

  const UrlFetchApp = {
    fetch(url, options) {
      options = options || {};
      const u = new URL(url);
      calls.push({ method: (options.method || 'get').toLowerCase(), host: u.host, path: u.pathname + u.search, headers: options.headers || {}, payload: options.payload });
      let resp;
      if (u.pathname === '/sql' && u.host.startsWith('api.') && u.host.endsWith('.neon.invalid')) resp = neon(url, options);
      else resp = world.handle(u, options);
      if (!options.muteHttpExceptions && resp.getResponseCode() >= 400) throw new Error('Request failed for ' + u.host + ' returned code ' + resp.getResponseCode());
      return resp;
    }
  };

  const Utilities = {
    DigestAlgorithm: { SHA_256: 'sha256' },
    Charset: { UTF_8: 'utf8' },
    computeDigest: (alg, s) => signedBytes(crypto.createHash(alg).update(String(s), 'utf8').digest()),
    computeHmacSha256Signature: (v, k) => signedBytes(crypto.createHmac('sha256', String(k)).update(String(v), 'utf8').digest()),
    base64EncodeWebSafe: (s) => Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
    base64DecodeWebSafe: (s) => Array.from(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    newBlob: (bytes) => ({ getDataAsString: () => Buffer.from(bytes.map((b) => (b < 0 ? b + 256 : b))).toString('utf8') }),
    getUuid: () => crypto.randomUUID(),
    sleep: () => {}
  };

  const PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
      getProperties: () => Object.assign({}, props)
    })
  };

  const LockService = {
    getScriptLock: () => ({
      tryLock: () => { if (project.lock.held) return false; project.lock.held = true; return true; },
      releaseLock: () => { project.lock.held = false; }
    })
  };

  const GmailApp = world.gmail;
  const MailApp = { getRemainingDailyQuota: () => 100 };
  const Session = {
    // user undefined = the script owner running from the editor; null = anonymous web visitor.
    getActiveUser: () => ({ getEmail: () => (user === undefined ? 'operator@fixture.invalid' : (user && user.email) || '') }),
    getEffectiveUser: () => ({ getEmail: () => 'operator@fixture.invalid' })
  };
  const ScriptApp = {
    getProjectTriggers: () => project.triggers.map((h) => ({ getHandlerFunction: () => h })),
    deleteTrigger: (t) => { project.triggers = project.triggers.filter((h) => h !== t.getHandlerFunction()); },
    newTrigger: (h) => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => project.triggers.push(h) }) }) }),
    getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/FIXTURE/exec' })
  };

  const sandbox = {
    console: { log: (m) => project.log.push(String(m)) },
    UrlFetchApp, Utilities, PropertiesService, LockService, GmailApp, MailApp, Session, ScriptApp,
    __ANCHOR_CLOCK__: () => clock.now(),
    Migrations: { list: migrationsList },
    DemoSnapshot: { get: () => ({}) },
    JSON, Math, Date, Number, String, Array, Object, RegExp, Error, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent, URL
  };
  const ctx = vm.createContext(sandbox);
  const srcDir = path.join(ROOT, 'src');
  for (const f of fs.readdirSync(srcDir).filter((x) => x.endsWith('.js')).sort()) {
    vm.runInContext(fs.readFileSync(path.join(srcDir, f), 'utf8'), ctx, { filename: 'src/' + f });
  }
  ctx.__calls = calls;
  return ctx;
}

/** A controllable simulated clock (ms since epoch). */
function createClock(startIso) {
  let t = new Date(startIso).getTime();
  return { now: () => t, set: (iso) => { t = new Date(iso).getTime(); }, advanceMinutes: (m) => { t += m * 60000; }, iso: () => new Date(t).toISOString() };
}

module.exports = { createRuntime, createProject, createClock, fixtureProps, FIXTURE_DATABASE_URL, ROOT };
