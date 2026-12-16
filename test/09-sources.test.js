'use strict';
// Press-release wires and agency feeds: own releases only, macro typing, no duplicates, relay fallback.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, quietScenario, et } = require('./helpers');

const BW = '(BUSINESS WIRE)--';
const feeds = (pubUtc) => ({
  business_wire: [
    { title: 'Pfizer Raises 2027 Revenue Guidance', link: 'http://www.businesswire.com/news/home/1/en/pfizer', pubUtc,
      description: 'NEW YORK--' + BW + 'Pfizer Inc. (NYSE: PFE) today raised its full-year 2027 revenue guidance to $64.0 billion from $61.5 billion.' },
    { title: 'SLB Awarded Seventh Contract by ExxonMobil Guyana', link: 'http://www.businesswire.com/news/home/2/en/slb', pubUtc,
      description: 'HOUSTON--' + BW + 'SLB (NYSE: SLB) announced that ExxonMobil Guyana awarded it a contract for the Hammerhead project.' },
    { title: 'Meta Materials Announces Financing', link: 'http://www.businesswire.com/news/home/3/en/mmat', pubUtc,
      description: 'HALIFAX--' + BW + 'Meta Materials Inc. announced a financing.' }
  ],
  pr_newswire: [
    { title: 'Caterpillar Declares Quarterly Dividend', link: 'https://www.prnewswire.com/news-releases/cat-1.html', pubUtc,
      description: 'IRVING, Texas, Dec. 14, 2026 /PRNewswire/ -- The board of Caterpillar Inc. (NYSE: CAT) voted to maintain the dividend.' }
  ],
  eia: [{ title: 'EIA expects crude oil prices to fall in 2027', link: '/pressroom/releases/press600.php', pubUtc, description: 'EIA forecasts Brent averaging $58/b in 2027.' }],
  bea: [
    { title: 'Gross Domestic Product, Third Quarter 2026 (Second Estimate)', link: 'https://www.bea.gov/news/2026/gdp-q3', pubUtc, description: 'Real GDP increased at an annual rate of 3.1 percent.' },
    { title: 'Personal Income by County, 2025', link: 'https://www.bea.gov/news/2026/county', pubUtc, description: 'County income.' }
  ],
  census: [{ title: 'Advance Monthly Sales for Retail Trade and Food Services', link: 'https://www.census.gov/retail/index.html', guid: 'marts', pubUtc, description: 'November retail sales were up 0.4 percent.' }]
});

test('wires keep only releases issued by a watchlist company; agency releases are typed for the macro map; a second run adds nothing', () => {
  const e = makeEnv({ scenario: quietScenario({ feeds: feeds('2026-12-14T12:00:00Z') }) });
  try {
    e.clock.set(et('2026-12-14', '07:30'));
    const r = e.rt().Sources.collectAll();
    for (const s of ['business_wire', 'pr_newswire', 'eia', 'bea', 'census']) assert.equal(r[s].status, 'ok', s + ' ' + JSON.stringify(r[s]));
    const ev = e.q('SELECT source, symbols, event_type, is_official, url FROM events ORDER BY source, id');
    const wire = ev.filter((x) => x.source === 'business_wire' || x.source === 'pr_newswire');
    assert.deepEqual(wire.map((x) => x.symbols.join(',')), ['PFE', 'CAT']);   // SLB (mentions Exxon) and Meta Materials are not watchlist issuers
    assert.ok(wire.every((x) => x.is_official && x.url.startsWith('https://')));
    assert.equal(wire[0].event_type, 'guidance');
    const types = Object.fromEntries(ev.filter((x) => !x.symbols.length).map((x) => [x.source + ':' + x.event_type, 1]));
    assert.ok(types['eia:energy'] && types['bea:growth'] && types['bea:bea_other'] && types['census:consumer_demand'], JSON.stringify(types));
    assert.ok(ev.find((x) => x.source === 'eia').url.startsWith('https://www.eia.gov/pressroom/'));
    const n = ev.length;
    e.clock.set(et('2026-12-14', '07:35'));
    e.rt().Sources.collectAll();
    assert.equal(e.q('SELECT count(*)::int AS n FROM events')[0].n, n);
  } finally { e.close(); }
});

test('issuer check: own name or own ticker right after the dateline counts; a mention later in the text does not', () => {
  const e = makeEnv();
  try {
    const rt = e.rt(), w = rt.Config.watchlistMap(), m = /\(BUSINESS WIRE\)\s*-+\s*/i;
    assert.equal(rt.Sources._issuerOf('NEW YORK--' + BW + 'The Home Depot, Inc. today reported…', m, w), 'HD');
    assert.equal(rt.Sources._issuerOf('ATLANTA--' + BW + 'United Parcel Service (NYSE: UPS) today…', m, w), 'UPS');
    assert.equal(rt.Sources._issuerOf('BOSTON--' + BW + 'Acme Robotics, a supplier to Tesla and Caterpillar, today…', m, w), null);
    assert.equal(rt.Sources._issuerOf('BOSTON--' + BW + 'Applebee\'s Neighborhood Grill today…', m, w), null);
  } finally { e.close(); }
});

test('a wire feed that refuses Google (403) is fetched through the relay instead', () => {
  const e = makeEnv({ props: { APP_ENV: 'paper' }, scenario: quietScenario({ feeds: feeds('2026-12-14T12:00:00Z') }) });
  try {
    const w = e.world, orig = w.feeds.bind(w);
    let direct = 0;
    w.feeds = (u, o) => { if (u.host === 'feed.businesswire.com' && ++direct === 1) return { getResponseCode: () => 403, getContentText: () => 'blocked', getHeaders: () => ({}) }; return orig(u, o); };
    e.clock.set(et('2026-12-14', '07:30'));
    const before = w.relayCalls || 0;
    const r = e.rt().Sources.collectAll();
    assert.equal(r.business_wire.status, 'ok', JSON.stringify(r.business_wire) + ' relay=' + (w.relayCalls||0));
    assert.ok((w.relayCalls || 0) > before, 'went through the relay');
    assert.equal(e.q("SELECT count(*)::int AS n FROM events WHERE source = 'business_wire'")[0].n, 1);
  } finally { e.close(); }
});
