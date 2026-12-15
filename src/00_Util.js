/**
 * Anchorline Capital — shared utilities.
 *
 * Every file in src/ runs unchanged in two places:
 *   1. Google Apps Script (V8), where all files share one global scope.
 *   2. The local Node harness (local/runtime.js), which loads the same files
 *      into one vm context with mocked Apps Script services.
 * So: no import/require, and no top-level code that depends on another file.
 */

var Util = (function () {
  function now() {
    // The local harness may install a simulated clock. In Apps Script this
    // global never exists, so the real clock is always used there.
    if (typeof __ANCHOR_CLOCK__ === 'function') return new Date(__ANCHOR_CLOCK__());
    return new Date();
  }

  function iso(d) {
    return d ? new Date(d).toISOString() : null;
  }

  function sha256Hex(text) {
    var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
    return bytes.map(function (b) { var v = (b < 0 ? b + 256 : b).toString(16); return v.length === 1 ? '0' + v : v; }).join('');
  }

  function hmacHex(value, key) {
    var bytes = Utilities.computeHmacSha256Signature(String(value), String(key));
    return bytes.map(function (b) { var v = (b < 0 ? b + 256 : b).toString(16); return v.length === 1 ? '0' + v : v; }).join('');
  }

  function round(n, dp) {
    if (n === null || n === undefined || isNaN(n)) return null;
    var f = Math.pow(10, dp === undefined ? 2 : dp);
    return Math.round(Number(n) * f) / f;
  }

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

  function normalizeText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function stripHtml(html) {
    return String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&#(\d+);/g, function (_, c) { return String.fromCharCode(Number(c)); })
      .replace(/\s+/g, ' ').trim();
  }

  function truncate(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function money(n) {
    if (n === null || n === undefined || isNaN(n)) return 'n/a';
    var sign = n < 0 ? '-' : '';
    var v = Math.abs(Number(n)).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return sign + '$' + v;
  }

  function signedMoney(n) {
    if (n === null || n === undefined || isNaN(n)) return 'n/a';
    return (n > 0 ? '+' : '') + money(n);
  }

  function pct(n, dp) {
    if (n === null || n === undefined || isNaN(n)) return 'n/a';
    return (n * 100).toFixed(dp === undefined ? 2 : dp) + '%';
  }

  /** Remove anything that looks like a secret before text is logged or stored. */
  function redact(text) {
    var s = String(text === undefined ? '' : text);
    s = s.replace(/postgres(ql)?:\/\/[^\s"']+/gi, 'postgresql://[REDACTED]');
    try {
      var names = ['ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'DATABASE_URL', 'GEMINI_API_KEY', 'DASHBOARD_LINK_SECRET'];
      var props = PropertiesService.getScriptProperties();
      names.forEach(function (name) {
        var v = props.getProperty(name);
        if (v && v.length >= 6) s = s.split(v).join('[REDACTED:' + name + ']');
      });
    } catch (e) { /* properties unavailable: keep regex redaction only */ }
    return s;
  }

  function errMessage(e) {
    return redact(e && e.message ? e.message : String(e));
  }

  function newId(prefix) {
    return (prefix || '') + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  }

  return {
    now: now, iso: iso, sha256Hex: sha256Hex, hmacHex: hmacHex, round: round, num: num, clamp: clamp,
    normalizeText: normalizeText, stripHtml: stripHtml, truncate: truncate, money: money,
    signedMoney: signedMoney, pct: pct, redact: redact, errMessage: errMessage, newId: newId
  };
})();

/**
 * America/New_York time without relying on runtime time-zone data.
 * US DST: second Sunday in March 02:00 local → first Sunday in November 02:00 local.
 */
var Ny = (function () {
  function nthSunday(year, month, n) { // month 0-based
    var d = new Date(Date.UTC(year, month, 1));
    var first = (7 - d.getUTCDay()) % 7 + 1; // day-of-month of first Sunday
    return first + (n - 1) * 7;
  }

  function offsetHours(utcDate) {
    var y = utcDate.getUTCFullYear();
    // DST starts 2:00 EST = 07:00 UTC; ends 2:00 EDT = 06:00 UTC.
    var start = Date.UTC(y, 2, nthSunday(y, 2, 2), 7, 0, 0);
    var end = Date.UTC(y, 10, nthSunday(y, 10, 1), 6, 0, 0);
    var t = utcDate.getTime();
    return (t >= start && t < end) ? -4 : -5;
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  /** Calendar parts of an instant in New York. */
  function parts(date) {
    var d = new Date(date);
    var off = offsetHours(d);
    var local = new Date(d.getTime() + off * 3600 * 1000);
    var y = local.getUTCFullYear(), m = local.getUTCMonth() + 1, day = local.getUTCDate();
    return {
      year: y, month: m, day: day,
      hour: local.getUTCHours(), minute: local.getUTCMinutes(),
      dow: local.getUTCDay(),
      date: y + '-' + pad(m) + '-' + pad(day),
      time: pad(local.getUTCHours()) + ':' + pad(local.getUTCMinutes()),
      minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
      offset: off
    };
  }

  /** Instant for a New York wall-clock date ('YYYY-MM-DD') and time ('HH:MM'). */
  function at(dateStr, timeStr) {
    var p = dateStr.split('-').map(Number);
    var t = (timeStr || '00:00').split(':').map(Number);
    // Try EST first, then correct if the result falls in DST.
    var guess = new Date(Date.UTC(p[0], p[1] - 1, p[2], t[0] + 5, t[1], 0));
    var off = offsetHours(guess);
    return new Date(Date.UTC(p[0], p[1] - 1, p[2], t[0] - off, t[1], 0));
  }

  function format(date) {
    if (!date) return 'n/a';
    var p = parts(date);
    return p.date + ' ' + p.time + ' ET';
  }

  function formatTime(date) {
    if (!date) return 'n/a';
    return parts(date).time + ' ET';
  }

  function addDays(dateStr, n) {
    var p = dateStr.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
  }

  function hmToMinutes(hm) { var t = hm.split(':').map(Number); return t[0] * 60 + t[1]; }

  return { parts: parts, at: at, format: format, formatTime: formatTime, addDays: addDays, hmToMinutes: hmToMinutes, offsetHours: offsetHours };
})();
