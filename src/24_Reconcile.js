/**
 * Reconciliation with Alpaca: account, positions, order intents, fills.
 * Runs first in every cycle, before any new buy is considered. P&L comes
 * from confirmed fills only.
 */
var Reconcile = (function () {
  function snapshotAccount() {
    var a = Alpaca.account();
    if (!/^PA/i.test(String(a.account_number || ''))) {
      var e = new Error('Connected Alpaca account is not a paper account (account number does not start with PA). Trading refused.');
      e.fatal = true; throw e;
    }
    var at = Util.iso(Util.now());
    Db.query('INSERT INTO account_snapshots (taken_at, equity, last_equity, cash, buying_power, non_marginable_bp, long_market_value, account_status, account_number_suffix) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (taken_at) DO NOTHING',
      [at, Number(a.equity), Number(a.last_equity), Number(a.cash), Number(a.buying_power), a.non_marginable_buying_power !== undefined ? Number(a.non_marginable_buying_power) : null,
        Number(a.long_market_value || 0), a.status, String(a.account_number).slice(-4)]);
    return a;
  }

  function snapshotPositions() {
    var list = Alpaca.positions();
    var at = Util.iso(Util.now());
    var stmts = [['DELETE FROM broker_positions', []]];
    list.forEach(function (p) {
      stmts.push(['INSERT INTO broker_positions (symbol, qty, avg_entry_price, market_value, current_price, unrealized_pl, unrealized_intraday_pl, lastday_price, as_of) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [p.symbol, Number(p.qty), Number(p.avg_entry_price), Number(p.market_value), Number(p.current_price), Number(p.unrealized_pl), Number(p.unrealized_intraday_pl), Number(p.lastday_price), at]]);
    });
    Db.transaction(stmts);
    return list;
  }

  function pullFills() {
    var cur = Db.one('SELECT cursor FROM source_cursors WHERE source = \'alpaca_fills\'');
    var after = cur ? cur.cursor.after : null;
    var all = Alpaca.fills(after);
    var newest = after, inserted = 0;
    (all || []).forEach(function (f) {
      var intent = Db.one('SELECT id, position_id, client_order_id FROM order_intents WHERE broker_order_id = $1', [f.order_id]);
      var r = Db.one('INSERT INTO fills (activity_id, broker_order_id, client_order_id, position_id, symbol, side, qty, price, filled_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ' +
        'ON CONFLICT (activity_id) DO NOTHING RETURNING activity_id',
        [f.id, f.order_id, intent ? intent.client_order_id : null, intent ? intent.position_id : null, f.symbol, f.side, Number(f.qty), Number(f.price), f.transaction_time]);
      if (r) inserted++;
      if (!newest || f.transaction_time > newest) newest = f.transaction_time;
    });
    // Re-read from a minute earlier next time; activity_id uniqueness drops repeats.
    if (newest) {
      var back = new Date(new Date(newest).getTime() - 60000).toISOString();
      Db.query('INSERT INTO source_cursors (source, cursor, updated_at) VALUES (\'alpaca_fills\', $1::jsonb, $2) ON CONFLICT (source) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at',
        [JSON.stringify({ after: back }), Util.iso(Util.now())]);
    }
    // Attach fills that arrived before their intent had a broker id.
    Db.query('UPDATE fills f SET position_id = i.position_id, client_order_id = i.client_order_id FROM order_intents i WHERE f.position_id IS NULL AND i.broker_order_id = f.broker_order_id');
    return inserted;
  }

  /** Derive position state from fills and broker positions. */
  function updatePositions(brokerList) {
    var broker = {};
    brokerList.forEach(function (p) { broker[p.symbol] = Number(p.qty); });
    var exceptions = [];
    var active = Db.query('SELECT * FROM positions WHERE status IN (\'pending_entry\', \'open\', \'closing\') ORDER BY id');
    active.forEach(function (pos) {
      var agg = Db.one(
        'SELECT COALESCE(SUM(CASE WHEN i.side = \'buy\' THEN f.qty END), 0) AS bq, COALESCE(SUM(CASE WHEN i.side = \'buy\' THEN f.qty * f.price END), 0) AS bv, ' +
        'COALESCE(SUM(CASE WHEN i.side = \'sell\' THEN f.qty END), 0) AS sq, COALESCE(SUM(CASE WHEN i.side = \'sell\' THEN f.qty * f.price END), 0) AS sv, ' +
        'MIN(CASE WHEN i.side = \'buy\' THEN f.filled_at END) AS first_buy, MAX(CASE WHEN i.side = \'sell\' THEN f.filled_at END) AS last_sell ' +
        'FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id WHERE i.position_id = $1', [pos.id]);
      var bq = Number(agg.bq), sq = Number(agg.sq);
      var avgIn = bq > 0 ? Number(agg.bv) / bq : null, avgOut = sq > 0 ? Number(agg.sv) / sq : null;
      var live = Orders.liveIntents(pos.id);
      var status = pos.status;
      if (status === 'pending_entry' && bq > 0) status = 'open';
      if (status === 'pending_entry' && bq === 0 && !live.length) status = 'entry_failed';
      var held = broker[pos.symbol] || 0;
      var expected = bq - sq;
      var closed = false;
      if (bq > 0 && sq >= bq && held === 0 && !live.length) { status = 'closed'; closed = true; }
      else if (Math.abs(held - expected) > 1e-6) {
        // A fill can be visible on the position a moment before its activity record; only flag when no order is live.
        if (!live.length) exceptions.push(pos.symbol + ': Alpaca holds ' + held + ' shares but confirmed fills imply ' + expected);
      }
      Db.query('UPDATE positions SET status = $2, qty_filled = $3, avg_entry_price = $4, qty_exited = $5, avg_exit_price = $6, first_fill_at = $7, last_exit_fill_at = $8, ' +
        'realized_pnl = $9, closed_at = $10, exit_detail = CASE WHEN $2 = \'entry_failed\' AND exit_detail IS NULL THEN \'Entry order ended with no fills\' ELSE exit_detail END WHERE id = $1',
        [pos.id, status, bq, avgIn ? Util.round(avgIn, 4) : null, sq, avgOut ? Util.round(avgOut, 4) : null, agg.first_buy, agg.last_sell,
          closed ? Util.round(Number(agg.sv) - Number(agg.bv), 2) : (sq > 0 ? Util.round(Number(agg.sv) - sq * avgIn, 2) : null),
          closed ? agg.last_sell : null]);
      if (status === 'entry_failed' && pos.status !== 'entry_failed') Db.query('UPDATE ideas SET status_reason = $2 WHERE id = $1', [pos.idea_id, 'Entry order ended with no fills']);
    });
    // Broker positions the system did not open (or no longer tracks).
    var tracked = {};
    Db.query('SELECT symbol FROM positions WHERE status IN (\'pending_entry\', \'open\', \'closing\')').forEach(function (r) { tracked[r.symbol] = 1; });
    Object.keys(broker).forEach(function (s) { if (broker[s] !== 0 && !tracked[s]) exceptions.push(s + ': Alpaca position of ' + broker[s] + ' shares is not tracked by Anchorline'); });
    return exceptions;
  }

  function run() {
    var result = { ok: false };
    try {
      MarketCalendar._reset();
      try { MarketCalendar.refreshFromBroker(); } catch (e) { /* static calendar fallback */ }
      var acct = snapshotAccount();
      var list = snapshotPositions();
      var intents = Orders.reconcileIntents();
      var fills = pullFills();
      var exceptions = updatePositions(Alpaca.positions());
      var closedNow = Db.query('SELECT p.id FROM positions p LEFT JOIN learning_updates l ON l.position_id = p.id WHERE p.status = \'closed\' AND l.position_id IS NULL');
      closedNow.forEach(function (r) { Learning.apply(r.id); });
      var unknown = Db.one('SELECT count(*)::int AS n FROM order_intents WHERE status IN (\'unknown\', \'submitting\')').n;
      var status = (unknown === 0 && exceptions.length === 0) ? 'verified' : 'uncertain';
      var reason = unknown ? unknown + ' order(s) with unknown outcome; resolving by client_order_id' : (exceptions.length ? exceptions.join('; ') : null);
      State.set('broker_state', { status: status, reason: reason, verified_at: Util.iso(Util.now()), exceptions: exceptions,
        unknown_orders: unknown, equity: Number(acct.equity), positions: list.length });
      Health.record('alpaca', 'ok', null, { positions: list.length, new_fills: fills });
      result = { ok: true, status: status, reason: reason, new_fills: fills, unresolved: intents.unresolved, exceptions: exceptions };
    } catch (e) {
      var prev = State.get('broker_state', {}) || {};
      State.set('broker_state', { status: e.fatal ? 'error' : 'uncertain', reason: 'Reconciliation failed: ' + Util.errMessage(e),
        verified_at: prev.verified_at || null, last_failure_at: Util.iso(Util.now()) });
      Health.record('alpaca', 'unavailable', Util.errMessage(e));
      result = { ok: false, error: Util.errMessage(e) };
    }
    return result;
  }

  return { run: run };
})();

/**
 * Exit management. Runs every cycle regardless of Gemini health or entry
 * pauses. Exit conditions were recorded before entry.
 */
var Exits = (function () {
  function manage(reconOk) {
    var out = { checked: 0, exits: [], skipped: [] };
    if (!reconOk) { out.skipped.push('Broker state not reconciled this cycle; exits wait for known state'); return out; }
    var now = Util.now();
    var ms = MarketCalendar.marketState(now);
    var policy = Config.policy();
    var acct = Portfolio.latestAccount();
    var positions = Db.query('SELECT p.*, b.qty AS broker_qty, b.current_price, b.market_value FROM positions p LEFT JOIN broker_positions b ON b.symbol = p.symbol ' +
      'WHERE p.status IN (\'pending_entry\', \'open\', \'closing\') ORDER BY p.id');
    positions.forEach(function (pos) {
      out.checked++;
      var held = Number(pos.broker_qty || 0);
      var live = Orders.liveIntents(pos.id);
      var liveEntry = live.filter(function (i) { return i.purpose === 'entry'; })[0];
      var liveExit = live.filter(function (i) { return i.purpose !== 'entry'; })[0];
      if (live.some(function (i) { return i.status === 'unknown' || i.status === 'submitting'; })) { out.skipped.push(pos.symbol + ': order outcome unknown; waiting for lookup'); return; }
      var reason = null, purpose = 'exit', qty = held;
      var px = Number(pos.current_price || 0);
      var finalStart = Ny.at(policy.pilot_end_date, policy.final_exit_start_et);
      var stopPx = pos.avg_entry_price ? Number(pos.avg_entry_price) * (1 - pos.exit_plan.stop_pct) : null;
      var targetPx = pos.avg_entry_price ? Number(pos.avg_entry_price) * (1 + pos.exit_plan.target_pct) : null;
      if (now >= finalStart) reason = ['final_day', 'Pilot final-day closure (from ' + Ny.format(finalStart) + ')'];
      else if (now >= new Date(pos.exit_deadline)) reason = ['time', 'Holding-period limit reached (' + Ny.format(pos.exit_deadline) + ')'];
      else if (stopPx && px && px <= stopPx) reason = ['stop', 'Price ' + px + ' at or below stop ' + Util.round(stopPx, 2) + ' (-' + Util.pct(pos.exit_plan.stop_pct, 1) + ' from avg fill)'];
      else if (targetPx && px && px >= targetPx) reason = ['target', 'Price ' + px + ' reached target ' + Util.round(targetPx, 2) + ' (+' + Util.pct(pos.exit_plan.target_pct, 1) + ')'];
      else if (acct && held > 0 && Number(pos.market_value) > policy.max_name_pct * Number(acct.equity)) {
        var keep = Math.floor((policy.max_name_pct - policy.name_headroom_pct) * Number(acct.equity) / px);
        qty = Math.max(0, held - keep);
        purpose = 'trim';
        reason = ['cap_breach', pos.symbol + ' grew to ' + Util.pct(Number(pos.market_value) / Number(acct.equity)) + ' of equity (> ' + Util.pct(policy.max_name_pct, 0) + ' cap); trimming ' + qty + ' shares'];
        State.audit('system', 'name_cap_breach', { symbol: pos.symbol, market_value: pos.market_value, equity: acct.equity });
      }
      if (!reason) return;
      if (!ms.open) { out.skipped.push(pos.symbol + ': ' + reason[1] + ' — market closed, exit queued for the next session'); return; }
      if (liveEntry) { Orders.requestCancel(liveEntry); out.skipped.push(pos.symbol + ': cancelling unfilled entry remainder before exiting'); return; }
      if (liveExit) return; // already exiting
      if (held <= 0 || qty <= 0) return;
      Db.query('UPDATE positions SET status = \'closing\', exit_reason = COALESCE(exit_reason, $2), exit_detail = COALESCE(exit_detail, $3) WHERE id = $1 AND status <> \'closed\'',
        [pos.id, purpose === 'trim' ? null : reason[0], purpose === 'trim' ? null : reason[1]]);
      if (purpose === 'trim') Db.query('UPDATE positions SET status = \'open\' WHERE id = $1', [pos.id]);
      pos.current_price = px;
      var r = Orders.placeExit(pos, qty, purpose, reason[1]);
      out.exits.push({ symbol: pos.symbol, reason: reason[0], qty: qty, ok: r.ok, unknown: !!r.unknown });
    });
    return out;
  }
  return { manage: manage };
})();

/**
 * Learning: exactly one update per completed position (primary key on
 * learning_updates.position_id, written in the same statement as the score
 * change). P&L and prediction quality are recorded separately.
 */
var Learning = (function () {
  function score(succ, n, p) { return (succ + p.score_prior_successes) / (n + p.score_prior_total); }

  function apply(positionId) {
    var p = Config.policy();
    var pos = Db.one('SELECT * FROM positions WHERE id = $1 AND status = \'closed\'', [positionId]);
    if (!pos) return { applied: false, reason: 'not closed' };
    var idea = Db.one('SELECT signal_key, source_key FROM ideas WHERE id = $1', [pos.idea_id]);
    var pred = pos.prediction;
    var stockRet = Number(pos.avg_exit_price) / Number(pos.avg_entry_price) - 1;
    var b0 = pred.benchmark ? MarketData.priceAt(pred.benchmark, pos.first_fill_at, 30) : null;
    var b1 = pred.benchmark ? MarketData.priceAt(pred.benchmark, pos.last_exit_fill_at, 30) : null;
    var benchRet = (b0 && b1 && b0.t !== b1.t) ? b1.price / b0.price - 1 : null; // one bar for both ends is not a measured return
    var result = 'unscored', unscoredReason = null, excess = null;
    if (benchRet === null) unscoredReason = 'Benchmark ' + (pred.benchmark || '(none)') + ' prices unavailable for the holding period; P&L kept, prediction unscored';
    else { excess = stockRet - benchRet; result = excess > 0 ? 'success' : 'fail'; }
    var sigKey = idea.signal_key, srcKey = 'source:' + idea.source_key;
    var sig = Db.one('SELECT * FROM signal_scores WHERE signal_key = $1', [sigKey]) || { successes: 0, scored: 0, unscored: 0 };
    var src = Db.one('SELECT * FROM signal_scores WHERE signal_key = $1', [srcKey]) || { successes: 0, scored: 0, unscored: 0 };
    var inc = result === 'success' ? 1 : 0, sc = result === 'unscored' ? 0 : 1, us = result === 'unscored' ? 1 : 0;
    var sigOld = score(sig.successes, sig.scored, p), sigNew = score(sig.successes + inc, sig.scored + sc, p);
    var srcOld = score(src.successes, src.scored, p), srcNew = score(src.successes + inc, src.scored + sc, p);
    var gated = (sig.scored + sc) >= p.score_min_scored_for_gate && sigNew < p.score_confirm_below;
    var effect = result === 'unscored' ? 'No score change (unscored).' :
      (gated ? 'Signal now below ' + Util.pct(p.score_confirm_below, 0) + ' after ' + (sig.scored + sc) + ' scored predictions: future trades on it need independent confirmation.' :
        'Signal remains eligible' + ((sig.scored + sc) < p.score_min_scored_for_gate ? ' (fewer than ' + p.score_min_scored_for_gate + ' scored predictions; gate not active yet).' : '.'));
    var now = Util.iso(Util.now());
    var upsert = function (alias, keyIdx, kind) {
      return alias + ' AS (INSERT INTO signal_scores (signal_key, kind, successes, scored, unscored, score, updated_at) ' +
        'SELECT $' + keyIdx + '::text, \'' + kind + '\', $16::int, $17::int, $18::int, $' + (kind === 'signal' ? 12 : 14) + '::numeric, $3::timestamptz FROM ins ' +
        'ON CONFLICT (signal_key) DO UPDATE SET successes = signal_scores.successes + EXCLUDED.successes, scored = signal_scores.scored + EXCLUDED.scored, ' +
        'unscored = signal_scores.unscored + EXCLUDED.unscored, score = (signal_scores.successes + EXCLUDED.successes + $19)::numeric / (signal_scores.scored + EXCLUDED.scored + $20), ' +
        'updated_at = EXCLUDED.updated_at RETURNING signal_key)';
    };
    var r = Db.one(
      'WITH ins AS (INSERT INTO learning_updates (position_id, created_at, signal_key, source_key, realized_pnl, stock_return, benchmark, benchmark_return, excess_return, ' +
      'prediction_result, unscored_reason, signal_old_score, signal_new_score, signal_old_n, signal_new_n, source_old_score, source_new_score, eligibility_effect) ' +
      'VALUES ($1, $3, $2, $4, $5, $6, $7, $8, $9, $10, $15, $11, $12, $21, $22, $13, $14, $23) ON CONFLICT (position_id) DO NOTHING RETURNING position_id), ' +
      upsert('s1', 2, 'signal') + ', ' + upsert('s2', 4, 'source') +
      ' SELECT (SELECT count(*) FROM ins)::int AS inserted, (SELECT count(*) FROM s1)::int AS s1, (SELECT count(*) FROM s2)::int AS s2',
      [positionId, sigKey, now, srcKey, Number(pos.realized_pnl), Util.round(stockRet, 6), pred.benchmark || null, benchRet === null ? null : Util.round(benchRet, 6),
        excess === null ? null : Util.round(excess, 6), result, Util.round(sigOld, 4), Util.round(sigNew, 4), Util.round(srcOld, 4), Util.round(srcNew, 4), unscoredReason,
        inc, sc, us, p.score_prior_successes, p.score_prior_total, sig.scored, sig.scored + sc, effect]);
    return { applied: r.inserted === 1, result: result };
  }

  /**
   * Re-measures one closed position's benchmark return with the current lookup and, if the
   * verdict changes, moves its one counted result in signal_scores (signal and source) to the
   * new verdict. The learning_updates row keeps one record per position; the correction is
   * written there and to the audit log. Safe to run twice: the second run finds nothing to change.
   */
  function rescore(positionId) {
    var p = Config.policy();
    var lu = Db.one('SELECT * FROM learning_updates WHERE position_id = $1', [positionId]);
    var pos = Db.one('SELECT * FROM positions WHERE id = $1 AND status = \'closed\'', [positionId]);
    if (!lu || !pos) return { changed: false, reason: 'no learning update for a closed position ' + positionId };
    var pred = pos.prediction, stockRet = Number(pos.avg_exit_price) / Number(pos.avg_entry_price) - 1;
    var b0 = pred.benchmark ? MarketData.priceAt(pred.benchmark, pos.first_fill_at, 30) : null;
    var b1 = pred.benchmark ? MarketData.priceAt(pred.benchmark, pos.last_exit_fill_at, 30) : null;
    var benchRet = (b0 && b1 && b0.t !== b1.t) ? b1.price / b0.price - 1 : null;
    var excess = benchRet === null ? null : stockRet - benchRet;
    var result = benchRet === null ? 'unscored' : (excess > 0 ? 'success' : 'fail');
    var old = lu.prediction_result;
    if (old === result) return { changed: false, result: result, benchmark_return: benchRet };
    var dSucc = (result === 'success' ? 1 : 0) - (old === 'success' ? 1 : 0);
    var dScored = (result === 'unscored' ? 0 : 1) - (old === 'unscored' ? 0 : 1);
    var keys = [lu.signal_key, lu.source_key], out = {};
    keys.forEach(function (k) {
      var s = Db.one('UPDATE signal_scores SET successes = successes + $2, scored = scored + $3, unscored = unscored - $3, ' +
        'score = (successes + $2 + $4)::numeric / (scored + $3 + $5), updated_at = $6 WHERE signal_key = $1 RETURNING score',
        [k, dSucc, dScored, p.score_prior_successes, p.score_prior_total, Util.iso(Util.now())]);
      out[k] = s ? Number(s.score) : null;
    });
    var note = 'Corrected ' + Util.iso(Util.now()) + ': benchmark re-measured (' + (benchRet === null ? 'prices unavailable near the fills' : Util.pct(benchRet, 2)) +
      '); verdict ' + old + ' → ' + result + '.';
    Db.query('UPDATE learning_updates SET benchmark_return = $2, excess_return = $3, prediction_result = $4, unscored_reason = $5, ' +
      'signal_new_score = $6, source_new_score = $7, eligibility_effect = $8 WHERE position_id = $1',
      [positionId, benchRet === null ? null : Util.round(benchRet, 6), excess === null ? null : Util.round(excess, 6), result,
        result === 'unscored' ? 'Benchmark ' + pred.benchmark + ' prices unavailable near the fills; P&L kept, prediction unscored' : null,
        out[lu.signal_key], out[lu.source_key], note]);
    State.audit('operator', 'learning_rescored', { position_id: positionId, from: old, to: result, benchmark_return: benchRet });
    return { changed: true, from: old, to: result, benchmark_return: benchRet, scores: out };
  }
  return { apply: apply, score: score, rescore: rescore };
})();
