/**
 * Entry decisions. "Why now?" is a condition of entry: code checks fresh
 * evidence, a specific company connection, a verifiable baseline, a usable
 * quote, the price move since publication, the spread, the learned signal
 * score and the portfolio limits. A confident model response alone can never
 * authorize an order. Every buy, skip and wait gets a plain-English reason.
 */
var Decision = (function () {
  function check(list, name, passed, detail, kind) {
    list.push({ name: name, passed: !!passed, detail: detail, kind: kind || (passed ? 'pass' : 'hard') });
    return passed;
  }

  function signalScore(key) {
    return Db.one('SELECT * FROM signal_scores WHERE signal_key = $1', [key]);
  }

  /** Independent confirmation: another cluster (not a syndicated copy) naming this symbol within 48h. */
  function independentConfirmation(idea) {
    var r = Db.one(
      'SELECT c.cluster_key, c.title FROM event_clusters c WHERE c.cluster_key <> $1 AND $2 = ANY(c.symbols) ' +
      'AND c.first_published_at >= $3 ORDER BY c.first_published_at DESC LIMIT 1',
      [idea.cluster_key, idea.symbol, new Date(Util.now().getTime() - 48 * 3600 * 1000).toISOString()]);
    return r;
  }

  /** Event types whose news is a first-time announcement: no earlier state to quote. */
  var FIRST_DISCLOSURE = { earnings: 1, guidance: 1, acquisition: 1, regulatory: 1, legal: 1, material_agreement: 1 };

  function evaluate(idea, gate, policy, watch) {
    var checks = [];
    var now = Util.now();
    var payload = idea.payload, v = idea.validation.cleaned;
    var cluster = Db.one('SELECT * FROM event_clusters WHERE cluster_key = $1', [idea.cluster_key]);
    var w = watch[idea.symbol];
    var ctx = { quote: null, pricePub: null, sizing: null };

    // 1. Why now: what is new, and what was previously known.
    check(checks, 'new_information', true, 'New: ' + payload.what_changed);
    var baselineOk = !idea.validation.flags.baseline_missing;
    // The relaxation needs the announcement itself (a filing or an official release), not an
    // article about it: a news story's own event label is the model's reading, not a fact.
    var officialEv = Db.one('SELECT count(*)::int AS n FROM events WHERE cluster_key = $1 AND is_official', [idea.cluster_key]);
    var hasOfficial = !!(officialEv && officialEv.n > 0);
    if (!baselineOk && FIRST_DISCLOSURE[cluster.event_type] && policy.price_baseline_size_factor > 0 && !hasOfficial) {
      check(checks, 'baseline', false, 'No prior state stated in the evidence, and no official source (filing or company release) for this ' +
        cluster.event_type.replace(/_/g, ' ') + ' — the pre-news price may stand in as the baseline only for an official announcement, not an article about one');
      return finish('skip', 'Skipped ' + idea.symbol + ': the news is an article, not an official announcement, and states nothing about what was known before, so "why now" is unproven.', checks, ctx);
    } else if (!baselineOk && FIRST_DISCLOSURE[cluster.event_type] && policy.price_baseline_size_factor > 0) {
      // A first-time announcement (approval, ruling, deal, results, guidance) has no prior
      // state for the article to quote. What the market knew is then the share price just
      // before publication: a recorded fact, checked below against today's price. The trade
      // is sized down because the evidence is thinner than a stated baseline.
      ctx.priceBaseline = true;
      check(checks, 'baseline', true, 'No prior state stated in the evidence; first-time ' + cluster.event_type.replace(/_/g, ' ') +
        ' announcement, so the baseline is the share price just before publication (checked below); size × ' + policy.price_baseline_size_factor);
    } else {
      check(checks, 'baseline', baselineOk, baselineOk ? 'Previously known: ' + payload.baseline + ' — quoted from evidence' :
        'No verifiable baseline in the evidence, so the system cannot tell what was new versus already expected');
      if (!baselineOk) return finish('skip', 'Skipped ' + idea.symbol + ': cannot establish what was previously known, so "why now" is unproven.', checks, ctx);
    }

    // 2. Fresh evidence.
    var ageH = (now - new Date(cluster.first_published_at)) / 3600000;
    if (!check(checks, 'fresh_evidence', ageH <= policy.max_event_age_hours,
      'Event published ' + Ny.format(cluster.first_published_at) + ' (' + ageH.toFixed(1) + 'h ago; limit ' + policy.max_event_age_hours + 'h); ' +
      cluster.copies + ' cop' + (cluster.copies === 1 ? 'y' : 'ies') + ' grouped as one event')) {
      return finish('skip', 'Skipped ' + idea.symbol + ': the evidence is ' + ageH.toFixed(1) + 'h old, beyond the freshness limit.', checks, ctx, 'expired');
    }

    // 3. Specific company connection (validated in code at interpretation).
    // An economy-wide release must be tied to this company by a figure from the release, not by
    // a general statement that the sector benefits.
    if (v.linkage === 'economy_to_company') {
      var hasFigure = /\d/.test(String(payload.exposure_rationale || ''));
      if (!check(checks, 'company_connection', hasFigure, v.linkage.replace(/_/g, ' ') + ': ' + payload.exposure_rationale +
        (hasFigure ? '' : ' — no figure from the release tied to this company\'s business'))) {
        return finish('skip', 'Skipped ' + idea.symbol + ': the economic release is linked to the company only in general terms, with no figure that bears on its business.', checks, ctx);
      }
    } else {
      check(checks, 'company_connection', true, v.linkage.replace(/_/g, ' ') + ': ' + payload.exposure_rationale);
    }

    // 3b. Analyst opinion is not news about the business. A rating or price-target change
    // counts only alongside an official source (a filing or the company's own release).
    var ANALYST = /price[- ]target|target price|\bPT\b|upgrade[sd]?\b|downgrade[sd]?\b|initiat\w* (coverage|at)|reiterat\w*|\b(overweight|underweight|outperform|underperform|equal[- ]weight|market[- ]perform|buy rating|sell rating|neutral rating|hold rating)\b/i;
    var analystDriven = ANALYST.test(String(payload.what_changed || '')) || ANALYST.test(String(cluster.title || ''));
    if (policy.analyst_notes_need_official && analystDriven) {
      if (!check(checks, 'not_analyst_opinion', hasOfficial, hasOfficial ? 'Analyst note, supported by an official source in the same event'
        : 'The new information is an analyst rating or price-target change, with no official source behind it')) {
        return finish('skip', 'Skipped ' + idea.symbol + ': an analyst\'s rating or price-target change is an opinion, not new information about the business.', checks, ctx);
      }
    }

    // 4. Learned signal quality.
    var sc = signalScore(idea.signal_key);
    var scoreVal = sc ? Number(sc.score) : (policy.score_prior_successes / policy.score_prior_total);
    var scored = sc ? sc.scored : 0;
    var weak = scored >= policy.score_min_scored_for_gate && scoreVal < policy.score_confirm_below;
    if (weak) {
      var conf = independentConfirmation(idea);
      if (!check(checks, 'signal_score', !!conf, 'Signal ' + idea.signal_key + ' score ' + Util.pct(scoreVal, 0) + ' over ' + scored +
        ' scored predictions is below ' + Util.pct(policy.score_confirm_below, 0) + '; independent confirmation ' + (conf ? 'found: ' + conf.title : 'not found'))) {
        return finish('wait', 'Waiting on ' + idea.symbol + ': this signal has a weak record (' + Util.pct(scoreVal, 0) + ' over ' + scored + ') and needs independent confirmation.', checks, ctx);
      }
    } else {
      check(checks, 'signal_score', true, 'Signal ' + idea.signal_key + ' score ' + Util.pct(scoreVal, 0) + ' (' + scored + ' scored)' + (scored < policy.score_min_scored_for_gate ? '; below sample size for gating' : ''));
    }
    check(checks, 'model_confidence', v.confidence >= policy.min_model_confidence, 'Model confidence ' + v.confidence.toFixed(2) +
      ' (filter ≥ ' + policy.min_model_confidence + '; never sufficient on its own)');
    if (v.confidence < policy.min_model_confidence) return finish('skip', 'Skipped ' + idea.symbol + ': the model itself rated the idea weak (' + v.confidence.toFixed(2) + ').', checks, ctx);

    // 5. System gate (pause, daily loss, broker certainty, activation, Gemini).
    if (gate.blocks.length) {
      check(checks, 'entry_gate', false, gate.blocks.join(' | '), 'wait');
      return finish('wait', 'Idea saved for ' + idea.symbol + '; new entries are blocked: ' + gate.blocks[0], checks, ctx);
    }
    if (gate.timing.length) {
      check(checks, 'market_timing', false, gate.timing.join(' | '), 'wait');
      return finish('wait', 'Waiting on ' + idea.symbol + ': ' + gate.timing[0] + '; will re-check with a live quote.', checks, ctx);
    }
    check(checks, 'entry_gate', true, 'Activated, not paused, broker state verified, market open');

    // 5b. Broad market direction (read by the gate; a pause already stopped us above).
    var mkt = gate.marketMove;
    if (!mkt) {
      check(checks, 'market_direction', true, 'S&P 500 move unavailable (no recent ' + policy.market_proxy + ' price); not used to block');
    } else {
      var mktTxt = 'S&P 500 (' + policy.market_proxy + ') ' + (mkt.pct >= 0 ? '+' : '') + Util.pct(mkt.pct, 2) + ' today ($' + mkt.price + ' vs prior close $' + mkt.prev_close + ')';
      ctx.marketHalf = gate.marketLevel === 'half';
      check(checks, 'market_direction', true, mktTxt + (ctx.marketHalf ? '; at or below −' + Util.pct(policy.market_halfsize_drop_pct, 1) + ': this buy is halved' : '; normal size'));
    }

    var existing = Db.one('SELECT id FROM positions WHERE symbol = $1 AND status IN (\'pending_entry\', \'open\', \'closing\')', [idea.symbol]);
    if (!check(checks, 'no_existing_position', !existing, existing ? 'Already holding or entering ' + idea.symbol : 'No open position in ' + idea.symbol)) {
      return finish('wait', 'Waiting on ' + idea.symbol + ': a position is already open; adding would concentrate risk.', checks, ctx);
    }

    // 6. Usable quote and spread.
    var q = MarketData.quote(idea.symbol);
    ctx.quote = q;
    if (!check(checks, 'quote_usable', q.ok && q.age_sec <= policy.max_quote_age_sec && q.bid > 0 && q.ask >= q.bid,
      q.ok ? 'Bid ' + q.bid + ' / ask ' + q.ask + ', quote age ' + q.age_sec + 's (limit ' + policy.max_quote_age_sec + 's), feed ' + q.feed : q.reason, 'wait')) {
      return finish('wait', 'Waiting on ' + idea.symbol + ': ' + (q.ok ? 'the latest quote is ' + q.age_sec + 's old (stale)' : 'no usable quote') + '.', checks, ctx);
    }
    if (q.spread_bps > policy.max_spread_bps) {
      // The free data plan quotes only IEX, whose top of book for a large stock is often far
      // wider than the market-wide spread. A wide IEX quote is therefore cross-checked against
      // recent trades: if the stock is trading steadily, the entry is priced from the last
      // trade plus half the allowed spread (never above the IEX ask), and the limit order
      // simply does not fill if the real market is higher. Unsteady trading still waits.
      var tr = MarketData.recentTrading(idea.symbol);
      ctx.trading = tr;
      var maxRange = policy.max_spread_bps * 2;
      var steady = !!(tr && tr.bars >= 3 && tr.age_sec <= 180 && tr.range_bps !== null && tr.range_bps <= maxRange && tr.last >= q.bid && tr.last <= q.ask);
      var detail = 'IEX quote spread ' + q.spread_bps + ' bps (limit ' + policy.max_spread_bps + '); ' + (tr
        ? 'last ' + tr.bars + ' one-minute bars: last trade ' + tr.last + ', ' + tr.age_sec + 's old, 10-minute range ' + tr.range_bps + ' bps (limit ' + maxRange + ')' + (tr.last >= q.bid && tr.last <= q.ask ? '' : ', last trade outside the quote')
        : 'no recent trades');
      if (!check(checks, 'spread', steady, detail + (steady ? '; quote treated as thin, entry priced from the last trade' : ''), 'wait')) {
        return finish('wait', 'Waiting on ' + idea.symbol + ': spread ' + q.spread_bps + ' bps is too wide and recent trading does not show a steady price to enter at.', checks, ctx);
      }
      q.iex_ask = q.ask;
      q.ask = Math.min(q.ask, Util.round(tr.last * (1 + policy.max_spread_bps / 2 / 10000), 2));
      q.priced_from = 'last_trade';
    } else {
      check(checks, 'spread', true, 'Spread ' + q.spread_bps + ' bps (limit ' + policy.max_spread_bps + ')', 'wait');
    }

    // 7. Price consistent with the rationale: how much already moved since publication?
    var pub = MarketData.priceAt(idea.symbol, cluster.first_published_at);
    ctx.pricePub = pub ? pub.price : null;
    var expected = v.expected_move_pct / 100;
    if (pub) {
      var moved = (q.ask - pub.price) / pub.price;
      var frac = moved / expected;
      if (!check(checks, 'price_vs_publication', frac < policy.max_chase_fraction,
        'Price at publication ' + pub.price + ', now ask ' + q.ask + ' (' + Util.pct(moved) + ' vs expected +' + v.expected_move_pct + '%; ' +
        Math.round(frac * 100) + '% of the move already happened; limit ' + Math.round(policy.max_chase_fraction * 100) + '%)', 'wait')) {
        return finish('wait', 'Waiting on ' + idea.symbol + ': ' + Math.round(frac * 100) + '% of the expected move already happened since publication; the remaining opportunity at ' + q.ask + ' does not justify the risk.', checks, ctx);
      }
      // The market disagreeing: the price moved the other way since publication.
      if (!check(checks, 'market_agrees', frac > -policy.max_against_fraction, frac > -policy.max_against_fraction
        ? 'Price has not moved against the idea by ' + Math.round(policy.max_against_fraction * 100) + '% or more of the expected move since publication'
        : 'Price moved against the idea since publication: ' + Util.pct(moved) + ', ' + Math.round(-frac * 100) + '% of the expected move the wrong way (limit ' + Math.round(policy.max_against_fraction * 100) + '%)', 'wait')) {
        return finish('wait', 'Waiting on ' + idea.symbol + ': the price has moved ' + Util.pct(moved) + ' since the news, against the expected +' + v.expected_move_pct + '%, so the market does not agree yet.', checks, ctx);
      }
      if (!check(checks, 'thesis_not_contradicted', moved > -v.stop_pct, 'Price has not already fallen through the planned stop distance since publication', 'hard')) {
        return finish('skip', 'Skipped ' + idea.symbol + ': price fell ' + Util.pct(moved) + ' since publication, contradicting the thesis.', checks, ctx);
      }
    } else if (ctx.priceBaseline) {
      check(checks, 'price_vs_publication', false, 'Price just before publication unavailable, and it is this trade\'s only baseline', 'wait');
      return finish('wait', 'Waiting on ' + idea.symbol + ': the pre-news price is the only baseline for this announcement and it is not available.', checks, ctx);
    } else {
      var young = ageH <= 1.5;
      if (!check(checks, 'price_vs_publication', young, 'Price at publication unavailable (marked missing); ' + (young ? 'event is under 90 minutes old so little drift is assumed' : 'too old to judge the move without it'), 'wait')) {
        return finish('wait', 'Waiting on ' + idea.symbol + ': cannot measure the move since publication and the event is ' + ageH.toFixed(1) + 'h old.', checks, ctx);
      }
    }

    // 8. Size around what could go wrong.
    var expo = Portfolio.exposure();
    if (!expo.account) return finish('wait', 'Waiting: no reconciled account snapshot.', checks, ctx);
    var adv = MarketData.avgDollarVolume(idea.symbol);
    var s = Risk.size(idea.symbol, q.ask, v.stop_pct, idea.theme_key, policy, expo, adv);
    if (ctx.priceBaseline) {
      var f = policy.price_baseline_size_factor, full = s.shares;
      s.shares = Math.floor(s.shares * f);
      s.notional = Util.round(s.shares * q.ask);
      s.est_loss_if_wrong = Util.round(s.est_loss_if_wrong * (full ? s.shares / full : 0));
      s.theme.after = Util.round(s.theme.existing + s.notional);
      s.binding = s.binding + ', then × ' + f + ' (baseline is the pre-news price)';
    }
    if (ctx.marketHalf) {
      var full2 = s.shares;
      s.shares = Math.floor(s.shares * 0.5);
      s.notional = Util.round(s.shares * q.ask);
      s.est_loss_if_wrong = Util.round(s.est_loss_if_wrong * (full2 ? s.shares / full2 : 0));
      s.theme.after = Util.round(s.theme.existing + s.notional);
      s.binding = s.binding + ', then × 0.5 (S&P 500 down ' + Util.pct(-mkt.pct, 2) + ' today)';
    }
    ctx.sizing = s;
    var siblings = Db.query('SELECT symbol, status FROM ideas WHERE theme_key = $1 AND id <> $2', [idea.theme_key, idea.id]);
    s.theme.sibling_ideas = siblings;
    check(checks, 'event_exposure', s.components.event_cap > 0, 'Combined exposure to this event: existing ' + Util.money(s.theme.existing) +
      (s.theme.symbols.length ? ' (' + s.theme.symbols.join(', ') + ')' : '') + ' + this trade ' + Util.money(s.notional) + ' = ' + Util.money(s.theme.after) +
      ' vs cap ' + Util.money(s.theme.cap) + (siblings.length ? '; other ideas from the same event: ' + siblings.map(function (x) { return x.symbol + ' (' + x.status + ')'; }).join(', ') : ''));
    if (!check(checks, 'sizing', s.shares >= 1 && s.notional >= policy.min_order_usd,
      s.shares + ' shares ≈ ' + Util.money(s.notional) + '; bound by ' + s.binding + '; est. loss if wrong ' + Util.money(s.est_loss_if_wrong) + ' (' + s.est_loss_basis + ')', 'wait')) {
      return finish('wait', 'Waiting on ' + idea.symbol + ': available size ' + Util.money(s.notional) + ' (bound by ' + s.binding + ') is below the ' + Util.money(policy.min_order_usd) + ' minimum.', checks, ctx);
    }
    return finish('buy', 'Buy ' + s.shares + ' ' + idea.symbol + ' (~' + Util.money(s.notional) + ', ' + Util.pct(s.notional / s.equity, 1) + ' of equity): ' +
      payload.what_changed + ' Entry now because ' + (pub ? 'only ' + Math.round(((q.ask - pub.price) / pub.price) / expected * 100) + '% of the expected move has happened' : 'the event is fresh') +
      '. Exit at -' + Util.pct(v.stop_pct, 1) + ' stop, +' + Util.pct(v.target_pct, 1) + ' target, or by session ' + v.horizon_sessions + '.', checks, ctx);
  }

  function finish(outcome, reason, checks, ctx, ideaStatus) {
    return { outcome: outcome, reason: reason, checks: checks, ctx: ctx, ideaStatus: ideaStatus };
  }

  function record(idea, d) {
    var fp = d.outcome + '|' + d.reason.replace(/[\d.,$%]+/g, '#');
    var last = Db.one('SELECT fingerprint FROM decisions WHERE idea_id = $1 ORDER BY decided_at DESC, id DESC LIMIT 1', [idea.id]);
    if (last && last.fingerprint === fp && d.outcome !== 'buy') return null; // unchanged wait: don't spam the timeline
    var q = d.ctx.quote;
    return Db.one(
      'INSERT INTO decisions (idea_id, symbol, decided_at, outcome, reason, checks, sizing, quote, price_at_publication, price_at_decision, fingerprint) ' +
      'VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11) RETURNING id',
      [idea.id, idea.symbol, Util.iso(Util.now()), d.outcome, d.reason, JSON.stringify(d.checks), d.ctx.sizing ? JSON.stringify(d.ctx.sizing) : null,
        q ? JSON.stringify(q) : null, d.ctx.pricePub, q && q.ok ? q.ask : null, fp]);
  }

  /** Evaluate all waiting ideas; place entries for those that pass. */
  function run(gate) {
    var policy = Config.policy();
    var watch = Config.watchlistMap();
    var now = Util.iso(Util.now());
    var expired = Db.query('UPDATE ideas SET status = \'expired\', status_reason = $2 WHERE status = \'waiting\' AND expires_at <= $1 RETURNING id, symbol',
      [now, 'Evidence aged past the freshness limit without a valid entry']);
    expired.forEach(function (x) {
      Db.query('INSERT INTO decisions (idea_id, symbol, decided_at, outcome, reason, checks, fingerprint) VALUES ($1,$2,$3,\'skip\',$4,\'[]\'::jsonb,\'expired\')',
        [x.id, x.symbol, now, 'Idea for ' + x.symbol + ' expired: the evidence aged past the freshness limit without a valid entry.']);
    });
    var ideas = Db.query('SELECT * FROM ideas WHERE status = \'waiting\' ORDER BY created_at ASC');
    var out = { evaluated: 0, buys: 0, waits: 0, skips: 0 };
    ideas.forEach(function (idea) {
      var d = evaluate(idea, gate, policy, watch);
      out.evaluated++;
      var rec = record(idea, d);
      Db.query('UPDATE ideas SET last_review_at = $2, status_reason = $3 WHERE id = $1', [idea.id, now, d.reason]);
      if (d.outcome === 'skip') {
        out.skips++;
        Db.query('UPDATE ideas SET status = $2 WHERE id = $1', [idea.id, d.ideaStatus || 'rejected']);
      } else if (d.outcome === 'wait') {
        out.waits++;
      } else if (d.outcome === 'buy') {
        var placed = Orders.openPosition(idea, rec.id, d, policy);
        if (placed.ok) { out.buys++; gate = Gate.entries(); } // portfolio changed: re-read gate (max positions etc.)
      }
    });
    return out;
  }

  /**
   * Operator: ideas skipped earlier only because no prior state was quoted, whose event is
   * a first-time announcement still inside the freshness window, go back to 'waiting' and
   * are re-checked under the current rules. Their earlier decisions stay on record.
   */
  function reopenBaselineSkips() {
    var now = Util.iso(Util.now());
    var rows = Db.query(
      "SELECT i.id, i.symbol, c.event_type FROM ideas i JOIN event_clusters c ON c.cluster_key = i.cluster_key " +
      "WHERE i.status = 'rejected' AND i.expires_at > $1 AND (i.validation->'flags'->>'baseline_missing') = 'true' " +
      "AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.idea_id = i.id AND d.outcome = 'skip' AND d.reason NOT LIKE '%cannot establish what was previously known%')", [now]);
    var reopened = [];
    rows.forEach(function (r) {
      if (!FIRST_DISCLOSURE[r.event_type]) return;
      Db.query("UPDATE ideas SET status = 'waiting', status_reason = $2 WHERE id = $1 AND status = 'rejected'", [r.id, 'Re-opened: first-time announcement may use the pre-news price as its baseline']);
      State.audit('operator', 'idea_reopened', { idea_id: Number(r.id), symbol: r.symbol, event_type: r.event_type, rule: 'price_baseline' });
      reopened.push(r.symbol + ' (' + r.event_type + ')');
    });
    return { checked: rows.length, reopened: reopened };
  }

  return { run: run, evaluate: evaluate, reopenBaselineSkips: reopenBaselineSkips };
})();
