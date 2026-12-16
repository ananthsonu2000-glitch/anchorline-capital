/**
 * Alpaca Paper adapter. Trading host is fixed to paper-api.alpaca.markets.
 *
 * Error model:
 *   - Transport failure / timeout  → AlpacaError{kind:'transport'}  (outcome UNKNOWN)
 *   - HTTP 404                      → AlpacaError{kind:'not_found'}
 *   - HTTP 4xx (other)              → AlpacaError{kind:'rejected'}   (broker said no)
 *   - HTTP 429 / 5xx                → AlpacaError{kind:'unavailable'} (outcome UNKNOWN for writes)
 */
var Alpaca = (function () {
  function headers() {
    var id = Config.secret('ALPACA_API_KEY_ID'), sec = Config.secret('ALPACA_API_SECRET_KEY');
    if (!id || !sec) { var e = new Error('Alpaca keys are not set in Script Properties'); e.kind = 'not_configured'; throw e; }
    return { 'APCA-API-KEY-ID': id, 'APCA-API-SECRET-KEY': sec };
  }

  function request(base, method, path, body, service) {
    if (base !== Config.ALPACA_TRADING_BASE && base !== Config.ALPACA_DATA_BASE) throw new Error('Refusing non-paper Alpaca host');
    var opts = { method: method, headers: headers(), muteHttpExceptions: true };
    if (body) { opts.contentType = 'application/json'; opts.payload = JSON.stringify(body); }
    var resp;
    try {
      resp = UrlFetchApp.fetch(base + path, opts);
    } catch (e) {
      Health.usage(service || 'alpaca', { error: true });
      var te = new Error('Alpaca transport failure on ' + method.toUpperCase() + ' ' + path.split('?')[0] + ': ' + Util.errMessage(e));
      te.kind = 'transport';
      throw te;
    }
    Health.usage(service || 'alpaca', {});
    var code = resp.getResponseCode();
    var text = resp.getContentText();
    if (code >= 200 && code < 300) return text ? JSON.parse(text) : null;
    var err = new Error('Alpaca ' + code + ' on ' + method.toUpperCase() + ' ' + path.split('?')[0] + ': ' + Util.truncate(Util.redact(text), 300));
    err.status = code;
    err.kind = code === 404 ? 'not_found' : (code === 429 || code >= 500 ? 'unavailable' : 'rejected');
    throw err;
  }

  function trade(method, path, body) { return request(Config.ALPACA_TRADING_BASE, method, path, body, 'alpaca'); }
  function data(path, service) { return request(Config.ALPACA_DATA_BASE, 'get', path, null, service || 'alpaca'); }

  function enc(s) { return encodeURIComponent(s); }

  return {
    account: function () { return trade('get', '/v2/account'); },
    accountConfig: function () { return trade('get', '/v2/account/configurations'); },
    setAccountConfig: function (cfg) { return trade('patch', '/v2/account/configurations', cfg); },
    clock: function () { return trade('get', '/v2/clock'); },
    calendar: function (start, end) { return trade('get', '/v2/calendar?start=' + start + '&end=' + end); },
    positions: function () { return trade('get', '/v2/positions'); },
    openOrders: function () { return trade('get', '/v2/orders?status=open&limit=500&nested=false'); },
    orderByClientId: function (cid) { return trade('get', '/v2/orders:by_client_order_id?client_order_id=' + enc(cid)); },
    submitOrder: function (o) { return trade('post', '/v2/orders', o); },
    cancelOrder: function (id) { return trade('delete', '/v2/orders/' + enc(id)); },
    fills: function (afterIso) {
      return trade('get', '/v2/account/activities/FILL?direction=asc&page_size=100' + (afterIso ? '&after=' + enc(afterIso) : ''));
    },
    latestQuote: function (symbol) { return data('/v2/stocks/' + enc(symbol) + '/quotes/latest?feed=iex'); },
    bars: function (symbol, timeframe, startIso, endIso, limit) {
      return data('/v2/stocks/' + enc(symbol) + '/bars?feed=iex&adjustment=raw&timeframe=' + timeframe +
        '&start=' + enc(startIso) + '&end=' + enc(endIso) + '&limit=' + (limit || 1000));
    },
    /** Full article text is requested (include_content): headline-only summaries left the model guessing. */
    news: function (symbols, startIso, limit, pageToken) {
      return data('/v1beta1/news?sort=asc&include_content=true&limit=' + (limit || 50) +
        (symbols ? '&symbols=' + enc(symbols.join(',')) : '') + (startIso ? '&start=' + enc(startIso) : '') +
        (pageToken ? '&page_token=' + enc(pageToken) : ''), 'alpaca_news');
    }
  };
})();

/** Market-data helpers built on the adapter. */
var MarketData = (function () {
  /** Usable-quote snapshot or a structured reason it is unusable. */
  function quote(symbol) {
    try {
      var q = Alpaca.latestQuote(symbol).quote;
      if (!q) return { ok: false, reason: 'No quote returned' };
      var bid = Number(q.bp), ask = Number(q.ap);
      var ageSec = (Util.now().getTime() - new Date(q.t).getTime()) / 1000;
      // IEX often shows one side missing (price 0) or crossed outside busy hours.
      // A midpoint from that is meaningless, so the quote is unusable, never guessed.
      if (!(bid > 0) || !(ask > 0) || ask < bid) {
        return { ok: false, reason: 'One-sided or crossed quote (bid ' + bid + ', ask ' + ask + ', age ' + Math.round(ageSec) + 's)', bid: bid, ask: ask, t: q.t, age_sec: Math.round(ageSec) };
      }
      var mid = (bid + ask) / 2;
      return {
        ok: true, bid: bid, ask: ask, mid: mid, bid_size: q.bs, ask_size: q.as, t: q.t,
        age_sec: Math.round(ageSec), spread_bps: mid > 0 ? Util.round((ask - bid) / mid * 10000, 1) : null, feed: 'iex'
      };
    } catch (e) {
      return { ok: false, reason: 'Quote request failed: ' + Util.errMessage(e) };
    }
  }

  /** Close of the last 1-minute bar at or before an instant (null if unavailable). */
  /**
   * Last 1-minute bar at or before atIso. maxGapMin, when given, rejects a bar further than
   * that from atIso (used for benchmark returns, where a stale bar would fake a 0% move);
   * without it the lookback reaches the previous sessions, for news published overnight.
   */
  function priceAt(symbol, atIso, maxGapMin) {
    try {
      var end = new Date(atIso);
      var start = new Date(end.getTime() - (maxGapMin ? 2 * 3600 * 1000 : 3 * 24 * 3600 * 1000));
      var res = Alpaca.bars(symbol, '1Min', start.toISOString(), end.toISOString(), 10000);
      var bars = (res && res.bars) || [];
      if (!bars.length) return null;
      var last = bars[bars.length - 1];
      if (maxGapMin && end.getTime() - new Date(last.t).getTime() > maxGapMin * 60 * 1000) return null;
      return { price: Number(last.c), t: last.t };
    } catch (e) { return null; }
  }

  /**
   * Today's move of a market fund versus the previous session's close:
   * { pct, price, prev_close, at } or null when either price is unavailable.
   * Cached for the run, so every idea in one cycle sees the same market reading.
   */
  var moveCache = {};
  function dayMove(symbol) {
    var key = symbol + '|' + Util.iso(Util.now()).slice(0, 16);
    if (key in moveCache) return moveCache[key];
    var out = null;
    try {
      var now = Util.now(), today = Ny.parts(now).date;
      var res = Alpaca.bars(symbol, '1Day', new Date(now.getTime() - 10 * 86400000).toISOString(), now.toISOString(), 20);
      var prev = ((res && res.bars) || []).filter(function (b) { return Ny.parts(new Date(b.t)).date < today; }).pop();
      var cur = priceAt(symbol, Util.iso(now), 30);
      if (prev && cur && Number(prev.c) > 0) out = { pct: cur.price / Number(prev.c) - 1, price: cur.price, prev_close: Number(prev.c), at: cur.t };
    } catch (e) { out = null; }
    moveCache[key] = out;
    return out;
  }

  /** 20-day average dollar volume (null if unavailable). */
  function avgDollarVolume(symbol) {
    try {
      var end = Util.now();
      var start = new Date(end.getTime() - 40 * 24 * 3600 * 1000);
      var res = Alpaca.bars(symbol, '1Day', start.toISOString(), end.toISOString(), 40);
      var bars = ((res && res.bars) || []).slice(-20);
      if (bars.length < 5) return null;
      var sum = 0;
      bars.forEach(function (b) { sum += Number(b.c) * Number(b.v); });
      return sum / bars.length;
    } catch (e) { return null; }
  }

  /**
   * Recent trading, for when the IEX quote is too thin to trust: 1-minute bars of the
   * last 10 minutes. Returns { bars, last, last_t, age_sec, range_bps } or null.
   */
  function recentTrading(symbol) {
    try {
      var end = Util.now(), start = new Date(end.getTime() - 10 * 60 * 1000);
      var res = Alpaca.bars(symbol, '1Min', start.toISOString(), end.toISOString(), 20);
      var bars = ((res && res.bars) || []).filter(function (b) { return new Date(b.t) >= start; });
      if (!bars.length) return null;
      var hi = -Infinity, lo = Infinity;
      bars.forEach(function (b) { hi = Math.max(hi, Number(b.h || b.c)); lo = Math.min(lo, Number(b.l || b.c)); });
      var lastBar = bars[bars.length - 1], last = Number(lastBar.c);
      return { bars: bars.length, last: last, last_t: lastBar.t, age_sec: Math.round((end.getTime() - new Date(lastBar.t).getTime()) / 1000) - 60,
        range_bps: last > 0 ? Util.round((hi - lo) / last * 10000, 1) : null };
    } catch (e) { return null; }
  }

  return { quote: quote, priceAt: priceAt, dayMove: dayMove, avgDollarVolume: avgDollarVolume, recentTrading: recentTrading };
})();
