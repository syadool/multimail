-- Milestone 5: Stripe billing.
-- A subscriptions row is created with the user's Stripe customer (status 'none') and is then
-- written only from webhooks, using the subscription as Stripe reports it.
ALTER TABLE subscriptions ADD COLUMN interval TEXT;                -- month | year
ALTER TABLE subscriptions ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN trial_end INTEGER;            -- ms
-- 1 once the user has had any subscription: the free trial is offered only once.
ALTER TABLE subscriptions ADD COLUMN trial_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

-- Webhook events already handled, so Stripe's retries are ignored.
CREATE TABLE stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
