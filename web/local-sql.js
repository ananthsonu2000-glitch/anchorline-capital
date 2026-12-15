'use strict';
/** Local only: wraps the demo PGlite database in the same async sql(text, params) shape Neon's driver has. */
const { PgSync } = require('../local/pg-bridge');

function parseArray(s) {
  if (s === '{}') return [];
  return String(s).slice(1, -1).split(',').map((x) => x.replace(/^"|"$/g, ''));
}
function parse(v, oid) {
  if (v === null || v === undefined) return null;
  switch (oid) {
    case 16: return v === 't' || v === true;
    case 20: case 21: case 23: return Number(v);
    case 114: case 3802: return typeof v === 'string' ? JSON.parse(v) : v;
    case 1009: case 1015: return parseArray(v);
    default: return v;
  }
}

/** Accepts a data directory or an already-open PgSync. */
function localSql(dirOrPg) {
  const pg = typeof dirOrPg === 'string' ? new PgSync(dirOrPg) : dirOrPg;
  const sql = async (text, params) => {
    const r = pg.query(text, params || []);
    return r.rows.map((row) => { const o = {}; r.fields.forEach((f, i) => { o[f.name] = parse(row[i], f.dataTypeID); }); return o; });
  };
  sql.close = () => pg.close && pg.close();
  return sql;
}

module.exports = { localSql };
