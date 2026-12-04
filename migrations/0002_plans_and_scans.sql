-- Add scan quota tracking and plan expiry to users, plus idempotent payments table
ALTER TABLE users ADD COLUMN scans_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN scans_limit INTEGER NOT NULL DEFAULT 3;
ALTER TABLE users ADD COLUMN plan_expires_at TEXT DEFAULT NULL;

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_payment_id TEXT UNIQUE,
  plan_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  status TEXT NOT NULL DEFAULT 'paid',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id, created_at DESC);
