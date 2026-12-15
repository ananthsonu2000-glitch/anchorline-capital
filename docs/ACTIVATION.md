# Activation checklist

Setup is **non-trading by default**. Nothing is bought until step 9. Run every
function from the Apps Script editor (select it in the toolbar, then **Run**)
while signed in as the dedicated pilot Gmail account that owns the script.

1. **Deploy** the code (README §4) and copy the web-app `/exec` URL.
2. **Script Properties** (⚙ Project Settings ▸ Script Properties):
   - Secrets: `DATABASE_URL`, `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY`, `GEMINI_API_KEY`
   - `APP_ENV` = `paper`
   - `MAIL_MODE` = `test`
   - `TEST_MAIL_TO` = your own inbox
   - `SEC_USER_AGENT` = `Anchorline Capital pilot <contact email>`
   - `DASHBOARD_LINK_SECRET` = a long random string
3. **Authorize:** run `setupDatabase`. Google shows the consent screen for the
   scopes in `appsscript.json` (external requests, triggers, Gmail, your email
   address). Approve it. This step creates the Neon schema and marks the
   database as `paper`.
4. **Read-only checks:** run `runConnectivityChecks` and read the log. Every
   critical line must say PASS: secrets, Neon SQL over HTTPS, Neon environment,
   Alpaca **paper** account, no-shorting and 1× margin, Gemini model. Alpaca
   news, SEC, Fed, BLS and Gmail are reported too; a failed feed shows as
   *unavailable* and the others continue. Nothing is ordered. The SEC check may
   correct watchlist CIKs in Neon.
5. If `alpaca_account_safety` fails, run `applySafeAccountSettings`. It changes
   the Alpaca **paper** account: shorting off, margin multiplier 1. Then rerun
   step 4.
6. **Dashboard users:** set these Script Properties, then run
   `syncDashboardAccess`:
   - `DASHBOARD_USERS` = `karthik@…:investment_head, owner@…:owner, family@…:family:FAMILY-01`
   - `FAMILY_ALLOCATIONS` = `FAMILY-01:<percent>:<label>`. Leave it empty until
     you are given the share; the Family view shows *not configured* meanwhile.
   - `REPRESENTATIVE_FAMILY_ID` = `FAMILY-01`

   Then run `createDashboardLinks`, which logs one signed 7-day link per user
   plus the evaluator demo link. Send each person only their own link.
7. **Mail test:** run `sendTestReportNow` (it goes to `TEST_MAIL_TO` only).
   From Karthik's address, send the pilot inbox `SET max_spread_bps = 25` and
   check the dashboard's **Active rules** after the next cycle.
8. **Trigger:** run `installTrigger` (one 5-minute trigger for `runCycle`).
   Reconciliation, news and reports start now. Entries are still off.
9. **Go live (deliberate):**
   - Set `MAIL_MODE` = `live`. Morning reports now go to
     squad_1@pg27.mesaschool.co.
   - Run `activatePaperTrading`. It refuses unless the critical checks passed
     within the last 12 hours and the trigger exists. It records the **actual**
     activation time and starting equity.
10. **Evaluator check:** open the `/exec` URL with an Investment Head link and
    confirm the badge reads **ALPACA PAPER**, not DEMO. Confirm the last
    reconciliation time is recent and the activation time is shown. Open
    `/exec?view=demo` for the clearly labelled fixture walkthrough.

**To stop new entries:** use **Pause new entries** on the dashboard, or run
`deactivatePaperTrading`. Exits, reconciliation and reports continue.
