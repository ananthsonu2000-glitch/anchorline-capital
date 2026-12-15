'use strict';
/**
 * Live tracking of the three US benchmark indices for the Markets page.
 *
 * Alpaca's free market data has no index feed, so each index is followed
 * through the exchange-traded fund that tracks it: SPY (S&P 500), DIA (Dow
 * Jones Industrial Average) and ONEQ (Nasdaq Composite). The page labels this.
 * Read-only GET requests; keys stay on the server.
 *
 *   ?range=1d  5-minute bars for the latest regular session (default)
 *   ?range=1m  daily bars for about the last month
 */
const { send } = require('../web/server-env');

const DATA = 'https://data.alpaca.markets';
const INDICES = [
  { key: 'sp500', name: 'S&P 500', etf: 'SPY' },
  { key: 'dow', name: 'Dow Jones Industrial Average', etf: 'DIA' },
  { key: 'nasdaq', name: 'Nasdaq Composite', etf: 'ONEQ' }
];
const FEED = process.env.ALPACA_DATA_FEED || 'iex';

function keys() {
  const id = process.env.ALPACA_API_KEY_ID, secret = process.env.ALPACA_API_SECRET_KEY;
  if (!id || !secret || /REPLACE_/.test(id + secret)) return null;
  return { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': secret };
}
async function get(path, headers) {
  const r = await fetch(DATA + path, { headers, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('alpaca data ' + r.status);
  return r.json();
}
const etDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const etHM = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
const day = (t) => etDate.format(new Date(t));
const inSession = (t) => { const hm = etHM.format(new Date(t)); return hm >= '09:30' && hm < '16:00'; };

/** Pure shaping step, exported for tests. */
function shape(range, snaps, barsBySym, clockOpen) {
  return INDICES.map((ix) => {
    const s = snaps[ix.etf] || {};
    const daily = s.dailyBar || null, prev = s.prevDailyBar || null, trade = s.latestTrade || null;
    let bars = (barsBySym[ix.etf] || []).map((b) => ({ t: b.t, v: b.c }));
    let session = null;
    if (range === '1d') {
      bars = bars.filter((b) => inSession(b.t));
      session = bars.length ? day(bars[bars.length - 1].t) : (daily ? day(daily.t) : null);
      bars = bars.filter((b) => day(b.t) === session);
    }
    const price = clockOpen && trade ? trade.p : daily ? daily.c : trade ? trade.p : null;
    const prevClose = prev ? prev.c : null;
    const base = range === '1d' ? prevClose : (bars.length ? bars[0].v : null);
    return {
      key: ix.key, name: ix.name, etf: ix.etf, price, prev_close: prevClose,
      change: price !== null && prevClose ? price - prevClose : null,
      change_pct: price !== null && prevClose ? price / prevClose - 1 : null,
      session, base, points: bars, as_of: trade ? trade.t : daily ? daily.t : null
    };
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
  const h = keys();
  if (!h) return send(res, 200, { available: false, reason: 'not_configured', indices: INDICES }, 60);
  const asked = (req.query && req.query.range) || new URL(req.url, 'http://x').searchParams.get('range');
  const range = asked === '1m' ? '1m' : '1d';
  const syms = INDICES.map((i) => i.etf).join(',');
  const now = Date.now();
  const start = new Date(now - (range === '1m' ? 40 : 5) * 86400e3).toISOString();
  const tf = range === '1m' ? '1Day' : '5Min';
  try {
    const [snaps, clock] = await Promise.all([
      get('/v2/stocks/snapshots?symbols=' + syms + '&feed=' + FEED, h),
      fetch('https://paper-api.alpaca.markets/v2/clock', { headers: h, signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    ]);
    const bars = {};
    let token = null, pages = 0;
    do {
      const j = await get('/v2/stocks/bars?symbols=' + syms + '&timeframe=' + tf + '&start=' + encodeURIComponent(start) + '&limit=10000&adjustment=raw&feed=' + FEED + (token ? '&page_token=' + encodeURIComponent(token) : ''), h);
      Object.keys(j.bars || {}).forEach((k) => { bars[k] = (bars[k] || []).concat(j.bars[k]); });
      token = j.next_page_token; pages++;
    } while (token && pages < 5);
    const open = !!(clock && clock.is_open);
    send(res, 200, {
      available: true, at: new Date().toISOString(), range, feed: FEED, market_open: open,
      next_open: clock ? clock.next_open : null, next_close: clock ? clock.next_close : null,
      indices: shape(range, snaps, bars, open)
    }, open ? 15 : 120);
  } catch (e) {
    console.error('markets api error:', e.message);
    send(res, 200, { available: false, reason: 'unreachable', indices: INDICES }, 15);
  }
};
module.exports.shape = shape;
module.exports.INDICES = INDICES;
