'use strict';
/**
 * Fetch relay for the two official sources that refuse Google's servers
 * (SEC EDGAR and the Bureau of Labor Statistics answer Apps Script with
 * HTTP 403). The Apps Script scheduler asks this function to fetch the page
 * instead; Vercel's servers are not refused.
 *
 * Locked down so it cannot be used as an open proxy:
 *   - GET only, and only https URLs on www.sec.gov, data.sec.gov, www.bls.gov and the
 *     press-wire/agency feed hosts (Business Wire, PR Newswire, EIA, BEA, Census);
 *   - every request is signed: HMAC-SHA256 of "<url>|<unix seconds>" with a key
 *     both sides derive from DATABASE_URL (sha256 of a fixed prefix + it), so
 *     no new secret is needed and the connection string never leaves either server;
 *   - signatures older than 5 minutes are refused;
 *   - the caller's contact User-Agent is forwarded (SEC fair-access policy) and
 *     must contain an email address.
 * The upstream status code and body are passed through unchanged.
 */
const crypto = require('crypto');

const HOSTS = new Set(['www.sec.gov', 'data.sec.gov', 'www.bls.gov', 'feed.businesswire.com', 'www.businesswire.com', 'www.prnewswire.com', 'www.eia.gov', 'apps.bea.gov', 'www.census.gov']);
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_SKEW_SEC = 300;

function relayKey(databaseUrl) {
  return crypto.createHash('sha256').update('anchorline-relay-v1|' + databaseUrl, 'utf8').digest('hex');
}
function sign(url, ts, key) {
  return crypto.createHmac('sha256', key).update(url + '|' + ts, 'utf8').digest('hex');
}
function allowed(u) {
  try { const p = new URL(u); return p.protocol === 'https:' && HOSTS.has(p.hostname) && !p.username && !p.password && (p.port === '' || p.port === '443'); } catch (e) { return false; }
}
/** Returns null when the request may be relayed, else a short refusal reason. */
function verify(q, ua, key, nowSec) {
  if (!key) return 'relay_not_configured';
  if (!q.url || !allowed(q.url)) return 'host_not_allowed';
  const ts = Number(q.ts);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SKEW_SEC) return 'stale_signature';
  const want = Buffer.from(sign(q.url, String(q.ts), key), 'hex');
  const got = Buffer.from(String(q.sig || ''), 'hex');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return 'bad_signature';
  if (!ua || !/@/.test(ua)) return 'contact_user_agent_required';
  return null;
}

function plain(res, status, text) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return plain(res, 405, 'method_not_allowed');
  const q = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const db = process.env.DATABASE_URL;
  const key = db && !/REPLACE_/.test(db) ? relayKey(db) : null;
  const ua = req.headers['x-upstream-user-agent'];
  const refusal = verify(q, ua, key, Math.floor(Date.now() / 1000));
  if (refusal) return plain(res, refusal === 'relay_not_configured' ? 503 : 403, 'relay refused: ' + refusal);
  try {
    const up = await fetch(q.url, {
      headers: { 'User-Agent': ua, 'Accept': req.headers['x-upstream-accept'] || '*/*', 'Accept-Encoding': 'gzip, deflate' },
      redirect: 'follow', signal: AbortSignal.timeout(8000)
    });
    if (!allowed(up.url)) return plain(res, 502, 'relay refused: redirected off the allow-list');
    const buf = Buffer.from(await up.arrayBuffer());
    if (buf.length > MAX_BYTES) return plain(res, 502, 'relay refused: response too large');
    res.statusCode = up.status;
    res.setHeader('Content-Type', up.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Relay-Upstream-Status', String(up.status));
    res.end(buf);
  } catch (e) {
    plain(res, 504, 'relay upstream timeout or network error');
  }
};
module.exports.relayKey = relayKey;
module.exports.sign = sign;
module.exports.verify = verify;
module.exports.allowed = allowed;
