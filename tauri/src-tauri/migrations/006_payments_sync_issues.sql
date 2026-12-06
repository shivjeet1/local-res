-- 006: payments, discounts, refunds, split bills, and dead-letter sync rows.

ALTER TABLE orders ADD COLUMN discount_cents   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN discount_reason  TEXT;
ALTER TABLE orders ADD COLUMN payment_method   TEXT;
ALTER TABLE orders ADD COLUMN tendered_cents   INTEGER;
ALTER TABLE orders ADD COLUMN change_cents     INTEGER;
ALTER TABLE orders ADD COLUMN invoice_number   TEXT;
ALTER TABLE orders ADD COLUMN refunded_cents   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN refunded_at      INTEGER;
ALTER TABLE orders ADD COLUMN refund_reason    TEXT;
ALTER TABLE orders ADD COLUMN parent_order_id  TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_invoice ON orders(restaurant_id, invoice_number);
CREATE INDEX IF NOT EXISTS idx_orders_paid_at ON orders(paid_at);

-- Per-terminal provisional invoice sequence. The cloud assigns the canonical
-- restaurant-wide number on sync and the pull overwrites this value.
CREATE TABLE IF NOT EXISTS invoice_counters (
    restaurant_id TEXT NOT NULL PRIMARY KEY,
    next_seq      INTEGER NOT NULL DEFAULT 1
);

-- Rows the cloud rejected. They stop retrying until the operator explicitly
-- retries or dismisses the failed write. One active row per entity/id.
CREATE TABLE IF NOT EXISTS sync_rejections (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    restaurant_id TEXT NOT NULL,
    entity        TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    reason        TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    dismissed_at  INTEGER,
    UNIQUE(restaurant_id, entity, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_sync_rejections_tenant
    ON sync_rejections(restaurant_id, dismissed_at);
