-- 004: DELIVERED status, immutable line snapshots, and keyset sync cursors.
--
-- SQLite cannot alter a CHECK constraint in place, so orders is rebuilt. All
-- data is copied, and the new table also guarantees apply_gst survives the
-- rebuild (it was added in 003).
--
-- This migration is intentionally additive for order_items and sync state so
-- it works on both fresh installs and existing terminals.

ALTER TABLE order_items ADD COLUMN product_name TEXT NOT NULL DEFAULT '';
ALTER TABLE order_items ADD COLUMN tax_rate_pct REAL NOT NULL DEFAULT 0.0;

-- Backfill snapshots for pre-existing lines from the current menu.
UPDATE order_items
SET product_name = COALESCE(
        (SELECT p.name FROM products p WHERE p.id = order_items.product_id), ''
    ),
    tax_rate_pct = COALESCE(
        (SELECT p.tax_rate_pct FROM products p WHERE p.id = order_items.product_id), 0.0
    )
WHERE product_name = '';

-- Per-entity keyset cursors: (updated_at, id) instead of a single timestamp.
ALTER TABLE sync_checkpoints ADD COLUMN last_id TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO sync_checkpoints(entity, last_pulled_at, last_id) VALUES
    ('users',       0, ''),
    ('categories',  0, ''),
    ('products',    0, ''),
    ('tables',      0, ''),
    ('orders',      0, ''),
    ('orderItems',  0, '');

PRAGMA foreign_keys = OFF;

CREATE TABLE orders_new (
    id             TEXT    NOT NULL PRIMARY KEY,
    restaurant_id  TEXT    NOT NULL,
    table_id       TEXT    REFERENCES restaurant_tables(id),
    user_id        TEXT    NOT NULL REFERENCES users(id),
    device_id      TEXT    NOT NULL,
    status         TEXT    NOT NULL DEFAULT 'OPEN'
                           CHECK(status IN ('OPEN','SENT_TO_KITCHEN','READY','DELIVERED','COMPLETED','VOIDED')),
    notes          TEXT,
    apply_gst      INTEGER NOT NULL DEFAULT 1,
    subtotal_cents INTEGER NOT NULL DEFAULT 0,
    tax_cents      INTEGER NOT NULL DEFAULT 0,
    total_cents    INTEGER NOT NULL DEFAULT 0,
    paid_at        INTEGER,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    deleted_at     INTEGER,
    synced_at      INTEGER,
    _synced        INTEGER NOT NULL DEFAULT 0
);

INSERT INTO orders_new (
    id, restaurant_id, table_id, user_id, device_id, status, notes, apply_gst,
    subtotal_cents, tax_cents, total_cents, paid_at, created_at, updated_at,
    deleted_at, synced_at, _synced
)
SELECT
    id, restaurant_id, table_id, user_id, device_id, status, notes,
    COALESCE(apply_gst, 1),
    subtotal_cents, tax_cents, total_cents, paid_at, created_at, updated_at,
    deleted_at, synced_at, _synced
FROM orders;

DROP TABLE orders;
ALTER TABLE orders_new RENAME TO orders;

CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_status     ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_synced     ON orders(_synced) WHERE _synced = 0;
CREATE INDEX IF NOT EXISTS idx_orders_updated    ON orders(updated_at);

PRAGMA foreign_keys = ON;
