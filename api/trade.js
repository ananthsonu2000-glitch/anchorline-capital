'use strict';
const { core, neonSql, demoData, send, failure } = require('../web/server-env');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
  const id = Number(new URL(req.url, 'http://x').searchParams.get('id'));
  if (!Number.isInteger(id) || id <= 0) return send(res, 400, { error: 'bad_request' });
  const sql = neonSql();
  if (!sql) { const t = demoData().trades[id]; return t ? send(res, 200, t, 300) : send(res, 404, { error: 'not_found' }); }
  try {
    const t = await core.trade(sql, id);
    return t ? send(res, 200, t, 30) : send(res, 404, { error: 'not_found' });
  } catch (e) { failure(res, e); }
};
