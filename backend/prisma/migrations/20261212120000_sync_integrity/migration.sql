-- Sync/financial integrity: line snapshots, per-tenant user emails, audit log.

ALTER TABLE "restaurants" ADD COLUMN "currency" TEXT NOT NULL DEFAULT '₹';

ALTER TABLE "order_items" ADD COLUMN "product_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "order_items" ADD COLUMN "tax_rate_pct" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Backfill snapshots for existing lines from the current product row.
UPDATE "order_items" oi
SET "product_name" = p."name", "tax_rate_pct" = p."tax_rate_pct"
FROM "products" p
WHERE p."id" = oi."product_id" AND oi."product_name" = '';

-- Email is unique inside a restaurant, not globally.
DROP INDEX IF EXISTS "users_email_key";
CREATE UNIQUE INDEX "users_restaurant_id_email_key" ON "users"("restaurant_id", "email");

CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "restaurant_id" TEXT NOT NULL,
    "user_id" TEXT,
    "action" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_logs_restaurant_id_created_at_idx" ON "audit_logs"("restaurant_id", "created_at");
CREATE INDEX "audit_logs_entity_type_entity_id_idx" ON "audit_logs"("entity_type", "entity_id");

ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_restaurant_id_fkey"
    FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
