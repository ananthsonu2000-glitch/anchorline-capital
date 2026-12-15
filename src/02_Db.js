/**
 * Neon Postgres over HTTPS from Apps Script.
 *
 * Apps Script cannot open TCP sockets or load npm packages, so it cannot use a
 * Postgres wire-protocol client. Neon exposes SQL-over-HTTP, the transport its
 * own @neondatabase/serverless driver uses by default. Verified against driver
 * v1.2.2 source (2026-12-15):
 *
 *   endpoint  = 'https://' + host.replace(/^[^.]+\./, 'api.') + '/sql'
 *   headers   = Neon-Connection-String: <full postgresql:// URL>
 *               Neon-Raw-Text-Output: true      (values come back as Postgres text)
 *               Neon-Array-Mode: true           (rows come back as arrays)
 *               Neon-Batch-Isolation-Level: …   (transactions only)
 *   body      = { query, params }                     single statement
 *             = { queries: [{ query, params }, …] }  one non-interactive transaction
 *   response  = { fields:[{name,dataTypeID}], rows, rowCount, command }
 *             = { results: [ …same shape per query… ] }  for a transaction
 *
 * The connection string travels only in an HTTPS header, server-side, from
 * Script Properties. It is never logged (errors pass through Util.redact).
 * Smoke test: runConnectivityChecks() → Db.smokeTest().
 */
var Db = (function () {
  var endpointCache = null;

  function connection() {
    var url = Config.secret('DATABASE_URL');
    if (!url) throw new Error('DATABASE_URL is not set in Script Properties');
    var m = /^postgres(?:ql)?:\/\/[^@]+@([^/:?]+)(?::\d+)?\/[^?]+/i.exec(url);
    if (!m) throw new Error('DATABASE_URL is not a postgresql:// connection string');
    if (!endpointCache) endpointCache = 'https://' + m[1].replace(/^[^.]+\./, 'api.') + '/sql';
    return { url: url, endpoint: endpointCache };
  }

  function serializeParam(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) {
      return '{' + v.map(function (x) {
        if (x === null || x === undefined) return 'NULL';
        return '"' + String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
      }).join(',') + '}';
    }
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  function parseArrayLiteral(s) {
    if (s === null) return null;
    var inner = s.slice(1, -1);
    if (!inner) return [];
    var out = [], cur = '', inQ = false, esc = false, quoted = false;
    for (var i = 0; i < inner.length; i++) {
      var c = inner[i];
      if (esc) { cur += c; esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') { inQ = !inQ; quoted = true; continue; }
      if (c === ',' && !inQ) { out.push(!quoted && cur === 'NULL' ? null : cur); cur = ''; quoted = false; continue; }
      cur += c;
    }
    out.push(!quoted && cur === 'NULL' ? null : cur);
    return out;
  }

  function parseTimestamp(s) {
    var t = s.replace(' ', 'T');
    if (/[+-]\d\d$/.test(t)) t += ':00';
    if (!/[zZ]|[+-]\d\d:\d\d$/.test(t)) t += 'Z';
    var d = new Date(t);
    return isNaN(d.getTime()) ? s : d.toISOString();
  }

  function parseValue(v, typeId) {
    if (v === null || v === undefined) return null;
    switch (typeId) {
      case 16: return v === 't' || v === 'true' || v === true;
      case 20: case 21: case 23: case 700: case 701: case 1700: return Number(v);
      case 114: case 3802: return typeof v === 'string' ? JSON.parse(v) : v;
      case 1114: case 1184: return parseTimestamp(String(v));
      case 1082: return String(v).slice(0, 10);
      case 1009: case 1015: return parseArrayLiteral(String(v));
      case 1007: case 1016: case 1231: return parseArrayLiteral(String(v)).map(function (x) { return x === null ? null : Number(x); });
      default: return v;
    }
  }

  function toRows(result) {
    var fields = result.fields || [];
    return (result.rows || []).map(function (r) {
      var o = {};
      fields.forEach(function (f, i) { o[f.name] = parseValue(r[i], f.dataTypeID); });
      return o;
    });
  }

  function post(body, extraHeaders) {
    var c = connection();
    var headers = {
      'Neon-Connection-String': c.url,
      'Neon-Raw-Text-Output': 'true',
      'Neon-Array-Mode': 'true'
    };
    Object.keys(extraHeaders || {}).forEach(function (k) { headers[k] = extraHeaders[k]; });
    var resp;
    try {
      resp = UrlFetchApp.fetch(c.endpoint, {
        method: 'post', contentType: 'application/json', headers: headers,
        payload: JSON.stringify(body), muteHttpExceptions: true
      });
    } catch (e) {
      var err = new Error('Neon request failed: ' + Util.errMessage(e));
      err.transport = true;
      throw err;
    }
    var code = resp.getResponseCode();
    var text = resp.getContentText();
    if (code !== 200) {
      var info = {};
      try { info = JSON.parse(text); } catch (e2) { info = { message: text }; }
      var dbErr = new Error('Neon error ' + code + ': ' + Util.redact(info.message || text));
      dbErr.code = info.code; // SQLSTATE, e.g. 23505 unique_violation
      dbErr.httpStatus = code;
      throw dbErr;
    }
    return JSON.parse(text);
  }

  function query(sql, params) {
    var body = { query: sql, params: (params || []).map(serializeParam) };
    return toRows(post(body));
  }

  function one(sql, params) {
    var rows = query(sql, params);
    return rows.length ? rows[0] : null;
  }

  /** Run statements atomically as one Neon HTTP transaction. Returns rows per statement. */
  function transaction(statements) {
    var body = { queries: statements.map(function (s) { return { query: s[0], params: (s[1] || []).map(serializeParam) }; }) };
    var out = post(body, { 'Neon-Batch-Isolation-Level': 'Serializable' });
    if (!out || !Array.isArray(out.results)) throw new Error('Unexpected Neon transaction response');
    return out.results.map(toRows);
  }

  function isUniqueViolation(e) { return e && (e.code === '23505' || /duplicate key/i.test(e.message || '')); }

  function smokeTest() {
    var t0 = Date.now();
    var r = one('SELECT 1 AS ok, now() AS server_time, current_database() AS db, version() AS version');
    return { ok: r && r.ok === 1, server_time: r.server_time, database: r.db, version: String(r.version).slice(0, 40), ms: Date.now() - t0 };
  }

  return {
    query: query, one: one, transaction: transaction, isUniqueViolation: isUniqueViolation,
    smokeTest: smokeTest, _parseValue: parseValue, _serializeParam: serializeParam
  };
})();

/** Small key/value state store in Neon. */
var State = (function () {
  function get(key, fallback) {
    var r = Db.one('SELECT value FROM system_state WHERE key = $1', [key]);
    return r ? r.value : (fallback === undefined ? null : fallback);
  }
  function set(key, value, by) {
    Db.query('INSERT INTO system_state (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, $3, $4) ' +
      'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by',
      [key, JSON.stringify(value), Util.iso(Util.now()), by || 'system']);
  }
  function audit(actor, action, detail) {
    Db.query('INSERT INTO audit_log (at, actor, action, detail) VALUES ($1, $2, $3, $4::jsonb)',
      [Util.iso(Util.now()), actor, action, JSON.stringify(detail || {})]);
  }
  return { get: get, set: set, audit: audit };
})();
