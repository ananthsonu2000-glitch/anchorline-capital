(function () {
  'use strict';

  var DASH_EVERY = 60000, LIVE_EVERY = 15000;
  var state = { dash: null, live: null, range: 'all', list: 'fills', filter: 'all', newsSrc: 'all', markets: null, mrange: '1d', page: 'overview', seenFills: null, lastOk: null, failing: false };
  var PAGES = ['overview', 'holdings', 'trades', 'decisions', 'news', 'rules'];

  // ---------- formatting ----------
  var usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  var usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(v) { return v === null || v === undefined ? 'Not available' : usd.format(v); }
  function signed(v) { if (v === null || v === undefined) return 'Not available'; return (v > 0 ? '+' : v < 0 ? '−' : '') + usd.format(Math.abs(v)); }
  function pct(v, dp) { if (v === null || v === undefined || !isFinite(v)) return ''; var s = (Math.abs(v) * 100).toFixed(dp === undefined ? 2 : dp) + '%'; return (v > 0 ? '+' : v < 0 ? '−' : '') + s; }
  function tone(v) { return v > 0 ? 'gain' : v < 0 ? 'loss' : ''; }
  function shares(v) { return v === null || v === undefined ? '' : (Math.round(v * 1000) / 1000).toLocaleString('en-US'); }
  var etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  var etTime = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
  var etDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
  function et(iso) { return iso ? etFmt.format(new Date(iso)) + ' ET' : 'Not available'; }
  function etT(iso) { return iso ? etTime.format(new Date(iso)) : ''; }
  function ago(iso) {
    if (!iso) return 'never';
    var s = (Date.now() - new Date(iso)) / 1000;
    if (s < -60) return et(iso);
    s = Math.max(0, s);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return Math.round(s / 86400) + ' d ago';
  }
  function safeUrl(u) { return /^https?:\/\//i.test(u || '') ? u : null; }

  // ---------- data ----------
  function getJson(url) {
    return fetch(url, { headers: { Accept: 'application/json' } }).then(function (r) {
      return r.json().then(function (j) { if (!r.ok) throw new Error(j && j.message || 'HTTP ' + r.status); return j; });
    });
  }

  /** Neon is the record; Alpaca live data, when available, refreshes prices and cash between scheduler runs. */
  function view() {
    var d = state.dash, l = state.live && state.live.available ? state.live : null;
    if (!d) return null;
    var acct = l ? l.account : d.account;
    var meta = {};
    d.positions.forEach(function (p) { meta[p.symbol] = p; });
    var positions = l ? l.positions.map(function (p) {
      var m = meta[p.symbol] || {};
      return Object.assign({}, m, p, { name: m.name || null, position_id: m.position_id || null, stop: m.stop || null, target: m.target || null, exit_by: m.exit_by || null, opened_at: m.opened_at || null });
    }) : d.positions;
    var fills = d.fills.slice();
    if (l) {
      var have = {};
      fills.forEach(function (f) { have[f.id] = true; });
      l.fills.forEach(function (f) { if (!have[f.id]) fills.push(Object.assign({ position_id: null, purpose: null }, f)); });
      fills.sort(function (a, b) { return new Date(b.at) - new Date(a.at); });
    }
    var unreal = positions.reduce(function (s, p) { return s + (p.pl || 0); }, 0);
    return { d: d, l: l, acct: acct, positions: positions, fills: fills, unrealized: unreal };
  }

  // ---------- render ----------
  function render() {
    var v = view();
    if (!v) return;
    var d = v.d, a = v.acct;
    var demo = d.mode === 'demo';
    $('demoNote').hidden = !demo;
    var kind = $('acctKind');
    kind.textContent = demo ? 'Demo data' : 'Alpaca paper account';
    kind.className = 'kind' + (demo ? ' demo' : '');
    if (v.l) $('market').textContent = v.l.clock.open ? 'Market open · closes ' + etT(v.l.clock.next_close) + ' ET' : 'Market closed · opens ' + et(v.l.clock.next_open);
    else $('market').textContent = '';

    renderAttention(d);
    var nNews = d.news ? d.news.items.length : 0;
    $('cHoldings').textContent = v.positions.length + (d.pending || []).length || '';
    $('cTrades').textContent = v.fills.length || '';
    $('cDecisions').textContent = d.decisions.length || '';
    $('cNews').textContent = nNews || '';

    $('equity').textContent = money(a.equity);
    var day = a.last_equity ? a.equity - a.last_equity : null;
    $('dayChange').innerHTML = day === null ? '<span class="muted">Not available</span>' : '<span class="' + tone(day) + '">' + signed(day) + ' (' + pct(day / a.last_equity) + ')</span>';
    var st = d.start.equity;
    var since = st ? a.equity - st : null;
    $('startChange').innerHTML = since === null ? '<span class="muted">Not available</span>' : '<span class="' + tone(since) + '">' + signed(since) + ' (' + pct(since / st) + ')</span>';

    $('fInvested').textContent = money(a.invested);
    $('fCash').textContent = money(a.cash);
    $('fBought').innerHTML = esc(money(d.totals.bought)) + ' <span class="muted" style="font-size:13px">' + d.totals.buys + ' fills</span>';
    $('fSold').innerHTML = esc(money(d.totals.sold)) + ' <span class="muted" style="font-size:13px">' + d.totals.sells + ' fills</span>';
    $('fRealized').innerHTML = '<span class="' + tone(d.totals.realized) + '">' + signed(d.totals.realized) + '</span>';
    $('fUnrealized').innerHTML = '<span class="' + tone(v.unrealized) + '">' + signed(Math.round(v.unrealized * 100) / 100) + '</span>';


    renderLatest(d);
    if (state.page === 'overview') renderChart(v);
    renderHoldings(v);
    renderTrades(v);
    renderFeed(d);
    renderNews(d);
    renderSystem(d, v);
    renderFresh();
  }

  function renderHoldings(v) {
    var tb = $('holdings').tBodies[0];
    var rows = v.positions.map(function (p) {
      var plan = [];
      if (p.stop) plan.push('Stop ' + usd.format(p.stop));
      if (p.target) plan.push('target ' + usd.format(p.target));
      if (p.exit_by) plan.push('sell by ' + etDay.format(new Date(p.exit_by)));
      return '<tr class="' + (p.position_id ? 'click' : '') + '" data-pos="' + (p.position_id || '') + '">' +
        '<td>' + (p.position_id ? '<button type="button" class="rowbtn" data-pos="' + p.position_id + '">' + esc(p.symbol) + '</button>' : '<span class="sym">' + esc(p.symbol) + '</span>') +
        (p.name ? '<span class="sub">' + esc(p.name) + '</span>' : '') + '</td>' +
        '<td class="r hide-s">' + shares(p.qty) + '</td><td class="r hide-s">' + money(p.avg_price) + '</td><td class="r">' + money(p.price) + '</td>' +
        '<td class="r">' + money(p.value) + '</td>' +
        '<td class="r"><span class="' + tone(p.pl) + '">' + signed(p.pl) + '</span><span class="sub">' + pct(p.pl_pct) + '</span></td>' +
        '<td class="r hide-s"><span class="' + tone(p.day_pl) + '">' + signed(p.day_pl) + '</span></td>' +
        '<td class="hide-s plan">' + esc(plan.join(', ')) + '</td></tr>';
    });
    (v.d.pending || []).forEach(function (o) {
      rows.push('<tr><td><span class="sym">' + esc(o.symbol) + '</span><span class="sub">Order waiting to fill</span></td><td class="r">' + shares(o.qty) + '</td>' +
        '<td class="r">' + (o.limit ? 'Limit ' + money(o.limit) : 'Market') + '</td><td class="r muted" colspan="5">' + esc(o.side === 'buy' ? 'Buy' : 'Sell') + ' placed ' + esc(et(o.at)) + '</td></tr>');
    });
    tb.innerHTML = rows.length ? rows.join('') : '<tr><td class="empty" colspan="8">No open positions. The system buys only when fresh news passes every check, so some days have none.</td></tr>';
    var total = v.positions.reduce(function (s, p) { return s + (p.value || 0); }, 0);
    $('hNote').textContent = v.positions.length ? v.positions.length + ' stock' + (v.positions.length > 1 ? 's' : '') + ' · ' + usd0.format(total) + ' at ' + (v.l ? 'live prices' : v.d.mode === 'demo' ? 'snapshot prices' : 'prices from ' + ago(v.d.account.as_of)) : '';
  }

  function renderTrades(v) {
    var table = $('trades');
    var fresh = {};
    if (state.seenFills) v.fills.forEach(function (f) { if (!state.seenFills[f.id]) fresh[f.id] = true; });
    if (state.list === 'fills') {
      table.tHead.innerHTML = '<tr><th scope="col">Time (ET)</th><th scope="col">Action</th><th scope="col">Stock</th><th scope="col" class="r hide-s">Shares</th><th scope="col" class="r hide-s">Price</th><th scope="col" class="r">Amount</th></tr>';
      table.tBodies[0].innerHTML = v.fills.length ? v.fills.map(function (f) {
        return '<tr class="' + (f.position_id ? 'click ' : '') + (fresh[f.id] ? 'new' : '') + '" data-pos="' + (f.position_id || '') + '">' +
          '<td>' + esc(etDay.format(new Date(f.at))) + '<span class="sub">' + esc(etT(f.at)) + '</span></td>' +
          '<td class="' + (f.side === 'buy' ? 'side-buy' : 'side-sell') + '">' + (f.side === 'buy' ? 'Bought' : 'Sold') + '</td>' +
          '<td>' + (f.position_id ? '<button type="button" class="rowbtn" data-pos="' + f.position_id + '">' + esc(f.symbol) + '</button>' : '<span class="sym">' + esc(f.symbol) + '</span>') + '</td>' +
          '<td class="r hide-s">' + shares(f.qty) + '</td><td class="r hide-s">' + money(f.price) + '</td><td class="r">' + money(f.value) + '</td></tr>';
      }).join('') : '<tr><td class="empty" colspan="6">No buys or sells yet. Every fill confirmed by Alpaca appears here.</td></tr>';
    } else {
      table.tHead.innerHTML = '<tr><th scope="col">Stock</th><th scope="col">Held</th><th scope="col" class="r hide-s">Bought at</th><th scope="col" class="r hide-s">Sold at</th><th scope="col" class="r">Profit</th><th scope="col">Why it sold</th><th scope="col">Prediction</th></tr>';
      var pred = { success: 'Held up', fail: 'Missed', unscored: 'Not scored', pending: 'Pending' };
      table.tBodies[0].innerHTML = v.d.closed.length ? v.d.closed.map(function (c) {
        return '<tr class="click" data-pos="' + c.position_id + '"><td><button type="button" class="rowbtn" data-pos="' + c.position_id + '">' + esc(c.symbol) + '</button></td>' +
          '<td>' + esc(etDay.format(new Date(c.opened_at))) + ' – ' + esc(etDay.format(new Date(c.closed_at))) + '</td>' +
          '<td class="r hide-s">' + money(c.entry) + '</td><td class="r hide-s">' + money(c.exit) + '</td>' +
          '<td class="r"><span class="' + tone(c.pnl) + '">' + signed(c.pnl) + '</span><span class="sub">' + pct(c.pnl_pct) + '</span></td>' +
          '<td>' + esc(c.exit_reason || '') + '</td><td>' + esc(pred[c.prediction] || c.prediction) + '</td></tr>';
      }).join('') : '<tr><td class="empty" colspan="7">No completed trades yet. A trade counts once its position is fully sold and Alpaca confirms the fills.</td></tr>';
    }
    // Announce new fills since the last refresh.
    if (state.seenFills) {
      var news = v.fills.filter(function (f) { return fresh[f.id]; });
      if (news.length) toast((news[0].side === 'buy' ? 'Bought ' : 'Sold ') + shares(news[0].qty) + ' ' + news[0].symbol + ' at ' + money(news[0].price) + (news.length > 1 ? ' and ' + (news.length - 1) + ' more' : ''));
    }
    state.seenFills = {};
    v.fills.forEach(function (f) { state.seenFills[f.id] = true; });
  }

  var WORD = { buy: 'Bought', skip: 'Skipped', wait: 'Waiting' };
  function renderLatest(d) {
    var x = d.decisions[0];
    $('latestLine').innerHTML = x
      ? '<span class="what ' + esc(x.outcome) + '">' + esc(WORD[x.outcome] || x.outcome) + ' ' + esc(x.symbol) + '</span> <span class="muted">' + esc(et(x.at)) + '</span><br>' + esc(x.reason)
      : '<span class="muted">Nothing decided yet. The system reads the news every 5 minutes and buys only when a story passes every check.</span>';
  }

  function renderFeed(d) {
    var items = d.decisions.filter(function (x) { return state.filter === 'all' || x.outcome === state.filter; });
    $('feed').innerHTML = items.length ? items.map(function (x) {
      return '<li><div class="top"><span><span class="what ' + esc(x.outcome) + '">' + esc(WORD[x.outcome] || x.outcome) + '</span> ' + esc(x.symbol) + '</span><span class="muted">' + esc(et(x.at)) + '</span></div>' +
        '<p>' + esc(x.reason) + '</p>' + (x.position_id ? '<button type="button" class="link" data-pos="' + x.position_id + '">See the full record</button>' : '') + '</li>';
    }).join('') : '<li class="muted">' + (d.decisions.length ? 'No decisions of this kind yet.' : 'No decisions yet. The system reads the news every 5 minutes.') + '</li>';
  }

  var NEWS_STATUS = { new: ['Waiting to be read', ''], interpreted: ['Trade idea found', 'idea'], no_idea: ['No trade idea', 'muted'], interpret_failed: ['Could not be read', 'warn'], expired: ['Too old to act on', 'muted'] };
  var SRC_LABEL = { alpaca_news: 'Alpaca news', sec_edgar: 'SEC', federal_reserve: 'Fed', bls: 'BLS' };
  function renderNews(d) {
    var n = d.news || { sources: [], items: [] };
    var stLabel = { ok: 'Working', degraded: 'Slow', unavailable: 'Blocked', not_configured: 'Not set up', unknown: 'Not checked yet' };
    $('sources').innerHTML = n.sources.map(function (s) {
      var cls = s.status === 'ok' ? 'ok' : (s.status === 'unavailable' || s.status === 'degraded') ? 'bad' : '';
      var home = safeUrl(s.home);
      return '<article class="src-card"><div class="src-top"><h3>' + esc(s.name) + '</h3><span class="st ' + cls + '">' + esc(stLabel[s.status] || s.status) + '</span></div>' +
        '<p>' + esc(s.what) + '</p>' +
        '<p class="src-stats"><span><b>' + (s.day || 0) + '</b> new in 24 h</span><span><b>' + (s.total || 0) + '</b> in total</span><span>' + (s.official ? 'Official source' : 'News wire') + '</span></p>' +
        (s.problem ? '<p class="src-problem">' + esc(s.problem) + '</p>' : (s.last_ok ? '<p class="muted small">Last read ' + esc(ago(s.last_ok)) + '</p>' : '')) +
        (home ? '<a class="small" href="' + esc(home) + '" target="_blank" rel="noopener noreferrer">Visit the source</a>' : '') + '</article>';
    }).join('');
    var srcs = ['all'].concat(n.sources.map(function (s) { return s.key; }));
    $('newsFilter').innerHTML = srcs.map(function (k) {
      return '<button type="button" data-src="' + k + '" aria-pressed="' + (state.newsSrc === k) + '">' + esc(k === 'all' ? 'All' : SRC_LABEL[k] || k) + '</button>';
    }).join('');
    var items = n.items.filter(function (x) { return state.newsSrc === 'all' || x.source === state.newsSrc; });
    $('news').tBodies[0].innerHTML = items.length ? items.map(function (x) {
      var u = safeUrl(x.url), st = NEWS_STATUS[x.status] || [x.status, ''];
      return '<tr><td>' + esc(etDay.format(new Date(x.seen_at))) + '<span class="sub">' + esc(etT(x.seen_at)) + '</span></td>' +
        '<td class="story">' + (u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(x.title) + '</a>' : esc(x.title)) +
        '<span class="sub">' + esc(x.publisher) + (x.copies > 1 ? ' · ' + x.copies + ' copies grouped' : '') + '</span></td>' +
        '<td class="hide-s">' + esc((x.symbols || []).join(', ') || 'Market-wide') + '</td>' +
        '<td><span class="nst ' + st[1] + '">' + esc(st[0]) + '</span></td></tr>';
    }).join('') : '<tr><td class="empty" colspan="4">No stories from this source yet.</td></tr>';
  }

  function renderSystem(d, v) {
    var label = { ok: 'Working', degraded: 'Slow', unavailable: 'Unavailable', not_configured: 'Not set up', unknown: 'Not checked yet' };
    $('services').innerHTML = d.health.map(function (h) {
      var cls = h.status === 'ok' ? 'ok' : (h.status === 'unavailable' || h.status === 'degraded') ? 'bad' : '';
      return '<li><span class="k">' + esc(h.label) + '</span><span class="st ' + cls + '">' + esc(label[h.status] || h.status) + (h.status === 'ok' && h.last_ok ? ', ' + esc(ago(h.last_ok)) : '') + '</span></li>';
    }).join('') || '<li class="muted">Not checked yet</li>';
    var s = (d.rules && d.rules.settings) || {};
    var P = function (x, dp) { return x === undefined ? null : (x * 100).toFixed(dp || 0) + '%'; };
    var rules = [
      ['Largest new buy', P(s.entry_pct_ceiling) ? 'up to ' + P(s.entry_pct_ceiling) + ' of the portfolio' : '5% of the portfolio, at most'],
      ['Any one stock', 'no more than ' + (P(s.max_name_pct) || '10%')],
      ['Cash kept aside', 'at least ' + (P(s.min_cash_reserve_pct) || '10%')],
      ['Daily loss limit', (P(s.daily_loss_limit_pct, 1) || '2.0%') + ', then buying pauses'],
      ['Longest hold', '3 trading days'],
      ['Borrowing and short selling', 'Off']
    ];
    $('rules').innerHTML = rules.map(function (r) { return '<li><span class="k">' + esc(r[0]) + '</span><span>' + esc(r[1]) + '</span></li>'; }).join('');
    var parts = [];
    parts.push(d.mode === 'demo' ? 'These figures come from a scripted test journey with a simulated broker.' : 'Figures come from confirmed Alpaca paper fills recorded in the database.');
    if (d.start.activated_at) parts.push('Trading started ' + et(d.start.activated_at) + ' with ' + usd.format(d.start.equity) + '.');
    parts.push('Cash and holdings were last checked with Alpaca ' + et(d.status.last_reconcile_at) + '.');
    if (v.l) parts.push('Prices on this page refresh from Alpaca every 15 seconds.');
    parts.push(d.totals.completed + ' completed trade' + (d.totals.completed === 1 ? '' : 's') + ' so far: a small sample, so treat any return as an observation, not proof of an edge.');
    $('about').textContent = parts.join(' ');
  }

  // "Needs your attention": the same first section as the morning email.
  function renderAttention(d) {
    var items = d.attention || (d.issues || []).map(function (t) { return { level: 'amber', title: t, detail: '' }; });
    var reds = items.filter(function (x) { return x.level === 'red'; }).length;
    var box = $('attn');
    box.className = 'attn' + (reds ? ' red' : items.length ? ' amber' : ' clear');
    $('attnCount').textContent = items.length ? items.length + (items.length === 1 ? ' item' : ' items') : '';
    $('attnList').innerHTML = items.length
      ? items.map(function (x) { return '<li class="' + (x.level === 'red' ? 'red' : 'amber') + '"><span class="mark" aria-hidden="true"></span><span><strong>' + esc(x.title) + '</strong>' + (x.detail ? ' ' + esc(x.detail) : '') + '</span></li>'; }).join('')
      : '<li class="ok"><span class="mark" aria-hidden="true"></span><span><strong>Nothing.</strong> No action needed from you.</span></li>';
    var st = d.status || {};
    var entries = st.entries_on === undefined ? st.trading_on : st.entries_on;
    $('attnStatus').textContent = d.mode === 'demo'
      ? 'Demo data: these are not live checks.'
      : 'Cash and positions last verified ' + (st.last_reconcile_at ? 'at ' + et(st.last_reconcile_at) : ': not yet') + '; new entries ' + (entries ? (st.market && st.market.level === 'half' ? 'enabled at half size (S&P 500 down ' + (-st.market.pct * 100).toFixed(2) + '%)' : 'enabled') : st.ai_down ? 'paused until Gemini responds' : st.market && st.market.level === 'paused' ? 'paused while the S&P 500 is down ' + (-st.market.pct * 100).toFixed(2) + '%' : 'paused') + '.';
    // The banner repeats urgent items on the other pages only.
    var urgent = items.filter(function (x) { return x.level === 'red'; });
    $('issues').hidden = !urgent.length || state.page === 'overview';
    $('issues').innerHTML = urgent.map(function (x) { return '<p>' + esc(x.title + '. ' + x.detail) + ' <a href="#/overview">Overview</a></p>'; }).join('');
  }

  function renderFresh() {
    var el = $('fresh'), txt = $('freshText');
    var v = view();
    if (state.failing && !state.dash) { el.className = 'fresh down'; txt.textContent = 'Cannot reach the portfolio data'; return; }
    if (!v) return;
    if (v.d.mode === 'demo') { el.className = 'fresh'; txt.textContent = 'Snapshot ' + et(v.d.account.as_of); return; }
    if (v.l) { el.className = 'fresh live'; txt.textContent = 'Live · updated ' + ago(v.l.at); return; }
    var age = v.d.account.as_of ? (Date.now() - new Date(v.d.account.as_of)) / 60000 : 999;
    el.className = 'fresh ' + (age < 12 ? 'live' : 'stale');
    txt.textContent = 'Checked with Alpaca ' + ago(v.d.account.as_of);
  }

  // ---------- chart ----------
  function renderChart(v) {
    var host = $('chart');
    var pts, base, foot;
    if (state.range === 'today') {
      pts = v.l && v.l.intraday.length ? v.l.intraday : todayFromCurve(v.d.curve);
      base = v.acct.last_equity;
      foot = base ? 'Dotted line: yesterday\'s close, ' + usd.format(base) + '.' : '';
    } else {
      pts = v.d.curve.slice();
      if (v.l && pts.length) pts.push({ t: v.l.at, v: v.l.account.equity });
      base = v.d.start.equity;
      foot = base ? 'Dotted line: starting value, ' + usd.format(base) + '.' : '';
    }
    $('chartFoot').textContent = foot;
    if (!pts || pts.length < 2) {
      host.innerHTML = '<div class="empty">' + (state.range === 'today' ? 'No values recorded yet today. The chart fills in as the market trades.' : 'The chart starts after the first few portfolio checks.') + '</div>';
      return;
    }
    drawLine(host, pts, base, {
      x: function (t) { return state.range === 'today' ? etTime.format(new Date(t)) : etDay.format(new Date(t)) + ' ' + etTime.format(new Date(t)); },
      y: function (v) { return usd0.format(v); },
      tip: function (p) { return '<b>' + usd.format(p.v) + '</b>' + esc(et(p.t)); }
    });
  }

  /** Line chart with a dotted reference line and hover read-out. pts: [{t, v}]. */
  function drawLine(host, pts, base, fmt) {
    var W = host.clientWidth || 600, H = host.clientHeight || 300, padL = 4, padR = fmt.padR || 64, padT = fmt.noAxis ? 6 : 10, padB = fmt.padB !== undefined ? fmt.padB : 26;
    var xs = pts.map(function (p) { return new Date(p.t).getTime(); });
    var ys = pts.map(function (p) { return p.v; });
    var lo = Math.min.apply(null, ys.concat(base ? [base] : [])), hi = Math.max.apply(null, ys.concat(base ? [base] : []));
    var ref = base || ys[0];
    var minSpan = ref * 0.004;
    if (hi - lo < minSpan) { var mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    var padY = (hi - lo) * 0.12; lo -= padY; hi += padY;
    var x0 = xs[0], x1 = xs[xs.length - 1] === x0 ? x0 + 1 : xs[xs.length - 1];
    function X(t) { return padL + (t - x0) / (x1 - x0) * (W - padL - padR); }
    function Y(val) { return padT + (hi - val) / (hi - lo) * (H - padT - padB); }
    var line = pts.map(function (p, i) { return (i ? 'L' : 'M') + X(xs[i]).toFixed(1) + ' ' + Y(p.v).toFixed(1); }).join(' ');
    var area = line + ' L' + X(x1).toFixed(1) + ' ' + (H - padB) + ' L' + X(x0).toFixed(1) + ' ' + (H - padB) + ' Z';
    var last = ys[ys.length - 1];
    var col = last >= ref ? 'var(--gain)' : 'var(--loss)';
    var ticks = [hi - padY, (hi + lo) / 2, lo + padY].map(function (val) {
      return '<text x="' + (W - padR + 10) + '" y="' + (Y(val) + 4).toFixed(1) + '" fill="var(--faint)" font-size="11">' + esc(fmt.y(val)) + '</text>';
    }).join('');
    var nX = Math.min(W < 520 ? 2 : 4, pts.length);
    var xl = '';
    for (var i = 0; i < nX; i++) {
      var t = x0 + (x1 - x0) * (i / Math.max(1, nX - 1));
      var anchor = i === 0 ? 'start' : i === nX - 1 ? 'end' : 'middle';
      xl += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 6) + '" fill="var(--faint)" font-size="11" text-anchor="' + anchor + '">' + esc(fmt.x(t)) + '</text>';
    }
    host.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true">' +
      (base ? '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + Y(base).toFixed(1) + '" y2="' + Y(base).toFixed(1) + '" stroke="var(--faint)" stroke-dasharray="3 4" stroke-width="1"/>' : '') +
      '<path d="' + area + '" fill="' + col + '" opacity="0.08"/>' +
      '<path d="' + line + '" fill="none" stroke="' + col + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle cx="' + X(x1).toFixed(1) + '" cy="' + Y(last).toFixed(1) + '" r="3.5" fill="' + col + '"/>' +
      (fmt.noAxis ? '' : ticks + xl) +
      '<line class="hx" y1="' + padT + '" y2="' + (H - padB) + '" stroke="var(--muted)" stroke-width="1" opacity="0"/>' +
      '<circle class="hd" r="4" fill="var(--ink)" opacity="0"/></svg><div class="tip" hidden></div>';
    var svg = host.querySelector('svg'), tip = host.querySelector('.tip'), hx = host.querySelector('.hx'), hd = host.querySelector('.hd');
    function move(ev) {
      var rect = svg.getBoundingClientRect();
      var px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
      var tx = x0 + (px - padL) / (W - padL - padR) * (x1 - x0);
      var k = 0, best = Infinity;
      xs.forEach(function (x, i) { var dd = Math.abs(x - tx); if (dd < best) { best = dd; k = i; } });
      var cx = X(xs[k]), cy = Y(ys[k]);
      hx.setAttribute('x1', cx); hx.setAttribute('x2', cx); hx.setAttribute('opacity', '0.5');
      hd.setAttribute('cx', cx); hd.setAttribute('cy', cy); hd.setAttribute('opacity', '1');
      tip.hidden = false;
      tip.innerHTML = fmt.tip(pts[k]);
      tip.style.left = Math.max(60, Math.min(rect.width - 60, cx)) + 'px';
      tip.style.top = (cy - 10) + 'px';
    }
    function leave() { tip.hidden = true; hx.setAttribute('opacity', '0'); hd.setAttribute('opacity', '0'); }
    svg.addEventListener('mousemove', move);
    svg.addEventListener('touchmove', move, { passive: true });
    svg.addEventListener('mouseleave', leave);
    svg.addEventListener('touchend', leave);
  }

  // ---------- markets ----------
  var num2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var SHORT_IX = { sp500: 'S&P 500', dow: 'Dow Jones', nasdaq: 'Nasdaq' };
  function renderMarkets() {
    var m = state.markets, host = $('indices');
    if (!m) return;
    if (!m.available) {
      $('mStatus').textContent = m.reason === 'not_configured' ? 'Market data needs the Alpaca keys in the site settings.' : 'Alpaca market data could not be reached. Retrying every 30 seconds.';
      host.innerHTML = ''; $('mNote').textContent = ''; return;
    }
    var sess = m.indices[0] && m.indices[0].session;
    $('mStatus').innerHTML = m.demo ? '<span class="kind demo">Demo data.</span> Made-up prices for the local preview; the live site uses Alpaca.'
      : m.market_open ? 'Market open · live prices, updated ' + esc(ago(m.at)) + '. Closes ' + esc(etT(m.next_close)) + ' ET.'
      : 'Market closed. ' + (m.range === '1d' && sess ? 'Showing the last session, ' + esc(etDay.format(new Date(sess + 'T17:00:00Z'))) + '. ' : '') + (m.next_open ? 'Opens ' + esc(et(m.next_open)) + '.' : '');
    host.innerHTML = m.indices.map(function (ix) {
      var ch = ix.change_pct;
      return '<article class="ix"><div class="ix-head"><h3 title="' + esc(ix.name) + '">' + esc(SHORT_IX[ix.key] || ix.name) + '</h3>' +
        '<p class="ix-chg ' + tone(ch) + '">' + (ch !== null ? pct(ch) : 'n/a') + '</p></div>' +
        '<p class="muted small ix-sub">' + esc(ix.etf) + ' ' + (ix.price !== null ? '$' + num2.format(ix.price) : '') + '</p>' +
        '<div class="chart ix-chart" data-ix="' + esc(ix.key) + '" role="img" aria-label="' + esc(ix.name) + ' over the session, ' + (ch !== null ? pct(ch) : 'change not available') + '"></div></article>';
    }).join('');
    m.indices.forEach(function (ix) {
      var c = host.querySelector('[data-ix="' + ix.key + '"]');
      if (!ix.points || ix.points.length < 2) { c.innerHTML = '<div class="empty">No prices for this range yet.</div>'; return; }
      drawLine(c, ix.points, ix.base, {
        padR: 6, padB: 4, noAxis: true,
        x: function (t) { return m.range === '1d' ? etTime.format(new Date(t)) : etDay.format(new Date(t)); },
        y: function (v) { return '$' + Math.round(v); },
        tip: function (p) { return '<b>$' + num2.format(p.v) + (ix.base ? ' · ' + pct(p.v / ix.base - 1) : '') + '</b>' + esc(m.range === '1d' ? et(p.t) : etDay.format(new Date(p.t))); }
      });
    });
    $('mNote').textContent = 'Each index is followed through the fund that tracks it (SPY, DIA, ONEQ), from the IEX feed. Dotted line: previous close. The S&P 500 move also sets new-buy size: half size below −1%, paused below −2%.';
  }
  function loadMarkets() {
    if (document.hidden || state.page !== 'overview') return Promise.resolve();
    return getJson('/api/markets?range=' + state.mrange).then(function (m) { state.markets = m; renderMarkets(); }, function () { state.markets = { available: false, reason: 'unreachable' }; renderMarkets(); });
  }

  function todayFromCurve(curve) {
    if (!curve.length) return [];
    var lastDay = etDay.format(new Date(curve[curve.length - 1].t));
    return curve.filter(function (p) { return etDay.format(new Date(p.t)) === lastDay; });
  }

  // ---------- trade detail ----------
  var lastFocus = null;
  function openTrade(id) {
    lastFocus = document.activeElement;
    $('sheetTitle').textContent = 'Loading trade';
    $('sheetBody').innerHTML = '<p class="muted" style="padding-top:16px">Loading…</p>';
    $('scrim').hidden = false; $('sheet').hidden = false;
    document.body.style.overflow = 'hidden';
    $('closeSheet').focus();
    getJson('/api/trade?id=' + encodeURIComponent(id)).then(renderTrade, function (e) {
      $('sheetBody').innerHTML = '<p style="padding-top:16px">This trade could not be loaded. ' + esc(e.message) + '</p>';
    });
  }
  function closeTrade() {
    $('scrim').hidden = true; $('sheet').hidden = true; document.body.style.overflow = '';
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function renderTrade(t) {
    $('sheetTitle').textContent = t.symbol + (t.status === 'closed' ? ' · completed trade' : ' · open position');
    var th = t.thesis || {}, h = '';
    var stat = t.status === 'closed'
      ? '<p class="headline ' + tone(t.pnl) + '">' + signed(t.pnl) + '</p><p class="muted">' + shares(t.qty) + ' shares bought at ' + money(t.avg_entry) + ' and sold at ' + money(t.avg_exit) + '. ' + esc(t.exit_reason || '') + '.</p>'
      : '<p class="headline">' + shares(t.qty) + ' shares at ' + money(t.avg_entry) + '</p><p class="muted">Open since ' + esc(et(t.opened_at)) + '. Planned sale by ' + esc(et(t.exit_by)) + ' at the latest.</p>';
    h += '<section>' + stat + '</section>';

    if (t.outcome) {
      var pr = { success: 'Yes, it beat ' + (t.outcome.benchmark || 'its benchmark'), fail: 'No, it trailed ' + (t.outcome.benchmark || 'its benchmark'), unscored: 'Not scored (benchmark prices missing)', pending: 'Not scored yet' };
      h += '<section><h3>How it turned out</h3><dl>' +
        '<dt>Made money</dt><dd class="' + (t.outcome.made_money ? 'gain' : 'loss') + '">' + (t.outcome.made_money ? 'Yes' : 'No') + '</dd>' +
        '<dt>Prediction held up</dt><dd>' + esc(pr[t.outcome.prediction] || t.outcome.prediction) + '</dd>' +
        (t.outcome.stock_return !== null ? '<dt>Stock vs benchmark</dt><dd>' + pct(t.outcome.stock_return) + ' vs ' + pct(t.outcome.benchmark_return) + '</dd>' : '') +
        (t.outcome.score_before !== null ? '<dt>Signal score</dt><dd>' + Math.round(t.outcome.score_before * 100) + '% → ' + Math.round(t.outcome.score_after * 100) + '%</dd>' : '') +
        (t.outcome.effect ? '<dt>Effect on next trades</dt><dd>' + esc(t.outcome.effect) + '</dd>' : '') + '</dl></section>';
    }

    h += '<section><h3>Why it bought</h3><p class="muted" style="font-size:13px">Recorded ' + esc(et(th.recorded_at)) + ', before the order. This record is never edited afterwards.</p><dl>' +
      row('What changed', th.what_changed) + row('Known before', th.baseline) + row('Why this company', th.exposure) + row('Business impact', th.impact) +
      row('Prediction', t.prediction && t.prediction.statement || th.prediction) + row('Main risk', th.uncertainty) + row('Would be wrong if', th.invalidation) + '</dl></section>';

    if (t.events.length) {
      h += '<section><h3>Evidence</h3>' + t.events.map(function (e) {
        var u = safeUrl(e.url);
        return '<div class="ev"><div class="src">' + esc(e.publisher) + ' · published ' + esc(et(e.published_at)) + (e.official ? ' · official source' : '') + '</div>' +
          (u ? '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(e.title) + '</a>' : '<span>' + esc(e.title) + '</span>') +
          (e.excerpt ? '<blockquote>' + esc(e.excerpt) + '</blockquote>' : '') + '</div>';
      }).join('') + '</section>';
    }

    if (t.checks.length) {
      h += '<section><h3>Checks before buying</h3><ul class="checks">' + t.checks.map(function (c) {
        return '<li><span class="' + (c.pass ? 'ok' : 'no') + '">' + (c.pass ? 'Passed' : 'Failed') + '</span><span>' + esc(c.detail || c.name) + '</span></li>';
      }).join('') + '</ul></section>';
    }

    var p = t.plan || {};
    h += '<section><h3>Size and exit plan</h3><dl>' +
      (t.sizing ? row('Shares bought', t.sizing.shares + ' (' + money(t.sizing.notional) + '), limited by ' + String(t.sizing.binding || '').replace(/_/g, ' ')) : '') +
      (p.stop_pct ? row('Stop loss', (p.stop_pct * 100).toFixed(1) + '% below the buy price') : '') +
      (p.target_pct ? row('Profit target', (p.target_pct * 100).toFixed(1) + '% above the buy price') : '') +
      row('Sell by', et(t.exit_by)) +
      (t.slippage ? row('Price paid vs expected', money(t.slippage.avg_fill) + ' vs ' + money(t.slippage.decision_price) + ' (' + signed(t.slippage.dollars) + ' in total)') : row('Price paid vs expected', 'Not available')) +
      (t.exit_detail ? row('Exit', t.exit_detail) : '') + '</dl></section>';

    h += '<section><h3>Orders and fills</h3><table class="mini"><thead><tr><th>Time (ET)</th><th>Action</th><th class="r">Shares</th><th class="r">Price</th></tr></thead><tbody>' +
      (t.fills.length ? t.fills.map(function (f) {
        return '<tr><td>' + esc(etFmt.format(new Date(f.at))) + '</td><td>' + (f.side === 'buy' ? 'Bought' : 'Sold') + '</td><td class="r">' + shares(f.qty) + '</td><td class="r">' + money(f.price) + '</td></tr>';
      }).join('') : '<tr><td colspan="4" class="muted">No fills yet</td></tr>') + '</tbody></table>' +
      '<p class="muted" style="font-size:13px;margin-top:10px">' + t.orders.map(function (o) {
        return esc((o.side === 'buy' ? 'Buy' : 'Sell') + ' order (' + o.purpose + '): ' + shares(o.qty) + ' shares, ' + (o.limit ? 'limit ' + money(o.limit) : 'market') + ', ' + o.status.replace(/_/g, ' '));
      }).join('<br>') + '</p></section>';

    $('sheetBody').innerHTML = h;
  }
  function row(k, v) { return v ? '<dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd>' : ''; }

  var toastTimer = null;
  function toast(msg) {
    var el = $('toast'); el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { el.hidden = true; }, 5000);
  }

  // ---------- events ----------
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-range]');
    if (b) { state.range = b.getAttribute('data-range'); document.querySelectorAll('[data-range]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); }); render(); return; }
    var l = e.target.closest('[data-list]');
    if (l) { state.list = l.getAttribute('data-list'); document.querySelectorAll('[data-list]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === l)); }); render(); return; }
    var f = e.target.closest('[data-filter]');
    if (f) { state.filter = f.getAttribute('data-filter'); document.querySelectorAll('[data-filter]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === f)); }); renderFeed(state.dash); return; }
    var mr = e.target.closest('[data-mrange]');
    if (mr) { state.mrange = mr.getAttribute('data-mrange'); document.querySelectorAll('[data-mrange]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === mr)); }); loadMarkets(); return; }
    var sb = e.target.closest('[data-src]');
    if (sb) { state.newsSrc = sb.getAttribute('data-src'); renderNews(state.dash); return; }
    if (e.target.closest('#menuBtn')) { toggleMenu(); return; }
    var p = e.target.closest('[data-pos]');
    if (p && p.getAttribute('data-pos')) { openTrade(p.getAttribute('data-pos')); return; }
    if (e.target.id === 'scrim') closeTrade();
  });
  $('closeSheet').addEventListener('click', closeTrade);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('sheet').hidden) closeTrade(); });
  var rz = null;
  window.addEventListener('resize', function () { clearTimeout(rz); rz = setTimeout(function () { render(); if (state.page === 'overview') renderMarkets(); }, 150); });

  // ---------- pages ----------
  function toggleMenu(open) {
    var side = $('side'), btn = $('menuBtn');
    var now = open === undefined ? !side.classList.contains('open') : open;
    side.classList.toggle('open', now);
    btn.setAttribute('aria-expanded', String(now));
  }
  function route(focus) {
    var page = (location.hash.match(/^#\/([a-z]+)/) || [])[1];
    if (PAGES.indexOf(page) < 0) page = 'overview';
    state.page = page;
    document.querySelectorAll('section.page').forEach(function (s) { s.hidden = s.getAttribute('data-page') !== page; });
    document.querySelectorAll('.nav a').forEach(function (a) {
      if (a.getAttribute('data-page') === page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    var title = document.querySelector('section.page[data-page="' + page + '"] .page-title');
    document.title = (page === 'overview' ? 'Anchorline Capital · Portfolio' : title.textContent + ' · Anchorline Capital');
    toggleMenu(false);
    var dv = view(); if (dv) renderAttention(dv.d);
    if (page === 'overview') { var v = view(); if (v) renderChart(v); }
    if (page === 'overview') { renderMarkets(); loadMarkets(); }
    if (focus) { window.scrollTo(0, 0); title.setAttribute('tabindex', '-1'); title.focus({ preventScroll: true }); }
  }
  window.addEventListener('hashchange', function () { route(true); });
  route(false);

  // ---------- polling ----------
  function loadDash() {
    return getJson('/api/dashboard').then(function (d) { state.dash = d; state.failing = false; render(); }, function () { state.failing = true; renderFresh(); });
  }
  function loadLive() {
    if (document.hidden) return Promise.resolve();
    return getJson('/api/live').then(function (l) { state.live = l; render(); }, function () { state.live = null; render(); });
  }
  loadDash().then(loadLive).then(function () { if (!state.markets) loadMarkets(); });
  setInterval(loadDash, DASH_EVERY);
  setInterval(loadLive, LIVE_EVERY);
  setInterval(renderFresh, 10000);
  setInterval(loadMarkets, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { loadDash(); loadLive(); loadMarkets(); } });
})();
