-- Users of the multimail service (not mail accounts).
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  locale        TEXT NOT NULL DEFAULT 'ja',
  created_at    INTEGER NOT NULL
);

-- Registered desktop installs, for sync and session revocation.
CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  last_seen_at  INTEGER NOT NULL
);
CREATE INDEX devices_user ON devices(user_id);

-- Stripe subscription state, mirrored from webhooks.
CREATE TABLE subscriptions (
  user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  stripe_customer_id  TEXT NOT NULL UNIQUE,
  stripe_sub_id       TEXT,
  plan                TEXT NOT NULL DEFAULT 'free',   -- free | pro
  status              TEXT NOT NULL DEFAULT 'active',
  current_period_end  INTEGER
);

-- One row per AI call, for quota enforcement and cost tracking.
CREATE TABLE ai_usage (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feature        TEXT NOT NULL,                       -- summarize | draft | classify
  model          TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL,
  output_tokens  INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX ai_usage_user_time ON ai_usage(user_id, created_at);

-- Synced items (settings, classifications, summaries, drafts).
-- `payload` is encrypted client-side or with a per-user key; never mail credentials.
CREATE TABLE sync_items (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  payload     BLOB NOT NULL,
  version     INTEGER NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, item_id)
);
CREATE INDEX sync_items_since ON sync_items(user_id, updated_at);
