# Risk policy: proposed defaults

All values live in `DEFAULT_POLICY` (`src/01_Config.js`). They can be changed
with a versioned policy update: an authenticated email from the authorized
sender, within hard bounds. The dashboard shows the active version under
**Active rules**. No rule loosens automatically, and none is loosened to reach
20 trades.

## Sizing: around what could go wrong

For each proposed entry the code computes every limit below and buys the
**smallest**. The binding limit and all components are stored with the
decision and shown in the evidence panel. *E* is current equity from the latest
Alpaca reconciliation.

| Component | Default | Calculation |
|---|---|---|
| Starting allocation ceiling | 5% | `0.05 × E`. A ceiling, not an order size |
| Per-trade risk | 0.5% of equity | `0.005 × E ÷ (stop% × 1.5)`. The 1.5 gap factor assumes an exit can fill 50% beyond the stop; an exit order cannot guarantee its price |
| Single-name cap | 10% (sized to 9%) | `0.09 × E − market value held − outstanding buy orders in that name`. The 1% headroom absorbs price drift |
| Cash | 10% reserve | `min(cash, non-marginable buying power) − 0.10 × E − cash reserved for all pending buys`. No margin and no shorting (also enforced on the Alpaca account by `applySafeAccountSettings`) |
| One economic event | 10% combined | `0.10 × E − exposure already held or pending on the same event theme`. For example, one Fed statement supporting NEE and DUK shares this budget; the combined figure is shown before sizing |
| Liquidity | 1% of ADV | `0.01 × 20-day average dollar volume`. If the data is missing, the cap is marked *missing*, not invented |

Shares are rounded down. If the result is below $500, the idea waits with a reason.
Because every component scales with current equity, **a loss can only shrink
later sizes**.

## Entry conditions ("why now?")

An entry needs all of the following. Each check is recorded in plain English.

- The model cites a **new-information quote** and a **baseline quote** found
  verbatim in the evidence, and its cited event ids exist.
- The evidence is fresh: at most 20 hours old, so overnight news can still be
  acted on at the open.
- A code-checked company link: the company is named in the event; or a macro
  event maps to the company's sector in `MACRO_EXPOSURE` with a stated cost,
  demand or revenue channel; or there is independent evidence for a
  company-to-sector read-across (syndicated copies don't count).
- Learned signal score: once a signal has at least 3 scored predictions and
  scores below 40%, it needs independent confirmation.
- The quote is no more than 120 s old and the spread is no wider than 25 bps.
  The free data plan quotes only the IEX exchange, which for large stocks is often far wider than the
  market-wide spread. When the IEX spread is over the limit, the system checks the last 10 minutes of
  trades instead: at least 3 one-minute bars, the latest under 3 minutes old, a 10-minute high-low range
  within 50 bps, and the last trade inside the IEX quote. If all hold, the entry is priced at the last
  trade plus half the allowed spread (12.5 bps), never above the IEX ask, so a limit order cannot overpay;
  if the real market is higher it does not fill. Otherwise the idea waits.
- Price consistency: if 50% or more of the expected move has already happened
  since publication, the idea waits or expires. If the price has already fallen
  by more than the planned stop distance since publication, the thesis is
  contradicted and the idea is skipped.
- Timing: entries only between 09:40 ET and the earlier of 15:15 ET or 45 min
  before an early close; at most 10 open positions.
- Model confidence of at least 0.55. This only filters; a confident answer alone
  never authorizes an order.

**First-time announcements without a stated prior state.** A regulatory approval, court ruling, acquisition,
material agreement, earnings release or guidance often has no earlier state for the article to quote. For
those event types only, when the evidence states no baseline, the baseline is the share price at the last
one-minute bar before publication. The normal "how much of the move already happened" check then applies,
and the position is sized at `price_baseline_size_factor` (default 0.5) of the normal size. If the pre-news
price is unavailable, the idea waits. Setting the factor to 0 turns this off. Any other event type without a
quoted baseline is still skipped.

The relaxation applies only when the event includes an **official source**: an SEC filing or a release
from the company or agency itself. A news article about the announcement does not qualify, because its
event label is the model's reading of the article, not a fact; such an idea is skipped. (Added 16 Dec
2026 after a feature article tagged as "earnings" was bought on 15 Dec and stopped out.)

**Benchmark returns for learning.** The benchmark price at entry and exit is the last one-minute bar
within 30 minutes of each fill. If either is missing, or both ends would use the same bar, the
prediction is left unscored and the P&L is kept. `rescoreClosedPositions` re-measures earlier closed
positions and moves any changed verdict in the scores, once, with an audit record.
(Run on 16 Dec 2026: both closed positions kept their verdicts. CRM's benchmark XLK really did close at
$153.23 at both fills, so its 0.00% was measured, not missing.)

## Weak-news rules (added 16 Dec)

On 16 Dec most buys rested on analyst notes and minor articles, so three stricter checks were added.
Each can only stop or delay a buy.

- **Analyst opinion is not news.** If the new information is an analyst rating, upgrade, downgrade or
  price-target change, the idea is skipped unless the same event includes an official source (an SEC
  filing, or the company's or an agency's own release). Setting: `analyst_notes_need_official` (on).
- **Wait when the market disagrees.** If the price has moved against the idea since publication by
  half the expected move or more, the idea waits and is re-checked every run (until the evidence
  goes stale). Setting: `max_against_fraction` = 0.5 (email-adjustable between 0.1 and 0.5; it can
  only be made stricter).
- **Economic releases need a figure tied to the company.** An economy-to-company idea (Fed, BLS, BEA,
  Census, EIA) is skipped unless its company link quotes a figure from the release that bears on
  that company's business, not just a statement that its sector benefits.

Gemini's instructions say the same, so most such ideas should not be proposed at all; the code checks
hold even when the model proposes one anyway.

## Market direction (S&P 500)

Company news rarely beats a falling market, so new buys also look at the broad market. Once per
scheduler run while the market is open, the system reads the S&P 500's move today through the fund
that tracks it (`market_proxy`, default SPY): the latest one-minute price (no older than 30 minutes)
against the previous session's daily close.

| S&P 500 today | New buys |
|---|---|
| Above −1% (`market_halfsize_drop_pct` = 0.01) | Normal size |
| −1% to −2% | Half size; the decision's checks record the move and the halving |
| At or below −2% (`market_pause_drop_pct` = 0.02) | Paused. Each idea is saved with the reason and re-checked every run; buying resumes on its own when the index recovers above −2% |

- **Only new buys.** Holdings, stops, exits and reconciliation are not affected at any level.
- **Never loosens anything.** The check can only shrink or stop a buy; it never enlarges one.
- **Missing data never blocks.** If the SPY price or prior close is unavailable, the check is recorded as
  "unavailable" and the buy proceeds under every other rule.
- **Visible.** A half-size or paused state appears under "Needs your attention" on the dashboard and in
  the morning email, and in the dashboard's status line.
- **Adjustable by Karthik's email**, within bounds: half-size level 0.3%–5%, pause level 0.5%–8%.

## Exits (recorded before entry)

| Trigger | Default |
|---|---|
| Stop | 3% below the average entry fill (model may propose 1.5–6%) |
| Target | +4% (model may propose 1–20%) |
| Time | 15:30 ET on the 3rd session, counting the entry session as day 1. Uses the exchange calendar (holidays, early closes → 30 min before the close) |
| Final day | From 14:30 ET on 18 Dec 2026, all positions are closed. No new entries after 13:00 ET |
| Name cap breach | If price drift pushes a name above 10% of equity, trim back to 9% |

Exits are market orders and fills can be worse than the trigger level. Exits
keep running when Gemini is down, when new entries are paused, and after a
daily-loss breach. They wait only when broker state for that position is
unknown.

## Daily loss limit

- **Default:** 2% of the prior close.
- **Calculation:** `equity − last_equity`, where `last_equity` is Alpaca's
  prior-session close.
- **When reached:** new entries pause for the rest of the session. The reason,
  amount and time are saved and shown first on the dashboard and in the
  morning email. Reconciliation, stops, targets, time exits and reports
  continue.
- **Resuming:** automatically at the next session's entry window, after a fresh
  Alpaca reconciliation. The limit itself is not loosened.

## Operator pause

**Pause new entries** on the Investment Head screen, or a `PAUSE ENTRIES` email,
stops new entries until **Resume**. Reconciliation, exit management and
reports keep running. The setting persists in Neon.

## Uncertain broker state

If an order's outcome is unknown, or reconciliation fails or is more than 10
minutes old, new entries pause. Exits continue for positions whose state is
known.

## Learning

`score = (successful scored predictions + 2) / (completed scored predictions + 4)`

The score starts at 50% and updates once per completed position, using actual
fills. Success means the stock beat its sector ETF over the same holding period
(first entry fill to last exit fill). If benchmark prices are missing, the P&L
is kept and the prediction is marked unscored.
