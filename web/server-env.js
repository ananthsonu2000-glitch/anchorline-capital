'use strict';
/**
 * Vercel environment: Neon over HTTPS when DATABASE_URL is set, otherwise the
 * clearly labelled fixture demo (never mixed with paper results).
 */
const core = require('./core');

let cached = null;
function neonSql() {
  const url = process.env.DATABASE_URL;
  if (!url || /REPLACE_|^\s*$/.test(url)) return null;
  if (!cached) {
    const { neon } = require('@neondatabase/serverless');
    const q = neon(url);
    cached = (text, params) => q.query(text, params || []);
  }
  return cached;
}

function demoData() { return require('./demo-data.json'); }

function send(res, status, body, maxAge) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', maxAge ? 'public, s-maxage=' + maxAge + ', stale-while-revalidate=' + maxAge * 2 : 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function failure(res, e) {
  // Never echo driver errors: they can include connection details.
  console.error('dashboard api error:', e && e.code ? e.code : 'error');
  send(res, 503, { error: 'unavailable', message: 'The portfolio database could not be reached. Try again shortly.' });
}

module.exports = { core, neonSql, demoData, send, failure };
