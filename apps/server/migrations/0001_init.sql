-- Users of the multimail service (not mail accounts). Sign-in is passkey only.
CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  locale        TEXT NOT NULL DEFAULT 'ja',
  -- Per-user data key for sync payloads, wrapped (AES-KW) with the SYNC_KEK secret.
  wrapped_dek   BLOB NOT NULL,
  -- Last seq handed out to this user's sync items.
  sync_seq      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

-- WebAuthn credentials (discoverable).
CREATE TABLE passkeys (
  id            TEXT PRIMARY KEY,                  -- credential id, base64url
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key    BLOB NOT NULL,
  counter       INTEGER NOT NULL,
  transports    TEXT,                              -- JSON array
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX passkeys_user ON passkeys(user_id);

-- A signed-in desktop install. The device is the session: its refresh token
-- (stored hashed) rotates on every use, and revoking the device ends it.
CREATE TABLE devices (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  refresh_hash        TEXT NOT NULL UNIQUE,
  prev_refresh_hash   TEXT,                        -- for reuse detection
  created_at          INTEGER NOT NULL,
  last_seen_at        INTEGER NOT NULL,
  revoked_at          INTEGER
);
CREATE INDEX devices_user ON devices(user_id);
CREATE INDEX devices_prev ON devices(prev_refresh_hash);

-- WebAuthn challenges, one use, short-lived.
CREATE TABLE auth_challenges (
  id          TEXT PRIMARY KEY,
  challenge   TEXT NOT NULL,
  purpose     TEXT NOT NULL,                       -- register | login | add
  user_id     TEXT,                                -- set for register/add
  data        TEXT,                                -- JSON: display name, desktop redirect
  expires_at  INTEGER NOT NULL
);

-- One-time codes handed to the desktop app through the loopback redirect (PKCE).
CREATE TABLE auth_codes (
  code_hash       TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_challenge  TEXT NOT NULL,
  expires_at      INTEGER NOT NULL
);

-- Short-lived tokens that let a signed-in device add a passkey in the browser.
CREATE TABLE link_tokens (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
);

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

-- Synced items (settings, accounts without credentials, drafts).
-- `payload` is AES-GCM ciphertext under the user's data key; NULL for tombstones.
CREATE TABLE sync_items (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  payload     BLOB,
  deleted     INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,                       -- client timestamp, last writer wins
  seq         INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, item_id)
);
CREATE INDEX sync_items_seq ON sync_items(user_id, seq);
