-- 005: push bookkeeping for menu rows.
--
-- products is the only reference table the terminal can push, but unlike
-- orders/order_items it never had a `synced_at` column. mark_synced() writes it
-- after a successful push, so without this the whole push transaction failed
-- with "no such column: synced_at" and dirty products never drained.

ALTER TABLE products ADD COLUMN synced_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_products_unsynced
    ON products(restaurant_id) WHERE _synced = 0;
