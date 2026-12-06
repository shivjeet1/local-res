-- Payments, discounts, refunds, invoice numbering, and cash-drawer shifts.

ALTER TABLE "restaurants" ADD COLUMN "invoice_seq" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "orders" ADD COLUMN "discount_cents"  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN "discount_reason" TEXT;
ALTER TABLE "orders" ADD COLUMN "payment_method"  TEXT;
ALTER TABLE "orders" ADD COLUMN "tendered_cents"  INTEGER;
ALTER TABLE "orders" ADD COLUMN "change_cents"    INTEGER;
ALTER TABLE "orders" ADD COLUMN "invoice_number"  TEXT;
ALTER TABLE "orders" ADD COLUMN "refunded_cents"  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "orders" ADD COLUMN "refunded_at"     TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN "refund_reason"   TEXT;
ALTER TABLE "orders" ADD COLUMN "parent_order_id" TEXT;

-- A NULL invoice number is allowed for unpaid orders; Postgres permits many
-- NULLs in a unique index, so only issued invoices must be unique.
CREATE UNIQUE INDEX "orders_restaurant_id_invoice_number_key"
    ON "orders"("restaurant_id", "invoice_number");
CREATE INDEX "orders_paid_at_idx" ON "orders"("paid_at");

CREATE TABLE "shifts" (
    "id"                  TEXT NOT NULL,
    "restaurant_id"       TEXT NOT NULL,
    "opened_by_user_id"   TEXT NOT NULL,
    "opened_at"           TIMESTAMP(3) NOT NULL,
    "opening_float_cents" INTEGER NOT NULL DEFAULT 0,
    "closed_by_user_id"   TEXT,
    "closed_at"           TIMESTAMP(3),
    "counted_cents"       INTEGER,
    "notes"               TEXT,
    "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"          TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shifts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "shifts_restaurant_id_closed_at_idx"
    ON "shifts"("restaurant_id", "closed_at");

ALTER TABLE "shifts" ADD CONSTRAINT "shifts_restaurant_id_fkey"
    FOREIGN KEY ("restaurant_id") REFERENCES "restaurants"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
