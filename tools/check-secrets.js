'use strict';
/**
 * Scans the repository (or a given folder) for anything that looks like a real
 * credential: Neon/Postgres URLs with passwords, Alpaca key IDs, Gemini/Google
 * API keys, private keys. Fixture values are explicitly allowed.
 * Usage: node tools/check-secrets.js [folder]   (exit code 1 on findings)
 */
const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set(['node_modules', '.git', '.data', '.claude']);
const PATTERNS = [
  { name: 'Postgres URL with password', re: /postgres(?:ql)?:\/\/[^\s:'"@/]+:([^\s@'"]+)@[^\s'"]+/g, allow: (m) => /fixture|REPLACE_|<|password@|user:password|\$\{/.test(m) },
  { name: 'Alpaca key ID', re: /\b(?:PK|AK)[A-Z0-9]{16,}\b/g, allow: () => false },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g, allow: () => false },
  { name: 'Private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, allow: () => false },
  { name: 'Neon API key', re: /\bnapi_[a-z0-9]{40,}\b/g, allow: () => false }
];

function walk(dir, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|json|html|sql|md|txt|yml|yaml|env|example)$/i.test(ent.name) || ent.name.startsWith('.env')) out.push(p);
  }
  return out;
}

function scan(root) {
  const findings = [];
  for (const file of walk(root, [])) {
    if (path.basename(file) === 'package-lock.json') continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const p of PATTERNS) {
      for (const m of text.match(p.re) || []) {
        if (!p.allow(m)) findings.push(path.relative(root, file) + ': ' + p.name + ' (' + m.slice(0, 12) + '…)');
      }
    }
  }
  return findings;
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '..'));
  const f = scan(root);
  if (f.length) { console.error('Possible secrets found:\n' + f.map((x) => '  ' + x).join('\n')); process.exit(1); }
  console.log('Secret scan clean: ' + root);
}

module.exports = { scan };
