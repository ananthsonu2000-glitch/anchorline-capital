-- Anchorline Capital — initial schema (Neon Postgres).
-- Each statement ends with ";" at the end of a line. There are no PL/pgSQL
-- bodies, so the Apps Script migration runner can split on ";\n" safely and
-- send one statement per Neon HTTP request.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- Environment guard: one database = one environment. The app refuses to run
-- if its configured APP_ENV differs from this row, so demo fixtures can never
-- be written into the paper-trading database.
CREATE TABLE IF NOT EXISTS deployment_meta (
  id           int PRIMARY KEY CHECK (id = 1),
  environment  text NOT NULL CHECK (environment IN ('demo', 'paper')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS system_state (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);

CREATE TABLE IF NOT EXISTS policy_versions (
  version       int PRIMARY KEY,
  settings      jsonb NOT NULL,
  changes       jsonb NOT NULL DEFAULT '[]'::jsonb,
  source        text NOT NULL CHECK (source IN ('default', 'email', 'operator')),
  source_ref    text,
  effective_at  timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS watchlist (
  symbol     text PRIMARY KEY,
  name       text NOT NULL,
  sector     text NOT NULL,
  cik        text,
  benchmark  text NOT NULL,
  active     boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS scheduler_lease (
  id          int PRIMARY KEY CHECK (id = 1),
  holder      text,
  expires_at  timestamptz
);

CREATE TABLE IF NOT EXISTS scheduler_runs (
  run_id       text PRIMARY KEY,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,
  status       text NOT NULL,
  steps        jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary      text
);

CREATE TABLE IF NOT EXISTS source_cursors (
  source      text PRIMARY KEY,
  cursor      jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS service_health (
  service          text PRIMARY KEY,
  status           text NOT NULL CHECK (status IN ('ok', 'degraded', 'unavailable', 'not_configured', 'unknown')),
  last_success_at  timestamptz,
  last_attempt_at  timestamptz,
  last_error       text,
  details          jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS service_usage (
  day            date NOT NULL,
  service        text NOT NULL,
  calls          int NOT NULL DEFAULT 0,
  errors         int NOT NULL DEFAULT 0,
  input_tokens   bigint NOT NULL DEFAULT 0,
  output_tokens  bigint NOT NULL DEFAULT 0,
  est_cost_usd   numeric(12, 6),
  cost_basis     text NOT NULL,
  PRIMARY KEY (day, service)
);

-- Every collected item. Syndicated copies share a cluster_key.
CREATE TABLE IF NOT EXISTS events (
  id              bigserial PRIMARY KEY,
  source          text NOT NULL,
  source_item_id  text NOT NULL,
  url             text NOT NULL,
  publisher       text NOT NULL,
  title           text NOT NULL,
  published_at    timestamptz NOT NULL,
  first_seen_at   timestamptz NOT NULL,
  excerpt         text NOT NULL,
  symbols         text[] NOT NULL DEFAULT '{}',
  event_type      text NOT NULL,
  cluster_key     text NOT NULL,
  is_official     boolean NOT NULL DEFAULT false,
  UNIQUE (source, source_item_id)
);
CREATE INDEX IF NOT EXISTS events_cluster_idx ON events (cluster_key);

CREATE TABLE IF NOT EXISTS event_clusters (
  cluster_key         text PRIMARY KEY,
  primary_event_id    bigint NOT NULL REFERENCES events(id),
  title               text NOT NULL,
  event_type          text NOT NULL,
  symbols             text[] NOT NULL DEFAULT '{}',
  first_published_at  timestamptz NOT NULL,
  first_seen_at       timestamptz NOT NULL,
  copies              int NOT NULL DEFAULT 1,
  publishers          text[] NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'interpreted', 'no_idea', 'interpret_failed', 'expired')),
  interpreted_at      timestamptz,
  attempts            int NOT NULL DEFAULT 0
);

-- Ideas: one immutable model hypothesis per (cluster, symbol). The payload is
-- never overwritten, so the original rationale is preserved.
CREATE TABLE IF NOT EXISTS ideas (
  id               bigserial PRIMARY KEY,
  cluster_key      text NOT NULL REFERENCES event_clusters(cluster_key),
  symbol           text NOT NULL,
  created_at       timestamptz NOT NULL,
  model            text NOT NULL,
  prompt_version   text NOT NULL,
  payload          jsonb NOT NULL,
  validation       jsonb NOT NULL,
  signal_key       text NOT NULL,
  source_key       text NOT NULL,
  theme_key        text NOT NULL,
  status           text NOT NULL CHECK (status IN ('waiting', 'entered', 'rejected', 'expired')),
  status_reason    text NOT NULL,
  expires_at       timestamptz NOT NULL,
  last_review_at   timestamptz,
  UNIQUE (cluster_key, symbol)
);

-- Evaluation log: every buy / skip / wait, with a plain-English reason.
CREATE TABLE IF NOT EXISTS decisions (
  id                   bigserial PRIMARY KEY,
  idea_id              bigint REFERENCES ideas(id),
  symbol               text NOT NULL,
  decided_at           timestamptz NOT NULL,
  outcome              text NOT NULL CHECK (outcome IN ('buy', 'skip', 'wait')),
  reason               text NOT NULL,
  checks               jsonb NOT NULL,
  sizing               jsonb,
  quote                jsonb,
  price_at_publication numeric(14, 4),
  price_at_decision    numeric(14, 4),
  fingerprint          text NOT NULL
);
CREATE INDEX IF NOT EXISTS decisions_idea_idx ON decisions (idea_id, decided_at DESC);

CREATE TABLE IF NOT EXISTS positions (
  id                bigserial PRIMARY KEY,
  idea_id           bigint NOT NULL UNIQUE REFERENCES ideas(id),
  decision_id       bigint NOT NULL REFERENCES decisions(id),
  symbol            text NOT NULL,
  status            text NOT NULL CHECK (status IN ('pending_entry', 'open', 'closing', 'closed', 'entry_failed')),
  created_at        timestamptz NOT NULL,
  entry_session     date NOT NULL,
  exit_deadline     timestamptz NOT NULL,
  exit_plan         jsonb NOT NULL,
  prediction        jsonb NOT NULL,
  theme_key         text NOT NULL,
  qty_filled        numeric(18, 6) NOT NULL DEFAULT 0,
  avg_entry_price   numeric(14, 4),
  qty_exited        numeric(18, 6) NOT NULL DEFAULT 0,
  avg_exit_price    numeric(14, 4),
  first_fill_at     timestamptz,
  last_exit_fill_at timestamptz,
  exit_reason       text,
  exit_detail       text,
  realized_pnl      numeric(14, 2),
  closed_at         timestamptz
);
-- At most one active position per symbol, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS positions_one_active_per_symbol
  ON positions (symbol) WHERE status IN ('pending_entry', 'open', 'closing');

-- Durable order intents. Written BEFORE Alpaca is contacted.
CREATE TABLE IF NOT EXISTS order_intents (
  id                bigserial PRIMARY KEY,
  client_order_id   text NOT NULL UNIQUE,
  position_id       bigint NOT NULL REFERENCES positions(id),
  purpose           text NOT NULL CHECK (purpose IN ('entry', 'exit', 'trim')),
  side              text NOT NULL CHECK (side IN ('buy', 'sell')),
  symbol            text NOT NULL,
  qty               numeric(18, 6) NOT NULL CHECK (qty > 0),
  order_type        text NOT NULL,
  limit_price       numeric(14, 4),
  time_in_force     text NOT NULL,
  decision_price    numeric(14, 4),
  reason            text NOT NULL,
  status            text NOT NULL CHECK (status IN ('intended', 'submitting', 'accepted', 'partially_filled', 'filled', 'canceled', 'rejected', 'expired', 'unknown', 'not_found')),
  broker_order_id   text UNIQUE,
  broker_status     text,
  filled_qty        numeric(18, 6) NOT NULL DEFAULT 0,
  filled_avg_price  numeric(14, 4),
  created_at        timestamptz NOT NULL,
  submitted_at      timestamptz,
  unknown_since     timestamptz,
  last_checked_at   timestamptz,
  cancel_requested_at timestamptz,
  last_error        text
);
-- At most one live order per (position, purpose): a retry can never create a twin.
CREATE UNIQUE INDEX IF NOT EXISTS order_intents_one_live
  ON order_intents (position_id, purpose)
  WHERE status IN ('intended', 'submitting', 'accepted', 'partially_filled', 'unknown');

CREATE TABLE IF NOT EXISTS fills (
  activity_id      text PRIMARY KEY,
  broker_order_id  text NOT NULL,
  client_order_id  text,
  position_id      bigint REFERENCES positions(id),
  symbol           text NOT NULL,
  side             text NOT NULL,
  qty              numeric(18, 6) NOT NULL,
  price            numeric(14, 4) NOT NULL,
  filled_at        timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS account_snapshots (
  taken_at              timestamptz PRIMARY KEY,
  equity                numeric(14, 2) NOT NULL,
  last_equity           numeric(14, 2),
  cash                  numeric(14, 2) NOT NULL,
  buying_power          numeric(14, 2),
  non_marginable_bp     numeric(14, 2),
  long_market_value     numeric(14, 2),
  account_status        text,
  account_number_suffix text
);

CREATE TABLE IF NOT EXISTS broker_positions (
  symbol                 text PRIMARY KEY,
  qty                    numeric(18, 6) NOT NULL,
  avg_entry_price        numeric(14, 4),
  market_value           numeric(14, 2),
  current_price          numeric(14, 4),
  unrealized_pl          numeric(14, 2),
  unrealized_intraday_pl numeric(14, 2),
  lastday_price          numeric(14, 4),
  as_of                  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS signal_scores (
  signal_key  text PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('signal', 'source')),
  successes   int NOT NULL DEFAULT 0,
  scored      int NOT NULL DEFAULT 0,
  unscored    int NOT NULL DEFAULT 0,
  score       numeric(6, 4) NOT NULL,
  updated_at  timestamptz NOT NULL
);

-- Exactly one learning update per completed position.
CREATE TABLE IF NOT EXISTS learning_updates (
  position_id        bigint PRIMARY KEY REFERENCES positions(id),
  created_at         timestamptz NOT NULL,
  signal_key         text NOT NULL,
  source_key         text NOT NULL,
  realized_pnl       numeric(14, 2) NOT NULL,
  stock_return       numeric(10, 6),
  benchmark          text,
  benchmark_return   numeric(10, 6),
  excess_return      numeric(10, 6),
  prediction_result  text NOT NULL CHECK (prediction_result IN ('success', 'fail', 'unscored')),
  unscored_reason    text,
  signal_old_score   numeric(6, 4),
  signal_new_score   numeric(6, 4),
  signal_old_n       int,
  signal_new_n       int,
  source_old_score   numeric(6, 4),
  source_new_score   numeric(6, 4),
  eligibility_effect text NOT NULL
);

CREATE TABLE IF NOT EXISTS reports (
  report_date  date NOT NULL,
  kind         text NOT NULL,
  status       text NOT NULL CHECK (status IN ('sending', 'sent', 'stored_test_mode', 'send_uncertain', 'send_failed')),
  recipient    text,
  subject      text NOT NULL,
  body_text    text NOT NULL,
  body_html    text NOT NULL,
  created_at   timestamptz NOT NULL,
  sent_at      timestamptz,
  PRIMARY KEY (report_date, kind)
);

CREATE TABLE IF NOT EXISTS inbox_messages (
  message_id      text PRIMARY KEY,
  gmail_id        text,
  from_address    text,
  received_at     timestamptz,
  auth_evidence   jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL CHECK (status IN ('applied', 'ignored_sender', 'rejected', 'needs_review', 'no_instructions')),
  instructions    jsonb NOT NULL DEFAULT '[]'::jsonb,
  result          text NOT NULL,
  policy_version  int,
  processed_at    timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_users (
  email      text PRIMARY KEY,
  role       text NOT NULL CHECK (role IN ('investment_head', 'owner', 'family')),
  family_id  text,
  active     boolean NOT NULL DEFAULT true,
  CHECK (role <> 'family' OR family_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS family_allocations (
  id            bigserial PRIMARY KEY,
  family_id     text NOT NULL,
  label         text NOT NULL,
  share_pct     numeric(7, 4) NOT NULL CHECK (share_pct > 0 AND share_pct <= 100),
  effective_at  timestamptz NOT NULL,
  source        text NOT NULL,
  source_ref    text
);

CREATE TABLE IF NOT EXISTS audit_log (
  id      bigserial PRIMARY KEY,
  at      timestamptz NOT NULL,
  actor   text NOT NULL,
  action  text NOT NULL,
  detail  jsonb NOT NULL DEFAULT '{}'::jsonb
);
