'use strict';
/**
 * FIXTURE world: a fake Alpaca Paper broker, fake Gemini, fake SEC/Fed/BLS/
 * Alpaca-news feeds and a fake Gmail inbox, all driven by a scenario and a
 * simulated clock. Used only by the local demo and tests. Nothing here is
 * real market data or a real filing.
 */
const crypto = require('node:crypto');

function json(code, body) { const text = JSON.stringify(body); return { getResponseCode: () => code, getContentText: () => text, getHeaders: () => ({}) }; }
function text(code, body) { return { getResponseCode: () => code, getContentText: () => body, getHeaders: () => ({}) }; }

// Minimal NY time helpers (duplicated deliberately so the fake never trusts app code).
function nyOffset(d) {
  const y = d.getUTCFullYear();
  const nth = (m, n) => { const f = new Date(Date.UTC(y, m, 1)); return (7 - f.getUTCDay()) % 7 + 1 + (n - 1) * 7; };
  const s = Date.UTC(y, 2, nth(2, 2), 7), e = Date.UTC(y, 10, nth(10, 1), 6);
  return d.getTime() >= s && d.getTime() < e ? -4 : -5;
}
function nyDate(t) { const d = new Date(t + nyOffset(new Date(t)) * 3600000); return d.toISOString().slice(0, 10); }
function nyMinutes(t) { const d = new Date(t + nyOffset(new Date(t)) * 3600000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
function nyAt(date, hm) { const [y, m, dd] = date.split('-').map(Number); const [h, mi] = hm.split(':').map(Number); const g = new Date(Date.UTC(y, m - 1, dd, h + 5, mi)); return Date.UTC(y, m - 1, dd, h - nyOffset(g), mi); }
const HOLIDAYS = new Set(['2026-12-25', '2027-01-01']);
function isTradingDay(date) { const dow = new Date(date + 'T12:00:00Z').getUTCDay(); return dow !== 0 && dow !== 6 && !HOLIDAYS.has(date); }
function marketOpen(t) { const d = nyDate(t); const m = nyMinutes(t); return isTradingDay(d) && m >= 570 && m < 960; }
function prevClose(t) { const d = nyDate(t); if (isTradingDay(d) && nyMinutes(t) >= 960) return nyAt(d, '16:00'); return lastSessionCloseBefore(t); }
function lastSessionCloseBefore(t) { let d = nyDate(t); do { d = new Date(Date.parse(d + 'T12:00:00Z') - 86400000).toISOString().slice(0, 10); } while (!isTradingDay(d)); return nyAt(d, '16:00'); }

class FakeGmail {
  constructor(world) { this.world = world; this.inbox = []; this.sent = []; this.labels = {}; }
  addMessage(m) { this.inbox.push(Object.assign({ id: 'gm-' + (this.inbox.length + 1), labels: [] }, m)); }
  search() {
    const now = this.world.clock.now();
    const msgs = this.inbox.filter((m) => new Date(m.date).getTime() <= now && !m.labels.includes('anchorline-processed'));
    return msgs.map((m) => ({
      getMessages: () => [{
        getId: () => m.id, getHeader: (h) => (h === 'Message-ID' ? m.messageId : ''), getFrom: () => m.from, getDate: () => new Date(m.date),
        getPlainBody: () => m.body, getRawContent: () => (m.authHeader ? 'Authentication-Results: ' + m.authHeader + '\r\nFrom: ' + m.from + '\r\n\r\n' : 'From: ' + m.from + '\r\n\r\n') + m.body
      }],
      addLabel: () => m.labels.push('anchorline-processed')
    }));
  }
  getUserLabelByName(n) { return this.labels[n] || null; }
  createLabel(n) { this.labels[n] = { name: n }; return this.labels[n]; }
  sendEmail(to, subject, body, opts) { if (this.world.gmailDown) throw new Error('Service invoked too many times'); this.sent.push({ to, subject, body, cc: (opts && opts.cc) || null, at: new Date(this.world.clock.now()).toISOString() }); }
}

class FakeWorld {
  constructor(scenario, clock) {
    this.s = scenario;
    this.clock = clock;
    this.gmail = new FakeGmail(this);
    (scenario.emails || []).forEach((m) => this.gmail.addMessage(m));
    this.cash = scenario.startCash || 100000;
    this.lastEquity = this.cash;
    this.positions = {}; // sym -> {qty, cost, openedDate}
    this.orders = [];
    this.activities = [];
    this.config = { no_shorting: true, max_margin_multiplier: '1', dtbp_check: 'entry', pdt_check: 'entry' };
    this.faults = { timeoutAfterAcceptOnce: false, alpacaDown: false };
    this.geminiDown = false;
    this.gmailDown = false;
    this.submitCount = 0;
    this.closedFor = null;
    this.staleQuotes = Object.assign({}, scenario.staleQuotes || {});
  }

  // ---------- prices ----------
  price(sym, t) {
    const path = (this.s.prices || {})[sym];
    if (!path) return this.s.defaultPrice || 100;
    const pts = path.map(([iso, p]) => [Date.parse(iso), p]);
    if (t <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i][0]) { const [t0, p0] = pts[i - 1], [t1, p1] = pts[i]; return Math.round((p0 + (p1 - p0) * (t - t0) / (t1 - t0)) * 100) / 100; }
    }
    return pts[pts.length - 1][1];
  }
  /** Last traded price: frozen outside market hours at the previous close. */
  tradedPrice(sym, t) { return marketOpen(t) ? this.price(sym, t) : this.price(sym, Math.min(t, prevClose(t))); }
  quote(sym) {
    const t = this.clock.now();
    const p = this.tradedPrice(sym, t);
    const half = p * ((this.s.spreadBps || 2) / 2) / 10000;
    const stale = this.staleQuotes[sym];
    const qt = stale && t >= Date.parse(stale.from) && t < Date.parse(stale.to) ? t - stale.ageSec * 1000 : t;
    return { bp: Math.round((p - half) * 100) / 100, ap: Math.round((p + half) * 100) / 100, bs: 3, as: 4, t: new Date(qt).toISOString() };
  }

  // ---------- broker ----------
  equity() {
    const t = this.clock.now();
    let v = this.cash;
    for (const [s, p] of Object.entries(this.positions)) v += p.qty * this.tradedPrice(s, t);
    return Math.round(v * 100) / 100;
  }
  openBuyReserve() { return this.orders.filter((o) => o.side === 'buy' && ['new', 'accepted', 'partially_filled'].includes(o.status)).reduce((s, o) => s + (o.qty - o.filled_qty) * (o.limit_price || this.quote(o.symbol).ap), 0); }
  /** Called between cycles: mark the close, then execute fills. */
  tick() {
    const t = this.clock.now();
    const today = nyDate(t);
    if (isTradingDay(today) && nyMinutes(t) >= 960 && this.closedFor !== today) {
      this.lastEquity = this.equity(); this.closedFor = today;
      for (const o of this.orders) if (o.time_in_force === 'day' && ['new', 'accepted', 'partially_filled'].includes(o.status)) o.status = 'expired';
    }
    if (!marketOpen(t)) return;
    for (const o of this.orders) {
      if (!['new', 'accepted', 'partially_filled'].includes(o.status)) continue;
      const q = this.quote(o.symbol);
      const px = o.side === 'buy' ? q.ap : q.bp;
      if (o.type === 'limit' && o.side === 'buy' && px > o.limit_price) continue;
      const plan = (this.s.fillPlans || {})[o.symbol];
      let qty = o.qty - o.filled_qty;
      if (o.side === 'buy' && plan === 'partial' && o.filled_qty === 0) qty = Math.max(1, Math.floor(o.qty * 0.6));
      this.fill(o, qty, o.type === 'limit' ? Math.min(px, o.limit_price) : px, t);
    }
  }
  fill(o, qty, price, t) {
    o.filled_avg_price = ((o.filled_avg_price || 0) * o.filled_qty + price * qty) / (o.filled_qty + qty);
    o.filled_qty += qty;
    o.status = o.filled_qty >= o.qty ? 'filled' : 'partially_filled';
    const p = this.positions[o.symbol] || { qty: 0, cost: 0, openedDate: nyDate(t) };
    if (o.side === 'buy') { p.qty += qty; p.cost += qty * price; this.cash -= qty * price; }
    else { const avg = p.cost / p.qty; p.qty -= qty; p.cost -= avg * qty; this.cash += qty * price; }
    if (p.qty <= 0) delete this.positions[o.symbol]; else this.positions[o.symbol] = p;
    this.activities.push({ id: '2026' + String(this.activities.length + 1).padStart(6, '0') + '::fixture', activity_type: 'FILL', transaction_time: new Date(t).toISOString(),
      type: o.status === 'filled' ? 'fill' : 'partial_fill', price: String(Math.round(price * 100) / 100), qty: String(qty), side: o.side, symbol: o.symbol,
      leaves_qty: String(o.qty - o.filled_qty), order_id: o.id, cum_qty: String(o.filled_qty) });
  }
  orderJson(o) {
    return { id: o.id, client_order_id: o.client_order_id, symbol: o.symbol, side: o.side, type: o.type, qty: String(o.qty), limit_price: o.limit_price ? String(o.limit_price) : null,
      status: o.status, filled_qty: String(o.filled_qty), filled_avg_price: o.filled_qty ? String(Math.round(o.filled_avg_price * 10000) / 10000) : null, time_in_force: o.time_in_force, created_at: o.created_at };
  }

  alpaca(u, options) {
    const method = (options.method || 'get').toLowerCase();
    const p = u.pathname;
    const t = this.clock.now();
    if (this.faults.alpacaDown) throw new Error('Address unavailable: ' + u.host);
    if (u.host === 'data.alpaca.markets') {
      let m;
      if ((m = /^\/v2\/stocks\/([A-Z.]+)\/quotes\/latest$/.exec(p))) return json(200, { symbol: m[1], quote: this.quote(m[1]) });
      if ((m = /^\/v2\/stocks\/([A-Z.]+)\/bars$/.exec(p))) {
        const tf = u.searchParams.get('timeframe');
        const end = Date.parse(u.searchParams.get('end'));
        if (tf === '1Day') {
          const bars = [];
          for (let i = 25; i >= 1; i--) bars.push({ t: new Date(end - i * 86400000).toISOString(), c: this.price(m[1], end - i * 86400000), v: 4000000 });
          return json(200, { bars, symbol: m[1] });
        }
        if ((this.s.missingBars || []).includes(m[1])) return json(200, { bars: [], symbol: m[1] });
        const at = marketOpen(end) ? end : prevClose(end);
        return json(200, { bars: [{ t: new Date(at).toISOString(), c: this.price(m[1], at), v: 1000 }], symbol: m[1] });
      }
      if (p === '/v1beta1/news') {
        const start = u.searchParams.get('start') ? Date.parse(u.searchParams.get('start')) : 0;
        const news = (this.s.news || []).filter((n) => Date.parse(n.created_at) <= t && Date.parse(n.created_at) > start).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
        return json(200, { news, next_page_token: null });
      }
      return json(404, { message: 'fixture: not found' });
    }
    // trading API
    if (p === '/v2/account') {
      const eq = this.equity();
      return json(200, { account_number: 'PA3FIXTURE01', status: 'ACTIVE', currency: 'USD', cash: String(Math.round(this.cash * 100) / 100), equity: String(eq), last_equity: String(this.lastEquity),
        buying_power: String(Math.round((this.cash - this.openBuyReserve()) * 100) / 100), non_marginable_buying_power: String(Math.round((this.cash - this.openBuyReserve()) * 100) / 100),
        long_market_value: String(Math.round((eq - this.cash) * 100) / 100), trading_blocked: false, shorting_enabled: false, multiplier: '1' });
    }
    if (p === '/v2/account/configurations') { if (method === 'patch') Object.assign(this.config, JSON.parse(options.payload)); return json(200, this.config); }
    if (p === '/v2/clock') return json(200, { timestamp: new Date(t).toISOString(), is_open: marketOpen(t) });
    if (p === '/v2/calendar') {
      const out = []; let d = u.searchParams.get('start'); const end = u.searchParams.get('end');
      while (d <= end) { if (isTradingDay(d)) out.push({ date: d, open: '09:30', close: '16:00' }); d = new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10); }
      return json(200, out);
    }
    if (p === '/v2/positions') {
      return json(200, Object.entries(this.positions).map(([s, x]) => {
        const cur = this.tradedPrice(s, t), avg = x.cost / x.qty, last = this.price(s, lastSessionCloseBefore(t));
        const base = x.openedDate === nyDate(t) ? avg : last;
        return { symbol: s, qty: String(x.qty), avg_entry_price: String(Math.round(avg * 10000) / 10000), market_value: String(Math.round(x.qty * cur * 100) / 100), current_price: String(cur),
          unrealized_pl: String(Math.round((cur - avg) * x.qty * 100) / 100), unrealized_intraday_pl: String(Math.round((cur - base) * x.qty * 100) / 100), lastday_price: String(last), side: 'long' };
      }));
    }
    if (p === '/v2/orders' && method === 'post') {
      const b = JSON.parse(options.payload);
      if (this.orders.some((o) => o.client_order_id === b.client_order_id)) return json(422, { code: 40010001, message: 'client_order_id must be unique' });
      const qty = Number(b.qty);
      if (b.side === 'sell') {
        const held = (this.positions[b.symbol] || { qty: 0 }).qty;
        const pendingSell = this.orders.filter((o) => o.symbol === b.symbol && o.side === 'sell' && ['new', 'accepted', 'partially_filled'].includes(o.status)).reduce((s, o) => s + o.qty - o.filled_qty, 0);
        if (qty > held - pendingSell) return json(403, { code: 40310000, message: 'insufficient qty available for order (shorting disabled)' });
        if (this.orders.some((o) => o.symbol === b.symbol && o.side === 'buy' && ['new', 'accepted', 'partially_filled'].includes(o.status))) return json(403, { code: 40310000, message: 'potential wash trade detected. use complex orders' });
      } else {
        const cost = qty * Number(b.limit_price || this.quote(b.symbol).ap);
        if (cost > this.cash - this.openBuyReserve()) return json(403, { code: 40310000, message: 'insufficient buying power' });
      }
      const o = { id: crypto.randomUUID(), client_order_id: b.client_order_id, symbol: b.symbol, side: b.side, type: b.type, qty, limit_price: b.limit_price ? Number(b.limit_price) : null,
        time_in_force: b.time_in_force, status: 'accepted', filled_qty: 0, filled_avg_price: null, created_at: new Date(t).toISOString() };
      this.orders.push(o);
      this.submitCount++;
      if (this.faults.timeoutAfterAcceptOnce) { this.faults.timeoutAfterAcceptOnce = false; if (this.s.fillImmediatelyOnTimeout) this.fill(o, o.qty, o.limit_price || this.quote(o.symbol).ap, t); throw new Error('Timeout: the request to paper-api.alpaca.markets timed out'); }
      return json(200, this.orderJson(o));
    }
    if (p === '/v2/orders:by_client_order_id') {
      const o = this.orders.find((x) => x.client_order_id === u.searchParams.get('client_order_id'));
      if (this.faults.lookupNotFoundUntil && t < Date.parse(this.faults.lookupNotFoundUntil)) return json(404, { message: 'order not found' });
      return o ? json(200, this.orderJson(o)) : json(404, { message: 'order not found' });
    }
    if (p === '/v2/orders' && method === 'get') return json(200, this.orders.filter((o) => ['new', 'accepted', 'partially_filled'].includes(o.status)).map((o) => this.orderJson(o)));
    let m;
    if ((m = /^\/v2\/orders\/(.+)$/.exec(p)) && method === 'delete') {
      const o = this.orders.find((x) => x.id === m[1]);
      if (!o) return json(404, { message: 'order not found' });
      if (!['new', 'accepted', 'partially_filled'].includes(o.status)) return json(422, { message: 'order is already in "' + o.status + '" state' });
      o.status = 'canceled';
      return text(204, '');
    }
    if (p === '/v2/account/activities/FILL') {
      const after = u.searchParams.get('after') ? Date.parse(u.searchParams.get('after')) : 0;
      return json(200, this.activities.filter((a) => Date.parse(a.transaction_time) > after));
    }
    return json(404, { message: 'fixture: unknown endpoint ' + p });
  }

  // ---------- Gemini ----------
  gemini(u, options) {
    const gm = (/models\/([^:/?]+)/.exec(u.pathname) || [])[1];
    this.geminiModelsCalled = (this.geminiModelsCalled || []).concat((options.method || 'get').toLowerCase() === 'get' ? [] : [gm]);
    if ((this.geminiBusyModels || []).includes(gm)) return json(429, { error: { code: 429, message: 'Resource exhausted (fixture)' } });
    if (this.geminiRetired && (options.method || 'get').toLowerCase() !== 'get') return json(404, { error: { code: 404, message: 'This model is no longer available to new users. (fixture)' } });
    if (this.geminiDown) return json(503, { error: { code: 503, message: 'The model is overloaded. (fixture outage)' } });
    if ((options.method || 'get').toLowerCase() === 'get') return json(200, { name: 'models/fixture' });
    if (/Reply with the single word OK/.test(String(options.payload || ''))) return json(200, { candidates: [{ content: { parts: [{ text: 'OK' }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 } });
    const body = JSON.parse(options.payload);
    const prompt = body.contents[0].parts[0].text;
    const ids = {};
    prompt.replace(/\[event_id (\d+)\][^\n]*url=(\S+)/g, (_, id, url) => { ids[url] = id; return ''; });
    const cluster = /EVENT CLUSTER: (\S+)/.exec(prompt)[1];
    const evidenceTitle = /TITLE: ([^\n]*)/.exec(prompt)[1];
    const rule = (this.s.gemini || []).find((r) => evidenceTitle.includes(r.match));
    let payload = rule ? JSON.parse(JSON.stringify(rule.response)) : { has_trade_idea: false, no_idea_reason: 'Fixture: no scripted interpretation for this event.', ideas: [] };
    const resolve = (v) => (typeof v === 'string' ? v.replace(/\{\{url:([^}]+)\}\}/g, (_, url) => ids[url] || 'unknown') : v);
    (payload.ideas || []).forEach((i) => { (i.supporting_evidence || []).forEach((s) => { s.event_id = resolve(s.event_id); }); i.baseline_event_id = resolve(i.baseline_event_id || ''); });
    this.geminiCalls = (this.geminiCalls || 0) + 1;
    return json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }], usageMetadata: { promptTokenCount: Math.round(prompt.length / 4), candidatesTokenCount: 450 }, _cluster: cluster });
  }

  // ---------- feeds ----------
  feeds(u) {
    const t = this.clock.now();
    const p = u.pathname;
    let m;
    if (u.host === 'data.sec.gov' && (m = /^\/submissions\/CIK(\d{10})\.json$/.exec(p))) {
      const cik = String(Number(m[1]));
      const fl = (this.s.filings || []).filter((f) => f.cik === cik && Date.parse(f.acceptedUtc) <= t).sort((a, b) => Date.parse(b.acceptedUtc) - Date.parse(a.acceptedUtc));
      const toEt = (iso) => { const d = new Date(Date.parse(iso) + nyOffset(new Date(iso)) * 3600000); return d.toISOString().replace(/\.\d+Z$/, '.000Z'); };
      return json(200, { cik, filings: { recent: { form: fl.map(() => '8-K'), accessionNumber: fl.map((f) => f.accession), acceptanceDateTime: fl.map((f) => toEt(f.acceptedUtc)),
        primaryDocument: fl.map((f) => f.doc), items: fl.map((f) => f.items) } } });
    }
    if (u.host === 'www.sec.gov' && /index\.json$/.test(p)) {
      const f = (this.s.filings || []).find((x) => p.includes(x.accession.replace(/-/g, '')));
      return f ? json(200, { directory: { item: [{ name: f.doc }, { name: f.exhibit }] } }) : json(404, {});
    }
    if (u.host === 'www.sec.gov' && p.startsWith('/Archives/')) {
      const f = (this.s.filings || []).find((x) => p.includes(x.accession.replace(/-/g, '')));
      return f ? text(200, '<html><body>' + f.html + '</body></html>') : text(404, 'not found');
    }
    if (u.host === 'www.sec.gov' && p === '/files/company_tickers.json') return json(200, { 0: { ticker: 'AAPL', cik_str: 320193 } });
    if (u.host === 'www.federalreserve.gov' && p === '/feeds/press_all.xml') {
      if (this.s.fedDown) return text(503, 'unavailable');
      const items = (this.s.fed || []).filter((x) => Date.parse(x.pubUtc) <= t).map((x) => '<item><title>' + x.title + '</title><link>' + x.link + '</link><guid>' + x.link + '</guid><pubDate>' + new Date(x.pubUtc).toUTCString() + '</pubDate><description>' + x.description + '</description></item>');
      return text(200, '<?xml version="1.0"?><rss><channel>' + items.join('') + '</channel></rss>');
    }
    const FEEDS = { 'feed.businesswire.com': 'business_wire', 'www.prnewswire.com': 'pr_newswire', 'www.eia.gov': 'eia', 'apps.bea.gov': 'bea', 'www.census.gov': 'census' };
    if (FEEDS[u.host] && /rss|xml/.test(u.pathname + u.search)) {
      const items = ((this.s.feeds || {})[FEEDS[u.host]] || []).filter((x) => Date.parse(x.pubUtc) <= t).map((x) => '<item><title>' + x.title + '</title><link>' + x.link + '</link><guid>' + (x.guid || x.link) + '</guid><pubDate>' + new Date(x.pubUtc).toUTCString() + '</pubDate><description><![CDATA[' + x.description + ']]></description></item>');
      return text(200, '<?xml version="1.0"?><rss><channel>' + items.join('') + '</channel></rss>');
    }
    if (u.host === 'www.bls.gov') return this.s.blsOk ? text(200, '<rss><channel></channel></rss>') : text(403, 'Access Denied (fixture: BLS blocks this client)');
    const page = (this.s.pages || {})[u.href];
    if (page) return text(200, page);
    return text(404, 'fixture: no page for ' + u.href);
  }

  /** The Vercel relay (api/relay.js), run with the same verification code as production. */
  relay(u, options) {
    const relay = require('../api/relay');
    const { FIXTURE_DATABASE_URL } = require('./runtime');
    const q = Object.fromEntries(u.searchParams);
    const hdr = (options && options.headers) || {};
    const refusal = relay.verify(q, hdr['X-Upstream-User-Agent'], relay.relayKey(this.s.relayDatabaseUrl || FIXTURE_DATABASE_URL), Math.floor(Date.now() / 1000));
    this.relayCalls = (this.relayCalls || 0) + 1;
    if (refusal) return text(403, 'relay refused: ' + refusal);
    const target = new URL(q.url);
    // Vercel is not refused by SEC/BLS: BLS answers through the relay even when it blocks direct requests.
    if (target.host === 'www.bls.gov') return text(200, '<rss><channel></channel></rss>');
    return this.feeds(target, { headers: { 'User-Agent': hdr['X-Upstream-User-Agent'] } });
  }

  handle(u, options) {
    if (u.host === 'paper-api.alpaca.markets' || u.host === 'data.alpaca.markets') return this.alpaca(u, options);
    if (u.host === 'generativelanguage.googleapis.com') return this.gemini(u, options);
    if (u.host === 'anchorline-capital-phi.vercel.app' && u.pathname === '/api/relay') return this.relay(u, options);
    return this.feeds(u, options);
  }
}

module.exports = { FakeWorld, nyAt };
