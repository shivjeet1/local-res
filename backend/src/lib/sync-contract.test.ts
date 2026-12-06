// Contract tests for the device <-> cloud sync wire format.
//
// The Rust terminal serializes camelCase structs with epoch-ms timestamps and
// posts this exact shape. If these tests fail, existing desktop installs cannot
// push until they are upgraded in lockstep.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PushSchema, CursorsSchema } from "../sync/contract.js";

const now = Date.UTC(2026, 11, 12, 10, 30, 0);

const pushPayload = {
  deviceId: "dev_abc",
  restaurantId: "rest_1",
  orders: [{
    id: "ord_1", restaurantId: "rest_1",
    tableId: "tbl_1", userId: "usr_1", deviceId: "dev_abc",
    status: "DELIVERED", notes: "allergy: peanuts", applyGst: true,
    subtotalCents: 1000, taxCents: 50, totalCents: 1050,
    paidAt: null, createdAt: now, updatedAt: now + 1, deletedAt: null,
  }],
  orderItems: [{
    id: "item_1", restaurantId: "rest_1", orderId: "ord_1",
    productId: "prod_1", deviceId: "dev_abc", quantity: 2,
    unitPriceCents: 500, productName: "Paneer Tikka", taxRatePct: 5,
    notes: null, createdAt: now, updatedAt: now + 1, deletedAt: null,
  }],
  products: [{
    id: "prod_1", restaurantId: "rest_1", categoryId: null,
    name: "Paneer Tikka", description: null, priceCents: 500,
    taxRatePct: 5, isAvailable: true, imageUrl: null,
    createdAt: now, updatedAt: now + 1, deletedAt: null,
  }],
};

test("accepts the Rust terminal push payload", () => {
  const parsed = PushSchema.safeParse(pushPayload);
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.equal(parsed.data.orders[0]!.status, "DELIVERED");
  assert.equal(parsed.data.orderItems[0]!.productName, "Paneer Tikka");
  assert.equal(parsed.data.orderItems[0]!.taxRatePct, 5);
});

test("defaults empty collections and nullable fields", () => {
  const parsed = PushSchema.parse({
    deviceId: "dev_abc",
    orders: [],
  });
  assert.deepEqual(parsed.orderItems, []);
  assert.deepEqual(parsed.products, []);

  const withDefaults = PushSchema.parse({
    ...pushPayload,
    orders: [{
      id: "ord_2", userId: "u", deviceId: "d", status: "OPEN",
      subtotalCents: 0, taxCents: 0, totalCents: 0,
      createdAt: now, updatedAt: now,
    }],
  });
  assert.equal(withDefaults.orders[0]!.applyGst, true);
  assert.equal(withDefaults.orders[0]!.deletedAt, null);
  assert.equal(withDefaults.orders[0]!.tableId, null);
});

test("rejects unknown statuses, bad quantities, and bad tax rates", () => {
  assert.equal(PushSchema.safeParse({
    deviceId: "dev_abc",
    orders: [{ ...pushPayload.orders[0], status: "ARCHIVED" }],
  }).success, false);

  assert.equal(PushSchema.safeParse({
    deviceId: "dev_abc",
    orderItems: [{ ...pushPayload.orderItems[0], quantity: 0 }],
  }).success, false);

  assert.equal(PushSchema.safeParse({
    deviceId: "dev_abc",
    products: [{ ...pushPayload.products[0], taxRatePct: 101 }],
  }).success, false);
});

test("parses per-entity (updatedAt, id) cursors", () => {
  const parsed = CursorsSchema.parse({
    orders: { updatedAt: now, id: "ord_9" },
    orderItems: { updatedAt: 0, id: "" },
  });
  assert.equal(parsed.orders!.updatedAt, now);
  assert.equal(parsed.orders!.id, "ord_9");
  assert.equal(parsed.orderItems!.updatedAt, 0);
});
