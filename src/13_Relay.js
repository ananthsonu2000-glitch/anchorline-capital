/**
 * SEC EDGAR and the Bureau of Labor Statistics refuse requests from Google's
 * servers (HTTP 403 to Apps Script). In paper mode those fetches go through
 * the project's own Vercel function (/api/relay), which only fetches
 * www.sec.gov, data.sec.gov and www.bls.gov, plus the press-wire and agency
 * feeds (Business Wire, PR Newswire, EIA, BEA, Census) when those refuse a
 * direct request.
 *
 * Each request is signed with HMAC-SHA256 over "<url>|<unix seconds>". The key
 * is sha256("anchorline-relay-v1|" + DATABASE_URL): both servers already hold
 * DATABASE_URL, so no new secret exists and the string itself is never sent.
 *
 * Script Property RELAY_URL overrides the address; set it to "off" to fetch
 * directly again. The contact User-Agent (SEC_USER_AGENT) is forwarded.
 */
var Relay = (function () {
  var DEFAULT_URL = 'https://anchorline-capital-phi.vercel.app/api/relay';
  var RELAYED_HOSTS = /^https:\/\/(www\.sec\.gov|data\.sec\.gov|www\.bls\.gov)\//;
  // Fetched directly first; only if they refuse Google's servers does the request go through the relay.
  var FALLBACK_HOSTS = /^https:\/\/(feed\.businesswire\.com|www\.businesswire\.com|www\.prnewswire\.com|www\.eia\.gov|apps\.bea\.gov|www\.census\.gov)\//;

  function url() {
    var u = Config.setting('RELAY_URL', DEFAULT_URL);
    return u === 'off' ? null : u;
  }

  /** True when this URL should be fetched through the relay. */
  function applies(target) {
    return Config.appEnv() === 'paper' && !!url() && !!Config.secret('DATABASE_URL') && RELAYED_HOSTS.test(target);
  }

  function signedUrl(target, nowSec) {
    var key = Util.sha256Hex('anchorline-relay-v1|' + Config.secret('DATABASE_URL'));
    var ts = String(nowSec);
    return url() + '?url=' + encodeURIComponent(target) + '&ts=' + ts + '&sig=' + Util.hmacHex(target + '|' + ts, key);
  }

  function canFallback(target) {
    return Config.appEnv() === 'paper' && !!url() && !!Config.secret('DATABASE_URL') && FALLBACK_HOSTS.test(target);
  }

  /** UrlFetchApp-style GET; returns the HTTPResponse (muteHttpExceptions). force: relay a fallback host. */
  function fetch(target, headers, force) {
    headers = headers || {};
    if (!applies(target) && !(force && canFallback(target))) return UrlFetchApp.fetch(target, { method: 'get', headers: headers, muteHttpExceptions: true, followRedirects: true });
    var h = { 'X-Upstream-User-Agent': headers['User-Agent'] || Config.secUserAgent() || '' };
    if (headers['Accept']) h['X-Upstream-Accept'] = headers['Accept'];
    return UrlFetchApp.fetch(signedUrl(target, Math.floor(Date.now() / 1000)), { method: 'get', headers: h, muteHttpExceptions: true, followRedirects: true });
  }

  return { fetch: fetch, applies: applies, canFallback: canFallback, url: url, _signedUrl: signedUrl };
})();
