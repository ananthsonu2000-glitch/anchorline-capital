'use strict';
// Build and secret-hygiene tooling.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { scan } = require('../tools/check-secrets');

const ROOT = path.join(__dirname, '..');

test('secret scanner flags credential-shaped strings and allows fixtures and placeholders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-scan-'));
  try {
    fs.writeFileSync(path.join(dir, 'ok.js'), "const a = 'postgresql://fixture_user:fixture-not-a-secret@ep-x.neon.invalid/db'; const b = 'REPLACE_WITH_ALPACA_PAPER_KEY_ID';");
    assert.deepEqual(scan(dir), []);
    // Synthetic, obviously fake values shaped like real credentials, assembled at runtime so this file itself stays clean:
    const pg = 'postgres' + 'ql://neondb_owner:' + 'Zq81xYfake' + '@ep-cool-1.us-east-2.aws.neon.tech/neondb';
    const ak = 'P' + 'K' + 'FAKE'.repeat(4) + '00';
    const gk = 'AI' + 'za' + 'F'.repeat(35);
    fs.writeFileSync(path.join(dir, 'bad.js'), "x='" + pg + "'; k='" + ak + "'; g='" + gk + "'");
    const f = scan(dir);
    assert.equal(f.length, 3, f.join('\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repository contains no credential-shaped strings', () => {
  assert.deepEqual(scan(ROOT), []);
});

test('Apps Script build: manifest, generated files, and the bundle loads in one global scope', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'tools', 'build-gas.js')], { stdio: 'pipe' });
  const out = path.join(ROOT, 'dist', 'gas');
  const m = JSON.parse(fs.readFileSync(path.join(out, 'appsscript.json'), 'utf8'));
  assert.equal(m.timeZone, 'America/New_York');
  assert.equal(m.runtimeVersion, 'V8');
  assert.equal(m.webapp.executeAs, 'USER_DEPLOYING');
  assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/script.external_request'));
  const vm = require('node:vm');
  const ctx = vm.createContext({});
  for (const f of fs.readdirSync(out).filter((x) => x.endsWith('.js')).sort()) vm.runInContext(fs.readFileSync(path.join(out, f), 'utf8'), ctx, { filename: f });
  assert.equal(typeof ctx.runCycle, 'function');
  assert.equal(typeof ctx.doGet, 'function');
  assert.ok(ctx.Migrations.list()[0].sql.includes('CREATE TABLE'));
  assert.equal(ctx.DemoSnapshot.get().label, 'DEMO · FIXTURE DATA');
});
