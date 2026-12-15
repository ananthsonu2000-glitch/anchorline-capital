/**
 * The five-minute scheduler cycle (installable time-driven trigger → runCycle).
 *
 * Order matters:
 *   lock → environment guard → reconcile → inbox → daily-loss check → exits →
 *   news → interpret (Gemini) → entry decisions → morning report.
 *
 * Overlap protection is layered: Apps Script LockService, a lease row in Neon
 * (survives a lock-service fault and works across executions), and finally
 * database uniqueness on positions and order intents.
 */
var Lease = (function () {
  function acquire(holder, minutes) {
    var now = Util.now();
    var r = Db.one(
      'INSERT INTO scheduler_lease (id, holder, expires_at) VALUES (1, $1, $2) ' +
      'ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at ' +
      'WHERE scheduler_lease.expires_at IS NULL OR scheduler_lease.expires_at < $3 OR scheduler_lease.holder = $1 RETURNING holder',
      [holder, new Date(now.getTime() + minutes * 60000).toISOString(), now.toISOString()]);
    return !!r;
  }
  function release(holder) { Db.query('UPDATE scheduler_lease SET expires_at = NULL WHERE id = 1 AND holder = $1', [holder]); }
  return { acquire: acquire, release: release };
})();

var Cycle = (function () {
  function envGuard() {
    var env = Config.appEnv();
    var meta = Db.one('SELECT environment FROM deployment_meta WHERE id = 1');
    if (!meta) throw new Error('Database not initialised: run setupDatabase()');
    if (meta.environment !== env) throw new Error('Environment mismatch: APP_ENV=' + env + ' but database is ' + meta.environment + '. Refusing to run.');
    return env;
  }

  function run(opts) {
    opts = opts || {};
    var runId = Util.newId('run_');
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(5000)) return { status: 'skipped_overlap', reason: 'Another cycle holds the script lock' };
    var steps = [];
    var started = Util.iso(Util.now());
    try {
      envGuard();
      if (!Lease.acquire(runId, 6)) return { status: 'skipped_overlap', reason: 'Another cycle holds the database lease' };
      if (opts.minIntervalSec) {
        var last = Db.one('SELECT max(started_at) AS t FROM scheduler_runs');
        if (last && last.t && (Util.now() - new Date(last.t)) / 1000 < opts.minIntervalSec) {
          Lease.release(runId);
          return { status: 'skipped_recent', reason: 'A cycle started less than ' + opts.minIntervalSec + 's ago' };
        }
      }
      Db.query('INSERT INTO scheduler_runs (run_id, started_at, status) VALUES ($1, $2, \'running\')', [runId, started]);
      Config.resetCache();
      var step = function (name, fn) {
        var t0 = Date.now();
        try { var r = fn(); steps.push({ step: name, ok: true, ms: Date.now() - t0, result: r }); return r; }
        catch (e) { steps.push({ step: name, ok: false, ms: Date.now() - t0, error: Util.errMessage(e) }); return { __error: e }; }
      };
      var recon = step('reconcile', function () { return Reconcile.run(); });
      step('inbox', function () { return opts.skipInbox ? 'skipped' : Inbox.process(); });
      Config.resetCache();
      step('daily_loss', function () { return Gate.evaluateDailyLoss(); });
      step('exits', function () { return Exits.manage(recon && recon.ok); });
      step('news', function () { return Sources.collectAll(); });
      var interp = step('interpret', function () {
        var act = State.get('activation', null);
        if (!act || !act.activated) return 'skipped: not activated (no Gemini spend before activation)';
        return Interpret.run();
      });
      if (interp && interp.__error) steps[steps.length - 1].note = 'Gemini unavailable: AI-driven entries stopped; reconciliation, exits and reports continue';
      step('entries', function () {
        var gate = Gate.entries();
        return Decision.run(gate);
      });
      step('report', function () { return Reports.maybeSendMorning(false); });
      var failed = steps.filter(function (s) { return !s.ok; }).map(function (s) { return s.step; });
      var status = failed.length ? 'completed_with_errors' : 'ok';
      Db.query('UPDATE scheduler_runs SET finished_at = $2, status = $3, steps = $4::jsonb, summary = $5 WHERE run_id = $1',
        [runId, Util.iso(Util.now()), status, JSON.stringify(steps), failed.length ? 'Failed: ' + failed.join(', ') : 'All steps ok']);
      Lease.release(runId);
      return { status: status, run_id: runId, steps: steps };
    } catch (e) {
      try { Db.query('UPDATE scheduler_runs SET finished_at = $2, status = \'failed\', steps = $3::jsonb, summary = $4 WHERE run_id = $1', [runId, Util.iso(Util.now()), JSON.stringify(steps), Util.errMessage(e)]); } catch (e2) { /* DB down */ }
      try { Lease.release(runId); } catch (e3) { /* lease expires on its own */ }
      return { status: 'failed', error: Util.errMessage(e), steps: steps };
    } finally {
      lock.releaseLock();
    }
  }

  return { run: run, envGuard: envGuard };
})();

/**
 * Trigger entry point (installed by installTrigger()). Being a public global it
 * is also reachable through google.script.run, so it is rate-limited: a call
 * within 90 s of the previous cycle does nothing. A cycle is idempotent and
 * lock-protected, so an extra call can never duplicate an order.
 */
function runCycle() {
  var r = Cycle.run({ minIntervalSec: 90 });
  console.log(Util.redact(JSON.stringify({ status: r.status, run: r.run_id, failed: (r.steps || []).filter(function (s) { return !s.ok; }).map(function (s) { return s.step + ': ' + s.error; }) })));
  return r;
}
