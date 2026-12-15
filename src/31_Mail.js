/**
 * Morning report (once per trading day) and the authorized instruction inbox.
 *
 * MAIL_MODE (Script Property):
 *   test (default) — reports go to TEST_MAIL_TO if set, otherwise are only
 *                    stored in Neon. Fixture reports can never reach the
 *                    assessment address.
 *   live           — reports go to policy.report_recipient. Refused in demo env.
 */
var Reports = (function () {
  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  function build(day) {
    var o = Views.overview();
    var prev = Db.one('SELECT created_at FROM reports WHERE kind = \'morning\' AND report_date < $1 ORDER BY report_date DESC LIMIT 1', [day]);
    var since = prev ? prev.created_at : (o.activation.activated_at || new Date(Util.now().getTime() - 3 * 86400000).toISOString());
    var fills = Db.query('SELECT f.symbol, f.side, f.qty, f.price, f.filled_at, i.purpose, i.reason, p.id AS position_id, p.exit_reason, p.exit_detail, ' +
      '(SELECT e.url FROM ideas d JOIN event_clusters c ON c.cluster_key = d.cluster_key JOIN events e ON e.id = c.primary_event_id WHERE d.id = p.idea_id) AS source_url ' +
      'FROM fills f JOIN order_intents i ON i.broker_order_id = f.broker_order_id JOIN positions p ON p.id = i.position_id WHERE f.filled_at > $1 ORDER BY f.filled_at', [since]);
    var closed = Db.query('SELECT p.symbol, p.realized_pnl, p.exit_reason, l.prediction_result, l.excess_return, l.benchmark, l.signal_key, l.signal_old_score, l.signal_new_score, l.eligibility_effect ' +
      'FROM positions p JOIN learning_updates l ON l.position_id = p.id WHERE l.created_at > $1 ORDER BY p.closed_at', [since]);
    var pending = Db.query('SELECT symbol, side, qty, filled_qty, status, client_order_id FROM order_intents WHERE status = ANY($1::text[])', [Orders.LIVE]);
    var waiting = Db.query('SELECT symbol, status_reason FROM ideas WHERE status = \'waiting\' ORDER BY created_at');
    var env = o.env;
    var k = o.kpis;
    var pd = MarketCalendar.previousTradingDay(day), pss = MarketCalendar.session(pd);
    var snapPrev = Db.one('SELECT last_equity FROM account_snapshots WHERE taken_at >= $1 AND taken_at <= $2 ORDER BY taken_at DESC LIMIT 1', [pss.open.toISOString(), pss.close.toISOString()]);
    var prevSessionChange = (snapPrev && snapPrev.last_equity && k.last_close_equity) ? k.last_close_equity - Number(snapPrev.last_equity) : null;
    var subject = '[' + (env.env === 'demo' ? 'DEMO' : 'Anchorline Paper') + '] ' + day + ' pre-open: ' +
      (prevSessionChange === null ? 'equity ' + Util.money(k.equity) : Util.signedMoney(prevSessionChange) + ' on ' + pd) +
      ' · ' + o.progress.completed + ' completed trade' + (o.progress.completed === 1 ? '' : 's') + (o.attention.length ? ' · ' + o.attention.length + ' item(s) need attention' : '');
    var L = [];
    L.push(env.label + ' — ' + env.detail);
    L.push('');
    L.push('1. NEEDS YOUR ATTENTION');
    if (!o.attention.length) L.push('   Nothing. ' + o.status_line);
    o.attention.forEach(function (a) { L.push('   [' + a.level.toUpperCase() + '] ' + a.title + ' — ' + a.detail); });
    L.push('   ' + o.status_line);
    L.push('');
    L.push('2. HOW MUCH DID WE GAIN OR LOSE?');
    var prevDay = MarketCalendar.previousTradingDay(day), ps = MarketCalendar.session(prevDay);
    var inPrev = Db.one('SELECT last_equity FROM account_snapshots WHERE taken_at >= $1 AND taken_at <= $2 ORDER BY taken_at DESC LIMIT 1', [ps.open.toISOString(), ps.close.toISOString()]);
    var prevChange = (inPrev && inPrev.last_equity && k.last_close_equity) ? k.last_close_equity - Number(inPrev.last_equity) : null;
    L.push('   Previous session (' + prevDay + '): ' + (prevChange === null ? 'not available (no snapshot from that session; marked missing)' : Util.signedMoney(prevChange) + ', closing equity ' + Util.money(k.last_close_equity)));
    L.push('   Equity now ' + Util.money(k.equity) + ' (' + Util.signedMoney(k.change_since_close) + ' vs prior close)');
    L.push('   Realized P&L (from fills) ' + Util.signedMoney(k.realized_pnl_total) + ' · Unrealized ' + Util.signedMoney(k.unrealized_pnl) + ' · Cash ' + Util.money(k.cash));
    L.push('   Since start: ' + (k.return_since_start === null ? 'n/a' : Util.pct(k.return_since_start)) + ' · ' + o.progress.note);
    L.push('');
    L.push('3. WHAT DROVE IT?');
    if (!o.contributors.length) L.push('   No position-level P&L today.');
    o.contributors.forEach(function (c) { L.push('   ' + c.symbol + ' ' + Util.signedMoney(c.pnl)); });
    L.push('');
    L.push('4. CONFIRMED FILLS SINCE THE LAST REPORT (completed, from Alpaca)');
    if (!fills.length) L.push('   None. ' + (o.activation.activated ? 'No entry passed every check, or the market was closed.' : 'Trading is not activated yet.'));
    fills.forEach(function (f) {
      L.push('   ' + Ny.format(f.filled_at) + ' ' + f.side.toUpperCase() + ' ' + Number(f.qty) + ' ' + f.symbol + ' @ ' + Number(f.price) + ' — ' + Util.truncate(f.purpose === 'entry' ? f.reason : (f.exit_detail || f.reason), 220));
      if (f.source_url) L.push('      Source: ' + f.source_url);
    });
    L.push('');
    L.push('5. RESULTS OF EARLIER TRADES');
    if (!closed.length) L.push('   No trades completed since the last report.');
    closed.forEach(function (c) {
      L.push('   ' + c.symbol + ': ' + Util.signedMoney(Number(c.realized_pnl)) + ' (' + c.exit_reason + '). Made money: ' + (Number(c.realized_pnl) > 0 ? 'yes' : 'no') +
        '. Prediction vs ' + (c.benchmark || 'benchmark') + ': ' + c.prediction_result + (c.excess_return !== null ? ' (excess ' + Util.pct(Number(c.excess_return)) + ')' : '') +
        '. Signal ' + c.signal_key + ' ' + Util.pct(Number(c.signal_old_score), 0) + ' → ' + Util.pct(Number(c.signal_new_score), 0) + '. ' + c.eligibility_effect);
    });
    L.push('');
    L.push('6. WHAT WE STILL OWN AND WHY');
    if (!o.positions.length) L.push('   No open positions.');
    o.positions.forEach(function (p) {
      L.push('   ' + p.symbol + ' ' + (p.qty === null ? '?' : p.qty) + ' sh @ ' + p.avg_entry + ', now ' + (p.price || 'n/a') + ' (' + Util.signedMoney(p.unrealized) + '). Why: ' + Util.truncate(p.why, 160) +
        ' Exit: stop ' + p.stop + ' / target ' + p.target + ' / by ' + p.exit_deadline_et + '.');
    });
    L.push('');
    L.push('7. PENDING ORDERS AND PLANNED ACTIVITY (not completed)');
    if (!pending.length && !waiting.length) L.push('   None.');
    pending.forEach(function (x) { L.push('   Order ' + x.side + ' ' + Number(x.qty) + ' ' + x.symbol + ' — ' + x.status + ' (' + Number(x.filled_qty) + ' filled), ' + x.client_order_id); });
    waiting.forEach(function (w) { L.push('   Idea ' + w.symbol + ' (not an order): ' + Util.truncate(w.status_reason, 180)); });
    L.push('');
    L.push('8. SERVICES');
    o.health.forEach(function (h) { L.push('   ' + h.label + ': ' + h.status + (h.last_success_at ? ' (last ok ' + Ny.format(h.last_success_at) + ')' : '')); });
    L.push('   Cost today: ' + o.costs.summary);
    L.push('');
    L.push('Reply from the authorized address with lines like "SET daily_loss_limit_pct = 1.5%" or "PAUSE ENTRIES". Email cannot enable real-money trading.');
    var text = L.join('\n');
    var html = '<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1d2430"><pre style="font-family:Consolas,Menlo,monospace;font-size:13px;white-space:pre-wrap">' + esc(text) + '</pre></div>';
    return { subject: subject, text: text, html: html };
  }

  /** Send the morning report once per trading day, lead minutes before the open. */
  function maybeSendMorning(force) {
    var p = Config.policy();
    var now = Util.now();
    var day = Ny.parts(now).date;
    var s = MarketCalendar.session(day);
    if (!s && !force) return { sent: false, reason: 'Not a trading day' };
    if (!force && now < new Date(s.open.getTime() - p.report_lead_minutes * 60000)) return { sent: false, reason: 'Before report time' };
    if (!force && now >= s.close) return { sent: false, reason: 'Missed today\'s pre-open window; not sending a late duplicate' };
    var existing = Db.one('SELECT status FROM reports WHERE report_date = $1 AND kind = \'morning\'', [day]);
    if (existing) return { sent: false, reason: 'Already ' + existing.status };
    var r = build(day);
    var env = Config.appEnv(), mode = Config.mailMode();
    var to = (mode === 'live' && env === 'paper') ? p.report_recipient : Config.setting('TEST_MAIL_TO', '');
    // In live mode the operator is copied: REPORT_CC if set, otherwise TEST_MAIL_TO.
    var cc = (mode === 'live' && env === 'paper') ? String(Config.setting('REPORT_CC', Config.setting('TEST_MAIL_TO', '')) || '').trim() : '';
    if (cc && cc.toLowerCase() === String(to).toLowerCase()) cc = '';
    var claimed = Db.one('INSERT INTO reports (report_date, kind, status, recipient, subject, body_text, body_html, created_at) VALUES ($1, \'morning\', \'sending\', $2, $3, $4, $5, $6) ' +
      'ON CONFLICT (report_date, kind) DO NOTHING RETURNING report_date', [day, to || null, r.subject, r.text, r.html, Util.iso(now)]);
    if (!claimed) return { sent: false, reason: 'Another run claimed this report' };
    if (!to || env === 'demo') {
      Db.query('UPDATE reports SET status = \'stored_test_mode\' WHERE report_date = $1 AND kind = \'morning\'', [day]);
      return { sent: false, stored: true, reason: 'Test mail mode: stored only' };
    }
    try {
      var opts = { htmlBody: r.html, name: 'Anchorline Capital' };
      if (cc) opts.cc = cc;
      GmailApp.sendEmail(to, r.subject, r.text, opts);
      Db.query('UPDATE reports SET status = \'sent\', sent_at = $2 WHERE report_date = $1 AND kind = \'morning\'', [day, Util.iso(Util.now())]);
      Health.record('gmail', 'ok', null, {});
      Health.usage('gmail', {});
      return { sent: true, to: mode === 'live' ? 'assessment address' : 'test address' };
    } catch (e) {
      // Gmail may or may not have sent it; never resend automatically.
      Db.query('UPDATE reports SET status = \'send_uncertain\' WHERE report_date = $1 AND kind = \'morning\'', [day]);
      Health.record('gmail', 'degraded', Util.errMessage(e));
      return { sent: false, reason: 'Send failed or uncertain: ' + Util.errMessage(e) };
    }
  }

  return { build: build, maybeSendMorning: maybeSendMorning };
})();

var Inbox = (function () {
  var LABEL = 'anchorline-processed';

  function addressOf(from) {
    var m = /<([^>]+)>/.exec(from || '');
    return String(m ? m[1] : from || '').trim().toLowerCase();
  }

  /** Read SPF/DKIM/DMARC results Gmail stamped on the message. */
  function authEvidence(raw, sender) {
    var domain = sender.split('@')[1] || '';
    var header = '';
    var m = /^Authentication-Results:([\s\S]*?)\r?\n(?=\S)/im.exec(raw || '');
    if (m) header = m[1].replace(/\s+/g, ' ');
    var dkim = new RegExp('dkim=pass[^;]*header\\.(i|d)=@?([a-z0-9.-]*' + domain.replace(/\./g, '\\.') + ')', 'i').test(header);
    var spf = /spf=pass/i.test(header);
    var dmarc = /dmarc=pass/i.test(header);
    return { header_present: !!header, spf: spf, dkim_aligned: dkim, dmarc: dmarc, ok: dmarc || (spf && dkim) };
  }

  var REAL_MONEY = /(live|real)[ -]?(money|trading|account)|api\.alpaca\.markets(?!\S*paper)|disable paper|switch to live/i;

  /** Parse supported instructions. Any unrecognised non-empty line makes the message ambiguous. */
  function parse(body) {
    var lines = String(body || '').split(/\r?\n/);
    var out = [], unknown = [], realMoney = false;
    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i].trim();
      if (/^(--|__|sent from|on .* wrote:|>)/i.test(raw)) break; // signature / quoted reply
      if (!raw) continue;
      if (REAL_MONEY.test(raw)) { realMoney = true; continue; }
      var m;
      if (/^(pause|stop) (new )?entries\b/i.test(raw)) { out.push({ op: 'pause', reason: raw }); continue; }
      if (/^resume (new )?entries\b/i.test(raw)) { out.push({ op: 'resume' }); continue; }
      if ((m = /^set\s+([a-z_]+)\s*(=|to)\s*([0-9.]+)\s*(%|bps)?\s*$/i.exec(raw))) { out.push({ op: 'set', key: m[1].toLowerCase(), value: Number(m[3]), unit: m[4] || '' }); continue; }
      if ((m = /^family\s+([A-Za-z0-9_-]+)\s+share\s*(=|to)?\s*([0-9.]+)\s*%\s*(?:label\s+"([^"]+)")?$/i.exec(raw))) { out.push({ op: 'family', family_id: m[1], share_pct: Number(m[3]), label: m[4] || m[1] }); continue; }
      if (/^(hi|hello|dear|thanks|thank you|regards|best|cheers|karthik)\b[\s,!.]*$/i.test(raw)) continue;
      unknown.push(raw);
    }
    return { instructions: out, unknown: unknown, realMoney: realMoney };
  }

  function normalizeValue(key, inst) {
    var spec = Config.EMAIL_MUTABLE[key];
    if (!spec) return { error: '"' + key + '" cannot be changed by email' };
    var v = inst.value;
    if (spec.kind === 'pct') v = inst.unit === '%' ? v / 100 : (v > 1 ? NaN : v);
    if (spec.kind === 'int') v = Math.round(v);
    if (isNaN(v)) return { error: key + ': give percentages with a % sign (e.g. 4%)' };
    if (v < spec.min || v > spec.max) return { error: key + ' = ' + v + ' is outside the allowed range ' + spec.min + '–' + spec.max };
    return { value: v };
  }

  function processMessage(msg) {
    var p = Config.policy();
    var messageId = (msg.getHeader && msg.getHeader('Message-ID')) || msg.getId();
    var already = Db.one('SELECT status FROM inbox_messages WHERE message_id = $1', [messageId]);
    if (already) return { duplicate: true, status: already.status };
    var sender = addressOf(msg.getFrom());
    var rec = function (status, result, instructions, auth, version) {
      Db.query('INSERT INTO inbox_messages (message_id, gmail_id, from_address, received_at, auth_evidence, status, instructions, result, policy_version, processed_at) ' +
        'VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10) ON CONFLICT (message_id) DO NOTHING',
        [messageId, msg.getId(), sender, Util.iso(msg.getDate()), JSON.stringify(auth || {}), status, JSON.stringify(instructions || []), result, version || null, Util.iso(Util.now())]);
      return { status: status, result: result };
    };
    if (sender !== String(p.authorized_instruction_sender).toLowerCase()) return rec('ignored_sender', 'Sender is not the authorized address; ignored.', [], {});
    var auth = authEvidence(msg.getRawContent(), sender);
    if (!auth.ok) return rec('rejected', 'Message claims the authorized address but lacks passing DMARC or SPF+DKIM evidence; not applied.', [], auth);
    var parsed = parse(msg.getPlainBody());
    if (parsed.realMoney) {
      State.audit('email', 'real_money_request_rejected', { message_id: messageId });
      return rec('rejected', 'The message asks for real-money/live trading. This system is paper-only; email cannot change that. Nothing applied.', parsed.instructions, auth);
    }
    if (parsed.unknown.length) return rec('needs_review', 'Unrecognised instruction(s): "' + Util.truncate(parsed.unknown.join(' | '), 200) + '". Nothing applied; continuing under the last valid rules.', parsed.instructions, auth);
    if (!parsed.instructions.length) return rec('no_instructions', 'No instructions found.', [], auth);
    var changes = [], errors = [], ops = [];
    parsed.instructions.forEach(function (inst) {
      if (inst.op === 'set') {
        var n = normalizeValue(inst.key, inst);
        if (n.error) errors.push(n.error); else changes.push({ key: inst.key, previous: p[inst.key], value: n.value });
      } else ops.push(inst);
    });
    if (errors.length) return rec('needs_review', 'Invalid instruction(s): ' + errors.join('; ') + '. Nothing applied; continuing under the last valid rules.', parsed.instructions, auth);
    var now = Util.iso(Util.now());
    var version = null;
    if (changes.length) {
      var cur = Db.one('SELECT version, settings FROM policy_versions ORDER BY version DESC LIMIT 1');
      var settings = cur ? cur.settings : {};
      changes.forEach(function (c) { settings[c.key] = c.value; });
      version = (cur ? cur.version : 0) + 1;
      Db.query('INSERT INTO policy_versions (version, settings, changes, source, source_ref, effective_at, created_at) VALUES ($1, $2::jsonb, $3::jsonb, \'email\', $4, $5, $5)',
        [version, JSON.stringify(settings), JSON.stringify(changes), messageId, now]);
      Config.resetCache();
    }
    ops.forEach(function (o) {
      if (o.op === 'pause') State.set('operator_pause', { paused: true, by: sender + ' (email)', at: now, reason: Util.truncate(o.reason, 120), message_id: messageId }, 'email');
      if (o.op === 'resume') State.set('operator_pause', { paused: false, by: sender + ' (email)', at: now, message_id: messageId }, 'email');
      if (o.op === 'family') Db.query('INSERT INTO family_allocations (family_id, label, share_pct, effective_at, source, source_ref) VALUES ($1,$2,$3,$4,\'email\',$5)', [o.family_id, o.label, o.share_pct, now, messageId]);
    });
    State.audit('email', 'instructions_applied', { message_id: messageId, changes: changes, ops: ops });
    return rec('applied', 'Applied: ' + changes.map(function (c) { return c.key + ' ' + c.previous + ' → ' + c.value; }).concat(ops.map(function (o) { return o.op + (o.family_id ? ' ' + o.family_id + ' ' + o.share_pct + '%' : ''); })).join(', ') +
      (version ? ' (policy v' + version + ', effective ' + Ny.format(now) + ')' : ''), parsed.instructions, auth, version);
  }

  function process() {
    var threads = GmailApp.search('in:inbox newer_than:7d -label:' + LABEL, 0, 30);
    var label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
    var results = [];
    threads.forEach(function (t) {
      t.getMessages().forEach(function (m) { results.push(processMessage(m)); });
      t.addLabel(label);
    });
    Health.record('gmail', 'ok', null, { processed: results.length });
    return results;
  }

  return { process: process, processMessage: processMessage, parse: parse, authEvidence: authEvidence };
})();
