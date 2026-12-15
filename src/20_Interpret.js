/**
 * Interpretation: event cluster → Gemini hypothesis → code validation → ideas.
 * Ideas are immutable once written (the original rationale is preserved);
 * only their status changes.
 */
var Interpret = (function () {
  function norm(s) {
    return String(s || '').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
      .replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
  }

  function contains(haystack, quote) {
    var q = norm(quote);
    return q.length >= 12 && norm(haystack).indexOf(q) >= 0;
  }

  /** Validate one model idea against evidence and rules. Returns {ok, errors[], flags{}, cleaned}. */
  function validate(idea, cluster, evidence, context, watch, policy) {
    var errors = [], flags = {};
    var byId = {};
    evidence.concat(context).forEach(function (e) { byId[String(e.id)] = e; });
    var clusterText = evidence.map(function (e) { return e.title + ' ' + e.excerpt; }).join(' \n ');
    var allText = evidence.concat(context).map(function (e) { return e.title + ' ' + e.excerpt; }).join(' \n ');
    var sym = String(idea.symbol || '').toUpperCase();
    var w = watch[sym];
    if (!w) errors.push('Symbol ' + sym + ' is not on the watchlist');
    if (idea.direction !== 'up') errors.push('Model predicted a decline; the pilot is long-only and short selling is disabled');
    if (!contains(clusterText, idea.new_information_quote)) errors.push('The "new information" quote is not found verbatim in this event\'s evidence');
    if (!idea.baseline_quote) flags.baseline_missing = true;
    else if (!contains(allText, idea.baseline_quote)) errors.push('The baseline quote is not found verbatim in the evidence (possible invented baseline)');
    var support = idea.supporting_evidence || [];
    if (!support.length) errors.push('No supporting evidence cited');
    support.forEach(function (s) {
      var ev = byId[String(s.event_id)];
      if (!ev) errors.push('Cited event_id ' + s.event_id + ' was not provided (invented source)');
      else if (!contains(ev.title + ' ' + ev.excerpt, s.quote)) errors.push('Quote attributed to event ' + s.event_id + ' is not in that event');
    });
    var move = Number(idea.expected_move_pct);
    if (!(move >= 0.3 && move <= 20)) errors.push('Expected move ' + idea.expected_move_pct + '% is outside the plausible 0.3–20% range');
    var horizon = Math.min(Math.max(parseInt(idea.horizon_sessions, 10) || 3, 1), policy.max_holding_sessions);

    // Company connection, checked by code rather than taken from the model.
    var linkage = idea.linkage;
    if (w) {
      var inCluster = (cluster.symbols || []).indexOf(sym) >= 0;
      if (linkage === 'company_specific' && !inCluster) errors.push(sym + ' is not named by this event; "company_specific" link rejected');
      if (linkage === 'economy_to_company') {
        var sectors = Config.MACRO_EXPOSURE[cluster.event_type];
        if (!sectors) errors.push('Event type ' + cluster.event_type + ' has no approved economy→company exposure mapping');
        else if (sectors.indexOf(w.sector) < 0) errors.push(w.sector + ' is not an approved exposure for ' + cluster.event_type + ' events');
        if (!idea.exposure_rationale || idea.exposure_rationale.length < 25) errors.push('No specific cost/demand/revenue channel explained');
      }
      if (linkage === 'company_to_sector' && !inCluster) {
        var independent = support.some(function (s) {
          var ev = byId[String(s.event_id)];
          return ev && ev.cluster_key !== cluster.cluster_key && (ev.symbols || []).indexOf(sym) >= 0;
        });
        flags.needs_independent_confirmation = !independent;
        if (!independent) errors.push('Applying another company\'s disclosure to ' + sym + ' needs independent evidence about ' + sym + '; none cited (syndicated copies do not count)');
      }
    }
    var stop = Util.clamp(Number(idea.proposed_stop_pct) / 100 || policy.default_stop_pct, policy.min_stop_pct, policy.max_stop_pct);
    var target = Util.clamp(Number(idea.proposed_target_pct) / 100 || policy.default_target_pct, 0.01, 0.20);
    var tag = String(idea.interpretation_tag || 'unspecified').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40) || 'unspecified';
    return {
      ok: errors.length === 0, errors: errors, flags: flags,
      cleaned: { symbol: sym, horizon_sessions: horizon, stop_pct: stop, target_pct: target, expected_move_pct: move,
        interpretation_tag: tag, benchmark: w ? w.benchmark : null, confidence: Number(idea.confidence) || 0, linkage: linkage }
    };
  }

  function contextFor(cluster) {
    var since = new Date(new Date(cluster.first_published_at).getTime() - 72 * 3600 * 1000).toISOString();
    var rows = Db.query(
      'SELECT e.* FROM events e JOIN event_clusters c ON c.primary_event_id = e.id ' +
      'WHERE c.cluster_key <> $1 AND e.published_at >= $2 AND e.published_at <= $3 AND (e.symbols && $4::text[] OR e.event_type = $5) ' +
      'ORDER BY e.published_at DESC LIMIT 5',
      [cluster.cluster_key, since, cluster.first_published_at, cluster.symbols || [], cluster.event_type]);
    rows.forEach(function (r) { r.is_context = true; });
    return rows;
  }

  function recordSkip(ideaId, symbol, reason, checks) {
    Db.query('INSERT INTO decisions (idea_id, symbol, decided_at, outcome, reason, checks, fingerprint) VALUES ($1,$2,$3,\'skip\',$4,$5::jsonb,$6)',
      [ideaId, symbol, Util.iso(Util.now()), reason, JSON.stringify(checks || []), 'skip|' + reason]);
  }

  /**
   * Interpret new clusters. Throws {kind:'unavailable'} if Gemini is down so the
   * caller blocks AI-driven entries; reconciliation and exits are unaffected.
   */
  function run() {
    var policy = Config.policy();
    var watch = Config.watchlistMap();
    var minPublished = new Date(Util.now().getTime() - policy.max_event_age_hours * 3600 * 1000).toISOString();
    Db.query('UPDATE event_clusters SET status = \'expired\' WHERE status IN (\'new\', \'interpret_failed\') AND first_published_at < $1', [minPublished]);
    var clusters = Db.query(
      'SELECT * FROM event_clusters WHERE (status = \'new\' OR (status = \'interpret_failed\' AND attempts < 3)) ' +
      'ORDER BY first_published_at ASC LIMIT $1', [policy.max_interpretations_per_cycle]);
    var out = { interpreted: 0, ideas: 0, rejected: 0, no_idea: 0, deferred: 0 };
    // Time budget: exits already ran this cycle; a slow model must not push the cycle past
    // Apps Script's 6-minute limit. Clusters left over stay 'new' for the next cycle.
    var started = Util.now().getTime(), budgetMs = (policy.interpret_budget_sec || 150) * 1000;
    var answered = 0, paused = false;
    clusters.forEach(function (cluster) {
      if (paused || Util.now().getTime() - started > budgetMs) { out.deferred++; return; }
      if (cluster.event_type.indexOf('_other') > 0) {
        Db.query('UPDATE event_clusters SET status = \'no_idea\', interpreted_at = $2 WHERE cluster_key = $1', [cluster.cluster_key, Util.iso(Util.now())]);
        recordSkip(null, (cluster.symbols && cluster.symbols[0]) || 'MACRO', 'Not interpreted: "' + Util.truncate(cluster.title, 80) + '" is an administrative release type with no approved trading channel.', []);
        out.no_idea++;
        return;
      }
      var evidence = Events.clusterEvents(cluster.cluster_key);
      var context = contextFor(cluster);
      var res;
      try {
        res = Gemini.hypothesize(cluster, evidence, context, watch);
        answered++;
        Health.record('gemini', 'ok', null, { model: res.model });
      } catch (e) {
        if (e.kind === 'unavailable' && answered > 0) {
          // Gemini answered earlier in this same run, so this is a burst of overload, not an
          // outage: stop reading for this run (the rest stay queued) without blocking entries
          // for ideas a working model already produced. A run with no answer at all still
          // marks Gemini unavailable and stops AI-driven entries.
          Health.record('gemini', 'degraded', Util.errMessage(e));
          paused = true; out.deferred++;
          return;
        }
        if (e.kind === 'unavailable' || e.kind === 'not_configured') {
          Health.record('gemini', e.kind === 'not_configured' ? 'not_configured' : 'unavailable', Util.errMessage(e));
          throw e;
        }
        Health.record('gemini', 'degraded', Util.errMessage(e));
        Db.query('UPDATE event_clusters SET status = \'interpret_failed\', attempts = attempts + 1 WHERE cluster_key = $1', [cluster.cluster_key]);
        return;
      }
      out.interpreted++;
      var payload = res.payload || {};
      var now = Util.iso(Util.now());
      if (!payload.has_trade_idea || !payload.ideas || !payload.ideas.length) {
        Db.query('UPDATE event_clusters SET status = \'no_idea\', interpreted_at = $2, attempts = attempts + 1 WHERE cluster_key = $1', [cluster.cluster_key, now]);
        recordSkip(null, (cluster.symbols && cluster.symbols[0]) || 'MACRO', 'No trade idea: ' + (payload.no_idea_reason || 'the model found no specific, checkable prediction') + ' (event: "' + Util.truncate(cluster.title, 80) + '")', []);
        out.no_idea++;
        return;
      }
      var primary = evidence[0];
      var expires = new Date(new Date(cluster.first_published_at).getTime() + policy.max_event_age_hours * 3600 * 1000).toISOString();
      payload.ideas.forEach(function (idea) {
        var v = validate(idea, cluster, evidence, context, watch, policy);
        var sym = v.cleaned.symbol || 'UNKNOWN';
        var sourceKey = primary.source;
        var signalKey = primary.source + ':' + cluster.event_type + ':' + v.cleaned.interpretation_tag;
        var theme = Config.MACRO_EXPOSURE[cluster.event_type] ? ('macro:' + cluster.event_type + ':' + Ny.parts(cluster.first_published_at).date) : ('event:' + cluster.cluster_key);
        var status = v.ok ? 'waiting' : 'rejected';
        var reason = v.ok ? 'Awaiting entry checks' : 'Rejected by validation: ' + v.errors.join('; ');
        var row = Db.one(
          'INSERT INTO ideas (cluster_key, symbol, created_at, model, prompt_version, payload, validation, signal_key, source_key, theme_key, status, status_reason, expires_at) ' +
          'VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13) ON CONFLICT (cluster_key, symbol) DO NOTHING RETURNING id',
          [cluster.cluster_key, sym, now, res.model, res.prompt_version, JSON.stringify(idea), JSON.stringify(v), signalKey, sourceKey, theme, status, reason, expires]);
        if (!row) return;
        if (v.ok) out.ideas++;
        else { out.rejected++; recordSkip(row.id, sym, reason, v.errors.map(function (e) { return { name: 'validation', passed: false, detail: e }; })); }
      });
      Db.query('UPDATE event_clusters SET status = \'interpreted\', interpreted_at = $2, attempts = attempts + 1 WHERE cluster_key = $1', [cluster.cluster_key, now]);
    });
    return out;
  }

  return { run: run, validate: validate, _contains: contains };
})();
