'use strict';
/**
 * Live overlay straight from Alpaca Paper: equity, cash, positions at current
 * prices, today's intraday equity, market clock and the latest fills.
 * Read-only GET requests; keys stay on the server. The host is hard-coded to
 * the paper API. Without keys the page falls back to Neon (≤ 5 min old).
 */
const { send } = require('../web/server-env');

const BASE = 'https://paper-api.alpaca.markets';

function keys() {
  const id = process.env.ALPACA_API_KEY_ID, secret = process.env.ALPACA_API_SECRET_KEY;
  if (!id || !secret || /REPLACE_/.test(id + secret)) return null;
  return { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret };
}

async function get(path, headers) {
  const r = await fetch(BASE + path, { headers, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error('alpaca ' + r.status);
  return r.json();
}

const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

module.exports = async (req, res) => {
  if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
  if (!process.env.DATABASE_URL) return send(res, 200, { available: false, reason: 'demo' }, 300);
  const h = keys();
  if (!h) return send(res, 200, { available: false, reason: 'not_configured' }, 60);
  try {
    const [acct, positions, clock, hist, fills] = await Promise.all([
      get('/v2/account', h), get('/v2/positions', h), get('/v2/clock', h),
      get('/v2/account/portfolio/history?period=1D&timeframe=5Min&intraday_reporting=market_hours', h).catch(() => null),
      get('/v2/account/activities/FILL?direction=desc&page_size=50', h).catch(() => [])
    ]);
    const intraday = hist && Array.isArray(hist.timestamp)
      ? hist.timestamp.map((t, i) => ({ t: new Date(t * 1000).toISOString(), v: n(hist.equity[i]) })).filter((p) => p.v !== null && p.v > 0)
      : [];
    send(res, 200, {
      available: true, at: new Date().toISOString(),
      account: { equity: n(acct.equity), last_equity: n(acct.last_equity), cash: n(acct.cash), invested: n(acct.long_market_value) },
      positions: positions.map((p) => ({
        symbol: p.symbol, qty: n(p.qty), avg_price: n(p.avg_entry_price), price: n(p.current_price), value: n(p.market_value),
        pl: n(p.unrealized_pl), pl_pct: n(p.unrealized_plpc), day_pl: n(p.unrealized_intraday_pl)
      })),
      clock: { open: !!clock.is_open, next_open: clock.next_open, next_close: clock.next_close },
      intraday,
      fills: (Array.isArray(fills) ? fills : []).map((f) => ({
        id: f.id, symbol: f.symbol, side: f.side, qty: n(f.qty), price: n(f.price), value: Math.round(n(f.qty) * n(f.price) * 100) / 100, at: f.transaction_time
      }))
    }, 10);
  } catch (e) {
    console.error('live api error:', e.message);
    send(res, 200, { available: false, reason: 'unreachable' }, 10);
  }
};
