/**
 * Evidence collection: SEC EDGAR, Federal Reserve, BLS, Alpaca news, Business Wire and PR Newswire
 * (watchlist companies' own releases only), EIA, BEA and Census releases.
 * Each source keeps a cursor so a missed cycle catches up without duplicating
 * events; (source, source_item_id) is unique in Neon. A failing source is
 * marked unavailable while the healthy ones continue.
 */
var Sources = (function () {
  var SEC_CIKS_PER_CYCLE = 10;
  var MAX_SEC_DOCS_PER_CYCLE = 6;

  function cursor(source) {
    var r = Db.one('SELECT cursor FROM source_cursors WHERE source = $1', [source]);
    return r ? r.cursor : null;
  }
  function saveCursor(source, value) {
    Db.query('INSERT INTO source_cursors (source, cursor, updated_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (source) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at',
      [source, JSON.stringify(value), Util.iso(Util.now())]);
  }
  // Cursors advance only after the collected events are safely stored, so a
  // failed write is retried next cycle instead of silently skipping events.
  var staged = {};
  function stageCursor(source, value) { staged[source] = value; }
  function commitCursor(source) { if (staged[source]) { saveCursor(source, staged[source]); delete staged[source]; } }

  function fetchText(url, service, accept) {
    var ua = Config.secUserAgent();
    var headers = { 'Accept': accept || '*/*' };
    if (ua) headers['User-Agent'] = ua;
    var resp = Relay.fetch(url, headers);
    var code = resp.getResponseCode();
    if ((code === 403 || code === 429) && Relay.canFallback(url)) { resp = Relay.fetch(url, headers, true); code = resp.getResponseCode(); }
    Health.usage(service, { error: code !== 200 });
    if (code !== 200) { var e = new Error(service + ' HTTP ' + code + (Relay.applies(url) ? ' via relay' : '') + ' for ' + url.split('?')[0]); e.status = code; throw e; }
    return resp.getContentText();
  }

  // ---------- SEC EDGAR ----------
  var ITEM_TYPES = { '2.02': 'earnings', '1.01': 'material_agreement', '2.01': 'acquisition', '2.05': 'restructuring',
    '2.06': 'impairment', '5.02': 'management_change', '7.01': 'company_update', '8.01': 'company_update', '1.05': 'cybersecurity' };

  /** EDGAR acceptanceDateTime is Eastern wall-clock time despite its trailing 'Z'. */
  function edgarAcceptance(s) {
    var m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(s || '');
    return m ? Ny.at(m[1], m[2]) : null;
  }

  /** Press-release exhibit (ex99, ex-99, exh99, exhibit99_1 …) of a filing's index.json, or null. */
  var EXHIBIT_RE = /ex(h|hibit)?[-_]?99/i;
  function exhibitIn(idx) {
    var f = (idx.directory && idx.directory.item || []).filter(function (x) { return EXHIBIT_RE.test(x.name) && /\.htm/i.test(x.name); })[0];
    return f ? f.name : null;
  }
  function articleText(n) { return Util.truncate(Util.stripHtml(n.content || n.summary || n.headline || ''), 8000); }

  function collectSec(watch) {
    var ua = Config.secUserAgent();
    if (!ua || !/@/.test(ua)) { var nc = new Error('SEC_USER_AGENT must include a contact email (SEC fair-access policy)'); nc.kind = 'not_configured'; throw nc; }
    var cur = cursor('sec_edgar') || { rotation: 0, seen: {} };
    var ciks = Object.keys(watch).filter(function (s) { return watch[s].cik; }).map(function (s) { return { symbol: s, cik: watch[s].cik }; });
    var start = cur.rotation % ciks.length;
    var batch = [];
    for (var i = 0; i < Math.min(SEC_CIKS_PER_CYCLE, ciks.length); i++) batch.push(ciks[(start + i) % ciks.length]);
    var items = [], docs = 0;
    var firstRunFloor = new Date(Util.now().getTime() - 24 * 3600 * 1000);
    batch.forEach(function (c) {
      var padded = ('0000000000' + c.cik).slice(-10);
      var json = JSON.parse(fetchText('https://data.sec.gov/submissions/CIK' + padded + '.json', 'sec_edgar', 'application/json'));
      Utilities.sleep(150); // stay far below 10 requests/second
      var r = json.filings && json.filings.recent;
      if (!r) return;
      var lastSeen = cur.seen[c.cik] ? new Date(cur.seen[c.cik]) : firstRunFloor;
      var newest = lastSeen;
      // EDGAR lists newest first; process oldest-first so the cursor never skips a filing.
      var pending = [];
      for (var j = 0; j < r.form.length; j++) {
        if (r.form[j] !== '8-K') continue;
        var acceptedAt = edgarAcceptance(r.acceptanceDateTime[j]);
        if (acceptedAt && acceptedAt > lastSeen) pending.push({ k: j, accepted: acceptedAt });
      }
      pending.sort(function (a, b) { return a.accepted - b.accepted; });
      for (var pi = 0; pi < pending.length; pi++) {
        if (docs >= MAX_SEC_DOCS_PER_CYCLE) break; // the rest is caught next cycle: cursor stops at the last processed filing
        var k = pending[pi].k, accepted = pending[pi].accepted;
        var acc = r.accessionNumber[k], accPlain = acc.replace(/-/g, '');
        var base = 'https://www.sec.gov/Archives/edgar/data/' + Number(c.cik) + '/' + accPlain + '/';
        var docName = r.primaryDocument[k];
        try {
          var idx = JSON.parse(fetchText(base + 'index.json', 'sec_edgar', 'application/json'));
          Utilities.sleep(150);
          var ex = exhibitIn(idx);
          if (ex) docName = ex;
        } catch (e) { /* fall back to the primary document */ }
        var text = Util.stripHtml(fetchText(base + docName, 'sec_edgar', 'text/html'));
        Utilities.sleep(150);
        docs++;
        var itemCodes = String(r.items[k] || '').split(',').map(function (x) { return x.trim(); }).filter(String);
        var type = 'company_update';
        itemCodes.forEach(function (code) { if (ITEM_TYPES[code] && type === 'company_update') type = ITEM_TYPES[code]; });
        items.push({
          source: 'sec_edgar', source_item_id: acc, url: base + docName, publisher: 'SEC EDGAR (' + c.symbol + ' Form 8-K)',
          title: c.symbol + ' Form 8-K: items ' + itemCodes.join(', '), published_at: accepted.toISOString(),
          excerpt: Util.truncate(text, 12000), symbols: [c.symbol], event_type: type, is_official: true, cluster_hint: 'sec:' + acc
        });
        if (accepted > newest) newest = accepted;
      }
      cur.seen[c.cik] = newest.toISOString();
    });
    cur.rotation = (start + batch.length) % ciks.length;
    stageCursor('sec_edgar', cur);
    return items;
  }

  // ---------- RSS (Federal Reserve, BLS) ----------
  function parseRss(xml) {
    var out = [];
    var re = /<item\b[\s\S]*?<\/item>/gi, m;
    function tag(block, name) {
      var mm = new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i').exec(block);
      if (!mm) return '';
      return mm[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
    }
    while ((m = re.exec(xml))) {
      out.push({ title: Util.stripHtml(tag(m[0], 'title')), link: tag(m[0], 'link'), guid: tag(m[0], 'guid'),
        pubDate: tag(m[0], 'pubDate') || tag(m[0], 'dc:date'), description: Util.stripHtml(tag(m[0], 'description')) });
    }
    return out;
  }

  function classifyFed(title) {
    if (/FOMC|federal funds|monetary policy|policy rate|discount rate/i.test(title)) return 'fed_rates';
    return 'fed_other';
  }
  function classifyBls(title) {
    if (/consumer price|producer price|CPI|PPI|import\/export price|employment cost/i.test(title)) return 'inflation';
    if (/employment situation|job openings|unemployment|jobless|payroll|JOLTS/i.test(title)) return 'employment';
    return 'bls_other';
  }

  function collectRss(source, url, publisher, classify, fetchBody) {
    var cur = cursor(source) || { last_pub: new Date(Util.now().getTime() - 24 * 3600 * 1000).toISOString() };
    var items = parseRss(fetchText(url, source, 'application/rss+xml, application/xml, text/xml, */*;q=0.1'));
    var lastPub = new Date(cur.last_pub), newest = lastPub, out = [], fetched = 0;
    items.forEach(function (it) {
      var pub = new Date(it.pubDate);
      if (isNaN(pub.getTime()) || pub <= lastPub) return;
      var type = classify(it.title);
      var body = it.description;
      if (fetchBody && fetched < 3 && type.indexOf('_other') < 0) {
        try { body = Util.stripHtml(fetchText(it.link, source, 'text/html')); fetched++; } catch (e) { /* keep description */ }
      }
      out.push({ source: source, source_item_id: it.guid || it.link, url: it.link, publisher: publisher, title: it.title,
        published_at: pub.toISOString(), excerpt: Util.truncate(body, 6000), symbols: [], event_type: type, is_official: true });
      if (pub > newest) newest = pub;
    });
    stageCursor(source, { last_pub: newest.toISOString() });
    return out;
  }

  // ---------- Press-release wires and statistical agencies ----------
  var WIRE_FEEDS = {
    business_wire: { url: 'https://feed.businesswire.com/rss/home/?rss=G1QFDERJXkJeEFtRXw==', publisher: 'Business Wire', marker: /\(BUSINESS WIRE\)\s*-+\s*/i },
    pr_newswire: { url: 'https://www.prnewswire.com/rss/news-releases-list.rss', publisher: 'PR Newswire', marker: /\/PRNewswire\/\s*-+\s*/i }
  };

  function normName(s) { return String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9&]+/g, ' ').trim(); }

  /**
   * The watchlist company that ISSUED a release, or null. A release counts for a company only
   * when its own name opens the text after the dateline ("NEW YORK--(BUSINESS WIRE)--Pfizer
   * Inc. today…") or its own ticker is quoted there ("(NYSE: PFE)"). A release by a supplier
   * or partner that only mentions the company (an SLB contract "from ExxonMobil") does not.
   */
  function issuerOf(text, marker, watch) {
    var m = marker.exec(text);
    var lead = m ? text.slice(m.index + m[0].length, m.index + m[0].length + 220) : text.slice(0, 220);
    var leadN = normName(lead);
    var found = null;
    Object.keys(watch).forEach(function (sym) {
      if (found) return;
      var names = [watch[sym].name].concat(Config.ISSUER_ALIASES[sym] || []);
      var byName = names.some(function (n) { var nn = normName(n); return nn && (leadN === nn || leadN.indexOf(nn + ' ') === 0); });
      var firstClause = lead.split(/\btoday\b|\bannounced\b|,\s+(?:a|an|the)\s/i)[0];
      var byTicker = new RegExp('\\((?:NYSE|NASDAQ|Nasdaq|NYSE American|Cboe)[^)]{0,12}:\\s*' + sym.replace('.', '\\.') + '\\)').test(firstClause);
      if (byName || byTicker) found = sym;
    });
    return found;
  }

  function collectWire(source, watch) {
    var f = WIRE_FEEDS[source];
    var cur = cursor(source) || { last_pub: new Date(Util.now().getTime() - 24 * 3600 * 1000).toISOString(), seen: [] };
    var items = parseRss(fetchText(f.url, source, 'application/rss+xml, application/xml, text/xml, */*;q=0.1'));
    var lastPub = new Date(cur.last_pub), newest = lastPub, seen = cur.seen || [], out = [], fetched = 0;
    items.forEach(function (it) {
      var pub = new Date(it.pubDate), id = it.guid || it.link;
      if (isNaN(pub.getTime()) || pub < lastPub || seen.indexOf(id) >= 0) return;
      if (pub > newest) newest = pub;
      seen.push(id);
      var sym = issuerOf(it.description || it.title, f.marker, watch);
      if (!sym) return; // not issued by a watchlist company
      var body = it.description;
      if (fetched < 3 && it.link) {
        try {
          var full = Util.stripHtml(fetchText(it.link.replace(/^http:/, 'https:'), source, 'text/html'));
          if (full && full.length > body.length) { var i = full.search(f.marker); body = i >= 0 ? full.slice(Math.max(0, i - 120)) : full; }
          fetched++;
        } catch (e) { /* keep the feed summary */ }
      }
      out.push({ source: source, source_item_id: id, url: it.link.replace(/^http:/, 'https:'), publisher: f.publisher + ' (' + watch[sym].name + ' release)',
        title: it.title, published_at: pub.toISOString(), excerpt: Util.truncate(body, 8000), symbols: [sym], event_type: classifyNews(it.title), is_official: true });
    });
    stageCursor(source, { last_pub: newest.toISOString(), seen: seen.slice(-400) });
    return out;
  }

  function classifyEia(title) {
    return /outlook|forecast|price|production|inventor|stocks|supply|demand|storage|gasoline|crude|natural gas|oil/i.test(title) ? 'energy' : 'energy_other';
  }
  function classifyBea(title) {
    if (/personal income and outlays|PCE price|price index/i.test(title)) return 'inflation';
    if (/gross domestic product|\bGDP\b|corporate profits/i.test(title) && !/by state|by county|metropolitan/i.test(title)) return 'growth';
    if (/international trade|trade in goods/i.test(title)) return 'trade_policy';
    return 'bea_other';
  }
  function classifyCensus(title) {
    if (/retail|food services/i.test(title)) return 'consumer_demand';
    if (/durable goods|manufactur|factory|construction|housing|new residential|wholesale|business inventories/i.test(title)) return 'industry';
    if (/international trade/i.test(title)) return 'trade_policy';
    return 'census_other';
  }

  /** Agency feeds: one event per release; Census reuses a guid per series, so the id adds the date. */
  function collectAgency(source, url, publisher, classify, base) {
    var cur = cursor(source) || { last_pub: new Date(Util.now().getTime() - 24 * 3600 * 1000).toISOString() };
    var items = parseRss(fetchText(url, source, 'application/rss+xml, application/xml, text/xml, */*;q=0.1'));
    var lastPub = new Date(cur.last_pub), newest = lastPub, out = [];
    items.forEach(function (it) {
      var pub = new Date(it.pubDate);
      if (isNaN(pub.getTime()) || pub <= lastPub) return;
      var link = /^https?:/.test(it.link) ? it.link : (base + it.link);
      out.push({ source: source, source_item_id: (it.guid || link) + '|' + pub.toISOString(), url: link, publisher: publisher, title: it.title,
        published_at: pub.toISOString(), excerpt: Util.truncate(it.description, 6000), symbols: [], event_type: classify(it.title), is_official: true });
      if (pub > newest) newest = pub;
    });
    stageCursor(source, { last_pub: newest.toISOString() });
    return out;
  }

  // ---------- Alpaca news ----------
  function classifyNews(headline) {
    if (/guidance|outlook|forecast/i.test(headline)) return 'guidance';
    if (/earnings|results|quarter|revenue|sales|EPS|profit/i.test(headline)) return 'earnings';
    if (/acquire|acquisition|merger|deal/i.test(headline)) return 'acquisition';
    if (/FDA|approval|trial/i.test(headline)) return 'regulatory';
    if (/lawsuit|court|ruling|verdict|dismiss|settle/i.test(headline)) return 'legal';
    return 'company_news';
  }

  function collectAlpacaNews(watch) {
    var cur = cursor('alpaca_news') || { last: new Date(Util.now().getTime() - 18 * 3600 * 1000).toISOString(), seen_ids: [] };
    var res = Alpaca.news(Object.keys(watch), cur.last, 50);
    var out = [], newest = cur.last, seen = cur.seen_ids || [];
    (res.news || []).forEach(function (n) {
      if (seen.indexOf(String(n.id)) >= 0) return;
      var syms = (n.symbols || []).filter(function (s) { return watch[s]; });
      if (!syms.length) return;
      out.push({ source: 'alpaca_news', source_item_id: String(n.id), url: n.url || ('https://alpaca.markets/news/' + n.id),
        publisher: (n.source || 'alpaca') + (n.author ? ' / ' + n.author : ''), title: n.headline,
        published_at: new Date(n.created_at).toISOString(), excerpt: articleText(n),
        symbols: syms, event_type: classifyNews(n.headline), is_official: false });
      if (n.created_at > newest) newest = n.created_at;
      seen.push(String(n.id));
    });
    stageCursor('alpaca_news', { last: newest, seen_ids: seen.slice(-300) });
    return out;
  }

  var COLLECTORS = [
    { name: 'sec_edgar', run: function (w) { return collectSec(w); } },
    { name: 'federal_reserve', run: function () { return collectRss('federal_reserve', 'https://www.federalreserve.gov/feeds/press_all.xml', 'Federal Reserve Board', classifyFed, true); } },
    { name: 'bls', run: function () { return collectRss('bls', 'https://www.bls.gov/feed/bls_latest.rss', 'U.S. Bureau of Labor Statistics', classifyBls, false); } },
    { name: 'alpaca_news', run: function (w) { return collectAlpacaNews(w); } },
    { name: 'business_wire', run: function (w) { return collectWire('business_wire', w); } },
    { name: 'pr_newswire', run: function (w) { return collectWire('pr_newswire', w); } },
    { name: 'eia', run: function () { return collectAgency('eia', 'https://www.eia.gov/rss/press_rss.xml', 'U.S. Energy Information Administration', classifyEia, 'https://www.eia.gov'); } },
    { name: 'bea', run: function () { return collectAgency('bea', 'https://apps.bea.gov/rss/rss.xml', 'U.S. Bureau of Economic Analysis', classifyBea, 'https://www.bea.gov'); } },
    { name: 'census', run: function () { return collectAgency('census', 'https://www.census.gov/economic-indicators/indicator.xml', 'U.S. Census Bureau', classifyCensus, 'https://www.census.gov'); } }
  ];

  /** Collect from every source; one failure never stops the others. */
  function collectAll() {
    var watch = Config.watchlistMap();
    var summary = {};
    COLLECTORS.forEach(function (c) {
      try {
        var items = c.run(watch);
        var stored = Events.ingest(items);
        commitCursor(c.name);
        Health.record(c.name, 'ok', null, { items: items.length, new_events: stored.inserted, grouped: stored.grouped });
        summary[c.name] = { status: 'ok', items: items.length, new_events: stored.inserted, grouped: stored.grouped };
      } catch (e) {
        var st = e.kind === 'not_configured' ? 'not_configured' : 'unavailable';
        Health.record(c.name, st, Util.errMessage(e));
        summary[c.name] = { status: st, error: Util.errMessage(e) };
      }
    });
    return summary;
  }

  /**
   * Operator re-review. Finds stories from inside the freshness window that the
   * model judged on incomplete text (Alpaca headline/summary only, or an 8-K
   * cover page instead of its press-release exhibit) or never judged (failed
   * during the Gemini outage), re-reads the full text, and puts them back in the
   * queue. They then go through exactly the same model + code checks as any new
   * story. Earlier decisions stay on record; each text change is audited.
   */
  function reviewMissed() {
    var policy = Config.policy();
    var since = new Date(Util.now().getTime() - policy.max_event_age_hours * 3600 * 1000).toISOString();
    var clusters = Db.query("SELECT cluster_key, status, title FROM event_clusters WHERE status IN ('no_idea', 'interpret_failed') AND first_published_at >= $1 ORDER BY first_published_at", [since]);
    var out = { window_start: since, checked: clusters.length, refreshed: 0, requeued: 0, unchanged: 0, items: [] };
    if (!clusters.length) return out;
    // Full article text for every watchlist story in the window (paged).
    var full = {};
    var syms = Db.query('SELECT symbol FROM watchlist').map(function (w) { return w.symbol; });
    var token = null, pages = 0;
    do {
      var res = Alpaca.news(syms, since, 50, token);
      (res.news || []).forEach(function (n) { full[String(n.id)] = n; });
      token = res.next_page_token; pages++;
    } while (token && pages < 10);
    clusters.forEach(function (c) {
      var improved = false;
      Db.query('SELECT id, source, source_item_id, url, excerpt FROM events WHERE cluster_key = $1', [c.cluster_key]).forEach(function (e) {
        var text = null, url = e.url;
        if (e.source === 'alpaca_news' && full[e.source_item_id]) text = articleText(full[e.source_item_id]);
        if (e.source === 'sec_edgar' && !EXHIBIT_RE.test(e.url)) {
          var base = e.url.replace(/[^\/]+$/, '');
          try {
            var ex = exhibitIn(JSON.parse(fetchText(base + 'index.json', 'sec_edgar', 'application/json')));
            Utilities.sleep(150);
            if (ex) { url = base + ex; text = Util.truncate(Util.stripHtml(fetchText(url, 'sec_edgar', 'text/html')), 12000); Utilities.sleep(150); }
          } catch (err) { /* keep what we have */ }
        }
        if (text && text.length > String(e.excerpt || '').length + 200) {
          Db.query('UPDATE events SET excerpt = $2, url = $3 WHERE id = $1', [e.id, text, url]);
          State.audit('operator', 'evidence_refreshed', { event_id: Number(e.id), cluster_key: c.cluster_key, old_url: e.url, new_url: url, old_chars: String(e.excerpt || '').length, new_chars: text.length });
          improved = true;
        }
      });
      if (improved || c.status === 'interpret_failed') {
        Db.query("UPDATE event_clusters SET status = 'new', attempts = 0 WHERE cluster_key = $1 AND status IN ('no_idea', 'interpret_failed')", [c.cluster_key]);
        out.requeued++; if (improved) out.refreshed++;
        out.items.push((improved ? 'full text re-read: ' : 'retry after failure: ') + c.title);
      } else out.unchanged++;
    });
    State.audit('operator', 'review_missed_stories', { window_start: since, checked: out.checked, refreshed: out.refreshed, requeued: out.requeued });
    return out;
  }

  return { reviewMissed: reviewMissed, collectAll: collectAll, _issuerOf: issuerOf, _classifyBea: classifyBea, _classifyCensus: classifyCensus, _parseRss: parseRss, _classifyFed: classifyFed, _classifyBls: classifyBls, _edgarAcceptance: edgarAcceptance };
})();

/** Event storage and syndication grouping. */
var Events = (function () {
  var STOP = { the: 1, a: 1, an: 1, of: 1, to: 1, in: 1, on: 1, for: 1, and: 1, with: 1, as: 1, at: 1, by: 1, its: 1, is: 1, from: 1, after: 1, says: 1, report: 1, reports: 1 };

  function tokens(title) {
    return Util.normalizeText(title).replace(/[^a-z0-9% ]/g, ' ').split(' ').filter(function (w) { return w.length > 1 && !STOP[w]; });
  }

  function jaccard(a, b) {
    var sa = {}, sb = {}, inter = 0, uni = 0, k;
    a.forEach(function (x) { sa[x] = 1; }); b.forEach(function (x) { sb[x] = 1; });
    for (k in sa) { uni++; if (sb[k]) inter++; }
    for (k in sb) if (!sa[k]) uni++;
    return uni ? inter / uni : 0;
  }

  var MENTION_WORDS = { earnings: /earnings|results|quarter|sales|revenue|comparable|eps/i, guidance: /guidance|outlook/i,
    acquisition: /acquir|merger|deal/i, management_change: /ceo|cfo|chief|resign|appoint/i, company_update: /announce|update|sales/i };

  /** Find an existing cluster this item repeats (syndicated copy or mention of the same filing). */
  function findCluster(item) {
    var pub = new Date(item.published_at).getTime();
    var since = new Date(pub - 36 * 3600 * 1000).toISOString();
    var rows = Db.query('SELECT cluster_key, title, event_type, symbols, first_published_at FROM event_clusters WHERE first_published_at >= $1 ORDER BY first_published_at', [since]);
    var tk = tokens(item.title), best = null, bestScore = 0;
    var itemIsFiling = item.source === 'sec_edgar';
    rows.forEach(function (c) {
      var overlap = item.symbols.length === 0 ? (c.symbols.length === 0) : item.symbols.some(function (s) { return c.symbols.indexOf(s) >= 0; });
      if (!overlap) return;
      var clusterIsFiling = c.cluster_key.indexOf('sec:') === 0;
      if (itemIsFiling && clusterIsFiling) return; // two filings are never copies of each other
      var score = jaccard(tk, tokens(c.title));
      var gapH = (pub - new Date(c.first_published_at).getTime()) / 3600000;
      // A news story about a filing, published after it, is a mention of the same event.
      if (clusterIsFiling && !itemIsFiling && MENTION_WORDS[c.event_type] && MENTION_WORDS[c.event_type].test(item.title) && gapH >= 0) score = Math.max(score, 0.6);
      // A filing that arrives after news coverage of it joins that event rather than creating a twin.
      if (itemIsFiling && !clusterIsFiling && MENTION_WORDS[item.event_type] && MENTION_WORDS[item.event_type].test(c.title) && Math.abs(gapH) <= 12) score = Math.max(score, 0.6);
      // A press release and a news rewrite of it (or the reverse) for the same company, within
      // 12 hours, share fewer exact words; a lower bar keeps the rewrite from counting as
      // independent evidence.
      var wire = /^(business_wire|pr_newswire):/;
      if (item.symbols.length && (wire.test(item.source + ':') !== wire.test(c.cluster_key)) && Math.abs(gapH) <= 12 && score >= 0.3) score = Math.max(score, 0.5);
      if (score > bestScore) { bestScore = score; best = c; }
    });
    return bestScore >= 0.5 ? best.cluster_key : null;
  }

  function ingest(items) {
    var inserted = 0, grouped = 0;
    items.forEach(function (it) {
      var exists = Db.one('SELECT id FROM events WHERE source = $1 AND source_item_id = $2', [it.source, it.source_item_id]);
      if (exists) return;
      var key = findCluster(it);
      var isNew = !key;
      if (!key) key = it.cluster_hint || (it.source + ':' + Util.sha256Hex(it.source + '|' + it.source_item_id).slice(0, 16));
      var seen = Util.iso(Util.now());
      var row = Db.one(
        'INSERT INTO events (source, source_item_id, url, publisher, title, published_at, first_seen_at, excerpt, symbols, event_type, cluster_key, is_official) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (source, source_item_id) DO NOTHING RETURNING id',
        [it.source, it.source_item_id, it.url, it.publisher, it.title, it.published_at, seen, it.excerpt, it.symbols, it.event_type, key, !!it.is_official]);
      if (!row) return;
      inserted++;
      if (isNew) {
        Db.query('INSERT INTO event_clusters (cluster_key, primary_event_id, title, event_type, symbols, first_published_at, first_seen_at, copies, publishers) ' +
          'VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8) ON CONFLICT (cluster_key) DO NOTHING',
          [key, row.id, it.title, it.event_type, it.symbols, it.published_at, seen, [it.publisher]]);
      } else {
        grouped++;
        Db.query('UPDATE event_clusters SET copies = copies + 1, publishers = array_append(publishers, $2) WHERE cluster_key = $1', [key, it.publisher]);
      }
    });
    return { inserted: inserted, grouped: grouped };
  }

  function clusterEvents(key) {
    return Db.query('SELECT * FROM events WHERE cluster_key = $1 ORDER BY is_official DESC, published_at ASC', [key]);
  }

  return { ingest: ingest, clusterEvents: clusterEvents, _tokens: tokens, _jaccard: jaccard };
})();
