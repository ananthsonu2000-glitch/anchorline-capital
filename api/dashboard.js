'use strict';
const { core, neonSql, demoData, send, failure } = require('../web/server-env');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
  const sql = neonSql();
  if (!sql) return send(res, 200, demoData().dashboard, 300);
  try { send(res, 200, await core.dashboard(sql), 15); } catch (e) { failure(res, e); }
};
