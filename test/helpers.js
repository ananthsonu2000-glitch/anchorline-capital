'use strict';
/**
 * Test harness. Every test runs the REAL application code (src/) in the same
 * vm runtime the demo uses, against an in-memory PGlite database (real
 * Postgres, emulating Neon's SQL-over-HTTP) and the FIXTURE FakeWorld.
 * Nothing here contacts Alpaca, Gemini, Neon, SEC, Fed, BLS or Gmail.
 */
const { PgSync } = require('../local/pg-bridge');
const { createRuntime, createProject, createClock } = require('../local/runtime');
const { FakeWorld } = require('../local/fake-world');
const demo = require('../fixtures/demo-scenario');

const et = demo.et;

/** Deep copy of the demo scenario with overrides (top-level keys replaced). */
function scenario(over) {
  const copy = JSON.parse(JSON.stringify(demo)); // functions (et) are dropped, then restored
  copy.et = et;
  return Object.assign(copy, over || {});
}

/** An empty world: no news, no filings, flat prices. */
function quietScenario(over) {
  return Object.assign({
    name: 'quiet (FIXTURE)', startCash: 100000, spreadBps: 2, defaultPrice: 100, prices: {}, filings: [], news: [], fed: [], pages: {},
    blsOk: true, emails: [], gemini: [], fillPlans: {}, staleQuotes: {}, et
  }, over || {});
}

/**
 * Create an isolated environment. Counts every order POST that reaches the
 * fake broker (accepted or not), so "zero duplicate orders" is measured at the
 * wire, not inferred from app state.
 */
function makeEnv(opts) {
  opts = opts || {};
  const pg = new PgSync();
  const clock = createClock(opts.start || et('2026-12-14', '07:00'));
  const world = new FakeWorld(opts.scenario || quietScenario(), clock);
  const project = createProject({ props: opts.props });
  const orderPosts = [];
  const origAlpaca = world.alpaca.bind(world);
  world.alpaca = (u, o) => {
    if (u.pathname === '/v2/orders' && (o.method || 'get').toLowerCase() === 'post') orderPosts.push(JSON.parse(o.payload).client_order_id);
    return origAlpaca(u, o);
  };
  const rt = (user) => createRuntime({ pg, world, project, clock, user });
  rt().setupDatabase();
  const env = {
    pg, clock, world, project, rt, orderPosts,
    q: (sql, params) => rt().Db.query(sql, params),
    one: (sql, params) => rt().Db.one(sql, params),
    activate(iso, startEquity) {
      clock.set(iso);
      rt().State.set('activation', { activated: true, activated_at: iso, by: 'test (FIXTURE)', start_equity: startEquity || 100000 }, 'test');
    },
    /** Advance to an ET time, let the fake market fill orders, then run one scheduler cycle in a FRESH runtime (a restart). */
    cycle(date, hm) {
      clock.set(et(date, hm));
      world.tick();
      return rt().Cycle.run({}); // the scheduler core; runCycle() adds only a rate limit
    },
    runCycles(cycles, hook) {
      const out = [];
      for (const [date, times] of cycles) {
        for (const hm of times) {
          if (hook) hook(date, hm, 'before');
          out.push(env.cycle(date, hm));
          if (hook) hook(date, hm, 'after');
        }
      }
      return out;
    },
    close() { pg.close(); }
  };
  return env;
}

/** The full demo journey, optionally with hooks around each cycle. */
function runDemo(hook, over) {
  const env = makeEnv({ scenario: scenario(over), start: et('2026-12-14', '07:00') });
  env.activate(demo.activation, demo.startCash);
  env.q("INSERT INTO family_allocations (family_id, label, share_pct, effective_at, source) VALUES ($1, $2, $3, $4, 'operator')",
    [demo.family.id, demo.family.label, demo.family.share_pct, demo.activation]);
  env.results = env.runCycles(demo.cycles, hook && ((d, h, w) => hook(env, d, h, w)));
  return env;
}

const failedSteps = (res) => (res.steps || []).filter((s) => !s.ok).map((s) => s.step);

module.exports = { et, scenario, quietScenario, makeEnv, runDemo, failedSteps, demo };
