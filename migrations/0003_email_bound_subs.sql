-- Bind subscriptions & payments explicitly to account email and track verification status
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN customer_email TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_payments_email ON payments(customer_email, created_at DESC);
