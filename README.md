# Anchorline Capital: news-driven US equity paper-trading pilot

An autonomous pilot that reads company filings and economic releases, forms
structured trade hypotheses with Gemini, checks them with code, sizes each
trade around what could go wrong, and trades **Alpaca Paper only**. It reports
to the investment head every morning and keeps a reviewable record of every
decision.

- **Scheduler:** Google Apps Script, 5-minute installable trigger
- **Database:** Neon Postgres (the only persistent store), over HTTPS
- **Interpretation:** Gemini API, structured JSON output
- **Broker:** Alpaca Paper (`paper-api.alpaca.markets`, hard-coded)
- **Mail:** a dedicated Gmail inbox through Apps Script
- **Dashboard:** Apps Script HTML Service. The same UI runs locally with fixture data.

> **Fixture vs. paper.** Everything you can run locally uses a simulated
> clock, a fake broker and scripted news marked `[FIXTURE]`. The UI labels it
> **DEMO · FIXTURE DATA**. None of it is Alpaca Paper evidence. Paper results
> exist only after you deploy, enter credentials and run `activatePaperTrading()`.

---

## 1. Open the demo now (no credentials)

```powershell
npm install
npm run demo
npm run preview
```

Open http://127.0.0.1:8787/ to use the live local demo. The browser calls the
same server API as production, backed by a local Postgres (PGlite) database.
Open http://127.0.0.1:8787/?view=demo for the static snapshot that the deployed
web app serves to evaluators at `<web-app-url>?view=demo`.

In the demo you can switch between the **Investment Head**, **Family** and
**Owner** roles. Role switching exists **only** in the fixture demo.
Production roles come from authenticated users.

The demo journey, all run through the real code in `src/`:

| Fixture event | What the system does |
|---|---|
| COST 8-K + two syndicated news copies | Grouped as **one** event → buy at the open → **partial fill, then complete** → target hit next day → closed → signal score 50% → 60% |
| Fed statement (one economic event) | NEE and DUK share one event-exposure budget. JPM idea **rejected by code** (it predicts a decline; the pilot is long-only). **DUK waits** because most of the move already happened, then expires: the **skip example** |
| NEE | Bought → gaps through its stop next morning → loss → prediction failed → score 50% → 40% |
| XOM article with a prompt-injection attempt | No idea, no order |
| LLY 8-K after the close | Waits overnight → **stale quote** → buys after a fresh quote → still open |
| BLS feed blocked | Shown as *feed unavailable*; other sources continue |
| Three emails | Authorized change **applied** (policy v2), outsider **ignored**, ambiguous request **flagged** |

## 2. Tests

```powershell
npm test
```

57 tests run the real `src/` code against an in-memory Postgres and the
fixture world. They cover:

- **Recovery:** Alpaca accepts an order, the response is lost, the scheduler
  restarts. The system finds the order by `client_order_id`, reconciles the
  filled quantity and makes **zero duplicate POSTs**, measured at the wire. Also
  covered: a crash after the order is claimed, a request that never arrived
  (it becomes `not_found` and is never resent), and an Alpaca outage.
- **Gemini outage:** new AI entries stop; reconciliation, stop and target exits,
  learning and reports continue.
- **Duplicates and overlap:** duplicate headlines and overlapping cycles (script
  lock, database lease, unique indexes). Replaying the same fixture adds no
  order, report, event, idea or score update.
- **Rules:** partial fills, stale quotes, and sizing limits including pending
  orders (name cap, cash reserve, event cap, liquidity). Size never grows after
  a loss. Three-session exits across weekends, holidays and early closes;
  final-day closure; daily loss pause; operator pause.
- **Email:** spoofed, unauthenticated, duplicate, ambiguous, out-of-bounds and
  real-money instructions. Test-mail routing.
- **Access:** family isolation, signed-link forgery and expiry, operator
  functions refused to web visitors.
- **Contracts:** the Neon wire format and type parsing, and the secret scan.

```powershell
npm run check:secrets
```

## 3. Architecture

```
Apps Script (every 5 min, runCycle)
  1 reconcile    Alpaca account, positions, order intents (by client_order_id), FILL activities → Neon
  2 inbox        Karthik's authenticated instructions → versioned policy
  3 daily loss   breach pauses NEW entries only
  4 exits        stop / target / 3-session time / final day / 10% cap trim; runs even if Gemini is down
  5 news         SEC EDGAR 8-K + EX-99, Fed RSS, BLS RSS, Alpaca news, Business Wire + PR Newswire
                 (watchlist companies' own releases only), EIA, BEA, Census → events (cursored, de-duplicated, clustered)
  6 interpret    Gemini → structured hypothesis → code validation (verbatim quotes, real event ids, exposure map)
  7 entries      "why now?" checks → risk sizing → durable intent in Neon → Alpaca order
  8 report       pre-open email once per trading day
Dashboard (HTML Service web app) ← api_* functions, role checked on the server for every call
```

| Path | Purpose |
|---|---|
| `src/*.js`, `src/Dashboard.html` | The application. The same files run in Apps Script and in local tests. |
| `migrations/001_init.sql` | Neon schema: uniqueness constraints carry the idempotency guarantees |
| `fixtures/demo-scenario.js` | The scripted `[FIXTURE]` journey |
| `local/` | Local harness: PGlite as a Neon stand-in, fake broker/feeds/Gmail, preview server |
| `test/` | `node:test` suite |
| `tools/build-gas.js` | Builds `dist/gas/` for `clasp push`, then runs the secret scan |
| `config/script-properties.example.json` | Placeholder Script Properties |
| `docs/RISK_POLICY.md` | Defaults, how each limit is calculated, what happens when reached |
| `docs/ACTIVATION.md` | Short activation checklist |

### Apps Script → Neon: how it works

Apps Script cannot open TCP sockets or import npm packages, so a Postgres wire
client such as `pg` cannot run there. Fetching a `postgresql://` URL does not
work either.

Neon serves **SQL over HTTPS**. Its own `@neondatabase/serverless` driver uses
this transport by default, and `src/02_Db.js` speaks the same protocol with
`UrlFetchApp`. I verified it against the driver source (v1.2.2):

- `POST https://api.<your-endpoint's region host>/sql`. The first DNS label of
  the endpoint host is replaced by `api.`, exactly as the driver does.
- Headers: `Neon-Connection-String: <DATABASE_URL>`, `Neon-Raw-Text-Output: true`, `Neon-Array-Mode: true`.
- Body: `{"query": "...", "params": [...]}`, or `{"queries": [...]}` for one
  non-interactive transaction.
- Values come back as Postgres text and are parsed by type OID.

The connection string travels only in a server-side HTTPS header, read from
Script Properties.

**Smoke test:** `runConnectivityChecks()` runs `SELECT 1` through this path and
reports the result. The wire format is unit-tested against a local emulator. It
has **not** been exercised against your Neon project yet; that needs your
`DATABASE_URL`.

### Durable orders

1. The position and the order intent (`client_order_id = AL-<position>-entry-1`)
   are written to Neon in one statement **before** Alpaca is contacted.
2. The intent is claimed with `intended → submitting` (a compare-and-set), and
   only then is the order POSTed.
3. If the response is lost, the intent becomes `unknown`, broker state becomes
   `uncertain`, and new entries pause. The intent is resolved **only** by
   `GET /v2/orders:by_client_order_id`. If the order is still not found after
   10 minutes, it is marked `not_found` and is never resubmitted.
4. Partial unique indexes allow one live order per position and purpose, one
   active position per symbol, and one learning update per position. A script
   lock plus a database lease stop overlapping runs.

### Security

- The four runtime secrets live only in Script Properties. They are never sent
  to the browser, never logged (`Util.redact`), and never stored in Neon.
- Placeholder values (`REPLACE_…`) are treated as missing.
- `google.script.run` can call any public function. Every operator function
  therefore starts with `requireOperator_()`: it runs only for the script owner
  in the editor. `runCycle` is rate-limited to one call per 90 seconds.
- Every `api_*` call resolves the caller on the server: a Google session or a
  signed link, checked against active `dashboard_users`. A family user only
  ever receives their own family's pro-rata figures.
- Email instructions cannot change the broker host, the pilot window or the
  10% cap ceiling. A request for real-money trading is rejected and audited.

## 4. Deploy to Apps Script

Do this **signed in as the dedicated pilot Gmail account**. The script reads and
sends mail as the account that owns it.

1. Enable the Apps Script API at https://script.google.com/home/usersettings.
2. From this folder:

```powershell
npx @google/clasp@2.4.2 login
```

```powershell
npx @google/clasp@2.4.2 create --type standalone --title "Anchorline Capital" --rootDir dist/gas
```

```powershell
npm run build:gas
```

```powershell
npx @google/clasp@2.4.2 push --force
```

```powershell
npx @google/clasp@2.4.2 open
```

`create` saves `.clasp.json` inside `dist/gas`, and `build:gas` wipes that
folder. After `create`, move it to the project root before building:
`{"scriptId":"<id from the create output>","rootDir":"dist/gas"}`. The file is
git-ignored. Building after `create` also replaces the default manifest with
ours. Then `npx @google/clasp@2.4.2 deploy` creates the web-app deployment.

3. In the editor: **Deploy ▸ New deployment ▸ Web app**, *Execute as:* **Me**,
   *Who has access:* **Anyone**. Copy the `/exec` URL. Access is enforced by the
   server, not by Google's setting: without a valid identity the page shows
   *Not signed in* and receives no data.
4. Continue with [docs/ACTIVATION.md](docs/ACTIVATION.md).

## 4b. Public dashboard on Vercel

**Pages.** A left sidebar links to Overview, Markets (S&P 500, Dow, Nasdaq Composite through SPY, DIA and ONEQ; Alpaca IEX data), Holdings, Trades, Decisions, News sources, and Rules and health. Each has its own link, e.g. `/#/markets`.

**SEC/BLS relay (`/api/relay`).** SEC EDGAR and BLS answer Google's servers with HTTP 403, so in paper mode Apps Script fetches them through this Vercel function. It only fetches https URLs on `www.sec.gov`, `data.sec.gov` and `www.bls.gov` (always), and on the Business Wire, PR Newswire, EIA, BEA and Census feed hosts (only if those refuse a direct request), forwards the `SEC_USER_AGENT` contact, and only accepts requests signed with HMAC-SHA256 over `url|timestamp` (5-minute window). The key is `sha256("anchorline-relay-v1|" + DATABASE_URL)`, which both servers already hold, so there is no extra secret. To fetch directly again, set Script Property `RELAY_URL` to `off`; to use another deployment, set it to that `/api/relay` URL.


The public site (`public/`, `api/`, `web/`) is a read-only dashboard. Apps Script
still runs the 5-minute trading loop, because Vercel's free plan cannot schedule
jobs that often.

- `api/dashboard` and `api/trade` read Neon through `@neondatabase/serverless`
  (`web/core.js`). The database tables are written by the Apps Script scheduler
  from confirmed Alpaca fills.
- `api/live` reads Alpaca Paper directly (account, positions, intraday equity,
  fills) every 15 s. It only makes GET requests; it never places orders.
- With no `DATABASE_URL`, the site serves the fixture journey from
  `web/demo-data.json`, labelled **Demo data**.

Vercel ▸ Project ▸ Settings ▸ Environment Variables (Production):
`DATABASE_URL`, and optionally `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY`.
Redeploy after changing them.

```powershell
npm run preview:web
```

```powershell
npx vercel@latest deploy --prod --yes
```

## 5. Where to enter secrets

Enter them in the Apps Script editor: **⚙ Project Settings ▸ Script
Properties ▸ Add script property**. Never paste them in chat, Git, issues or
email.

| Property | Where to get it |
|---|---|
| `DATABASE_URL` | Neon Console ▸ your project ▸ **Connect** ▸ connection string (with password) |
| `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY` | Alpaca dashboard, switched to **Paper Trading** ▸ API Keys ▸ Generate |
| `GEMINI_API_KEY` | Google AI Studio ▸ Get API key |

Non-secret settings go in the same place: `APP_ENV`, `MAIL_MODE`,
`TEST_MAIL_TO`, `SEC_USER_AGENT`, `DASHBOARD_LINK_SECRET`, `DASHBOARD_USERS`,
`FAMILY_ALLOCATIONS`, `REPRESENTATIVE_FAMILY_ID`, `GEMINI_MODELS` (comma-separated fallback chain, best first), `GEMINI_MODEL` (tried first), `LINK_DAYS`.
See [config/script-properties.example.json](config/script-properties.example.json).

## 6. What the pilot can and cannot show

- The dashboard always shows completed trades out of 20, the observation window
  and the sample size next to any return or score. A short profitable run is an
  observed outcome, not evidence of a durable edge.
- Activation time is recorded when you run `activatePaperTrading()` and is
  never backdated. The 14–18 Dec window has already started, so fewer sessions
  remain. Reaching 20 trades is not guaranteed, and no rule is loosened to
  chase it.
- Known limitations:
  - Exits are checked every 5 minutes with market orders. There are no
    broker-side stop orders, so a fast move can fill beyond the stop. Sizing
    assumes a 1.5× gap factor.
  - EDGAR `acceptanceDateTime` is treated as Eastern time.
  - BLS may block automated clients. It then shows as *feed unavailable*.
  - `Session.getActiveUser()` returns an email only within the script owner's
    Workspace domain. Everyone else uses signed links.
  - Gemini runs a fallback chain (`GEMINI_MODELS`, best first). A model that is
    overloaded or rate-limited (429/5xx) passes the event to the next one; a
    retired model (404) is skipped for 24 h; one slower than 40 s for 1 h. If every
    model fails, new AI-driven entries stop while exits continue. Gemini work has
    a 150 s budget per cycle. Run `showGeminiModels` to list the models your key
    can use and test each link of the chain.
  - Neon cost is shown as *unknown* unless you confirm your plan. Gemini cost
    is an estimate from token counts.
