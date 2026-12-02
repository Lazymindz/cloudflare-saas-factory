CREATE TABLE billing_customers (
    user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
    stripe_customer_id TEXT NOT NULL UNIQUE,
    checkout_generation INTEGER NOT NULL DEFAULT 0,
    checkout_session_id TEXT,
    stripe_subscription_id TEXT,
    subscription_status TEXT,
    sync_revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE stripe_events (
    id TEXT PRIMARY KEY,
    processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
