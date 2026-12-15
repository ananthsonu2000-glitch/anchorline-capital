/**
 * Durable order lifecycle.
 *
 *  1. The position and an order intent with a deterministic, unique
 *     client_order_id are written to Neon in ONE statement, before Alpaca is
 *     contacted (status 'intended').
 *  2. The intent is claimed ('submitting') and only then is the order sent.
 *  3. A timeout leaves the intent 'unknown'; it is resolved only by looking the
 *     order up at Alpaca by that exact client_order_id. Nothing is ever resent
 *     blindly. While any intent is unknown, new entries are paused.
 *  4. Partial unique index order_intents_one_live makes a twin live order for
 *     the same position and purpose impossible, even across overlapping runs.
 */
var Orders = (function () {
  var LIVE = ['intended', 'submitting', 'accepted', 'partially_filled', 'unknown'];

  function mapStatus(s) {
    switch (s) {
      case 'filled': return 'filled';
      case 'partially_filled': return 'partially_filled';
      case 'canceled': case 'done_for_day': return 'canceled';
      case 'expired': return 'expired';
      case 'rejected': return 'rejected';
      default: return 'accepted'; // new, accepted, pending_new, pending_cancel, pending_replace, held, calculated, ...
    }
  }

  function applyBrokerOrder(intentId, o) {
    return Db.one(
      'UPDATE order_intents SET status = $2, broker_order_id = $3, broker_status = $4, filled_qty = $5, filled_avg_price = $6, ' +
      'last_checked_at = $7, unknown_since = NULL WHERE id = $1 RETURNING *',
      [intentId, mapStatus(o.status), o.id, o.status, Number(o.filled_qty || 0), o.filled_avg_price ? Number(o.filled_avg_price) : null, Util.iso(Util.now())]);
  }

  function markUnknown(intentId, err) {
    Db.query('UPDATE order_intents SET status = \'unknown\', unknown_since = COALESCE(unknown_since, $2), last_error = $3, last_checked_at = $2 WHERE id = $1',
      [intentId, Util.iso(Util.now()), Util.truncate(Util.errMessage(err), 300)]);
    State.set('broker_state', { status: 'uncertain', reason: 'Order outcome unknown after a broker communication failure; resolving by client_order_id', since: Util.iso(Util.now()) });
  }

  /** Look an intent up at Alpaca by its client_order_id. Never resubmits. */
  function lookup(intent) {
    try {
      var o = Alpaca.orderByClientId(intent.client_order_id);
      return { found: true, intent: applyBrokerOrder(intent.id, o) };
    } catch (e) {
      if (e.kind === 'not_found') {
        var p = Config.policy();
        var since = intent.unknown_since || intent.submitted_at || intent.created_at;
        var ageMin = (Util.now() - new Date(since)) / 60000;
        if (ageMin >= p.unknown_order_grace_min) {
          Db.query('UPDATE order_intents SET status = \'not_found\', last_checked_at = $2, last_error = $3 WHERE id = $1',
            [intent.id, Util.iso(Util.now()), 'Not found at Alpaca ' + Math.round(ageMin) + ' min after submission; treated as never placed. Not resubmitted.']);
          State.audit('system', 'order_not_found', { client_order_id: intent.client_order_id, minutes: Math.round(ageMin) });
          return { found: false, terminal: true };
        }
        if (intent.status !== 'unknown') markUnknown(intent.id, e);
        return { found: false, terminal: false };
      }
      if (intent.status !== 'unknown' && intent.status !== 'accepted' && intent.status !== 'partially_filled') markUnknown(intent.id, e);
      return { found: false, terminal: false, error: Util.errMessage(e) };
    }
  }

  function submit(intent) {
    var claimed = Db.one('UPDATE order_intents SET status = \'submitting\', submitted_at = $2 WHERE id = $1 AND status = \'intended\' RETURNING *',
      [intent.id, Util.iso(Util.now())]);
    if (!claimed) return { ok: false, reason: 'already claimed' };
    var body = { symbol: claimed.symbol, qty: String(Number(claimed.qty)), side: claimed.side, type: claimed.order_type,
      time_in_force: claimed.time_in_force, client_order_id: claimed.client_order_id };
    if (claimed.limit_price) body.limit_price = String(Number(claimed.limit_price));
    try {
      var o = Alpaca.submitOrder(body);
      return { ok: true, intent: applyBrokerOrder(claimed.id, o) };
    } catch (e) {
      if (e.kind === 'rejected' && !/client_order_id/i.test(e.message)) {
        Db.query('UPDATE order_intents SET status = \'rejected\', last_error = $2, last_checked_at = $3 WHERE id = $1',
          [claimed.id, Util.truncate(Util.errMessage(e), 300), Util.iso(Util.now())]);
        return { ok: false, rejected: true, reason: Util.errMessage(e) };
      }
      // Transport failure, 5xx/429, or "duplicate client_order_id": the order may exist. Resolve by lookup only.
      markUnknown(claimed.id, e);
      var r = lookup(Db.one('SELECT * FROM order_intents WHERE id = $1', [claimed.id]));
      return { ok: r.found, unknown: !r.found, intent: r.intent };
    }
  }

  function exitDeadline(entryDate, horizon, policy) {
    var day = MarketCalendar.nthSession(entryDate, Math.min(horizon, policy.max_holding_sessions));
    var s = MarketCalendar.session(day);
    var t = Ny.at(day, policy.time_exit_et);
    var latest = new Date(s.close.getTime() - 30 * 60000);
    if (t > latest) t = latest;
    var final = Ny.at(policy.pilot_end_date, policy.final_exit_start_et);
    return t > final ? final : t;
  }

  /** Create position + entry intent atomically, then submit. */
  function openPosition(idea, decisionId, d, policy) {
    var q = d.ctx.quote, s = d.ctx.sizing, v = idea.validation.cleaned, p = idea.payload;
    var now = Util.now();
    var entryDate = Ny.parts(now).date;
    var deadline = exitDeadline(entryDate, v.horizon_sessions, policy);
    var limit = Util.round(q.ask * (1 + policy.entry_limit_offset_bps / 10000), 2);
    var cluster = Db.one('SELECT event_type FROM event_clusters WHERE cluster_key = $1', [idea.cluster_key]);
    var exitPlan = {
      stop_pct: v.stop_pct, target_pct: v.target_pct, reference: 'average entry fill price',
      time_exit_at: deadline.toISOString(), time_exit_rule: 'Exit by ' + Ny.format(deadline) + ' (entry session counts as day 1; max ' + policy.max_holding_sessions + ' sessions; pilot final exit from ' + policy.final_exit_start_et + ' ET on ' + policy.pilot_end_date + ')',
      invalidation: p.invalidation, fill_caveat: 'Exit orders are market orders; the fill price is not guaranteed and can be worse than the stop level.'
    };
    var prediction = {
      statement: p.prediction, direction: 'outperform', benchmark: v.benchmark, horizon_sessions: v.horizon_sessions,
      expected_move_pct: v.expected_move_pct, primary_source: idea.source_key, event_type: cluster ? cluster.event_type : null,
      signal_key: idea.signal_key, recorded_at: now.toISOString()
    };
    var row;
    try {
      row = Db.one(
        'WITH p AS (INSERT INTO positions (idea_id, decision_id, symbol, status, created_at, entry_session, exit_deadline, exit_plan, prediction, theme_key) ' +
        'VALUES ($1,$2,$3,\'pending_entry\',$4,$5,$6,$7::jsonb,$8::jsonb,$9) RETURNING id) ' +
        'INSERT INTO order_intents (client_order_id, position_id, purpose, side, symbol, qty, order_type, limit_price, time_in_force, decision_price, reason, status, created_at) ' +
        'SELECT \'AL-\' || p.id || \'-entry-1\', p.id, \'entry\', \'buy\', $3, $10, \'limit\', $11, \'day\', $12, $13, \'intended\', $4 FROM p RETURNING *',
        [idea.id, decisionId, idea.symbol, now.toISOString(), entryDate, deadline.toISOString(), JSON.stringify(exitPlan), JSON.stringify(prediction),
          idea.theme_key, s.shares, limit, q.ask, Util.truncate(d.reason, 500)]);
    } catch (e) {
      if (Db.isUniqueViolation(e)) return { ok: false, reason: 'Duplicate prevented by database constraint (position already exists)' };
      throw e;
    }
    Db.query('UPDATE ideas SET status = \'entered\', status_reason = $2 WHERE id = $1', [idea.id, 'Entry order placed']);
    var r = submit(row);
    if (r.rejected) {
      Db.query('UPDATE positions SET status = \'entry_failed\', exit_detail = $2 WHERE id = $1', [row.position_id, 'Entry rejected by Alpaca: ' + r.reason]);
    }
    return { ok: true, intent: row, result: r };
  }

  /** Create and submit an exit/trim intent for a position. */
  function placeExit(pos, qty, purpose, reason) {
    var n = Db.one('SELECT count(*)::int AS n FROM order_intents WHERE position_id = $1 AND purpose = $2', [pos.id, purpose]).n + 1;
    var row;
    try {
      row = Db.one(
        'INSERT INTO order_intents (client_order_id, position_id, purpose, side, symbol, qty, order_type, time_in_force, decision_price, reason, status, created_at) ' +
        'VALUES ($1,$2,$3,\'sell\',$4,$5,\'market\',\'day\',$6,$7,\'intended\',$8) RETURNING *',
        ['AL-' + pos.id + '-' + purpose + '-' + n, pos.id, purpose, pos.symbol, qty, pos.current_price || null, Util.truncate(reason, 500), Util.iso(Util.now())]);
    } catch (e) {
      if (Db.isUniqueViolation(e)) return { ok: false, reason: 'A live ' + purpose + ' order already exists' };
      throw e;
    }
    return submit(row);
  }

  function requestCancel(intent) {
    if (!intent.broker_order_id || intent.cancel_requested_at) return;
    try {
      Alpaca.cancelOrder(intent.broker_order_id);
      Db.query('UPDATE order_intents SET cancel_requested_at = $2 WHERE id = $1', [intent.id, Util.iso(Util.now())]);
    } catch (e) {
      if (e.kind === 'rejected' || e.kind === 'not_found') {
        // 422: already filled/cancelled. The next lookup records the real state.
        Db.query('UPDATE order_intents SET cancel_requested_at = $2, last_error = $3 WHERE id = $1', [intent.id, Util.iso(Util.now()), Util.truncate(Util.errMessage(e), 200)]);
      }
    }
  }

  /** Resolve every non-terminal intent against Alpaca. */
  function reconcileIntents() {
    var policy = Config.policy();
    var rows = Db.query('SELECT * FROM order_intents WHERE status = ANY($1::text[]) ORDER BY id', [LIVE]);
    var unresolved = 0;
    rows.forEach(function (it) {
      if (it.status === 'intended') {
        // Persisted but never claimed: the HTTP call never happened, so sending now is not a repeat.
        var age = (Util.now() - new Date(it.created_at)) / 60000;
        if (it.purpose === 'entry' && age > 5) {
          Db.query('UPDATE order_intents SET status = \'canceled\', last_error = $2 WHERE id = $1 AND status = \'intended\'', [it.id, 'Never submitted; entry decision went stale and was withdrawn']);
          return;
        }
        submit(it);
        return;
      }
      var r = lookup(it);
      if (!r.found && !r.terminal) unresolved++;
    });
    // Stale entry orders: cancel the unfilled remainder (filled shares are kept and managed).
    Db.query('SELECT * FROM order_intents WHERE purpose = \'entry\' AND status IN (\'accepted\', \'partially_filled\') AND submitted_at < $1',
      [new Date(Util.now().getTime() - policy.entry_order_ttl_min * 60000).toISOString()]).forEach(requestCancel);
    return { checked: rows.length, unresolved: unresolved };
  }

  function liveIntents(positionId) {
    return Db.query('SELECT * FROM order_intents WHERE position_id = $1 AND status = ANY($2::text[])', [positionId, LIVE]);
  }

  return { openPosition: openPosition, placeExit: placeExit, submit: submit, lookup: lookup, reconcileIntents: reconcileIntents,
    requestCancel: requestCancel, liveIntents: liveIntents, exitDeadline: exitDeadline, LIVE: LIVE };
})();
