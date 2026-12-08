// src/e2e/two-device.test.ts
//
// Postgres-backed two-terminal sync E2E. Runs only when E2E_DATABASE_URL is set
// (CI provides a service container); skipped for the default unit-test run.
//
// Covers the failure modes that single-process tests cannot: a second device
// pulling canonical state, last-writer-wins under skewed clocks, server-issued
// invoices reaching every terminal, split reconciliation, and idempotent
// convergence of two independently-created orders.

import test from "node:test";
import assert from "node:assert/strict";
import { createId } from "@paralleldrive/cuid2";

const RUN = Boolean(process.env.E2E_DATABASE_URL);
if (RUN) {
  process.env.DATABASE_URL = process.env.E2E_DATABASE_URL;
}
process.env.NODE_ENV = "test";
process.env.JWT_SECRET ??= "e2e-two-device-secret-key-at-least-32-chars";

interface WireOrder {
  id: string; restaurantId: string; tableId: string | null; userId: string;
  deviceId: string; status: string; notes: string | null; applyGst: boolean;
  subtotalCents: number; taxCents: number; totalCents: number;
  discountCents: number; paymentMethod: string | null;
  tenderedCents: number | null; changeCents: number | null;
  invoiceNumber: string | null; refundedCents: number;
  refundedAt: number | null; refundReason: string | null;
  parentOrderId: string | null; paidAt: number | null;
  createdAt: number; updatedAt: number; deletedAt: number | null;
}
interface WireItem {
  id: string; restaurantId: string; orderId: string; productId: string;
  deviceId: string; quantity: number; unitPriceCents: number;
  productName: string; taxRatePct: number; notes: string | null;
  createdAt: number; updatedAt: number; deletedAt: number | null;
}

test("two devices converge with clock skew, invoices, and splits", { skip: !RUN }, async () => {
  const { buildApp } = await import("../app.js");
  const { prisma } = await import("../prisma/client.js");
  const { signToken } = await import("../auth/auth.service.js");

  const { app } = await buildApp();

  const rid   = createId();
  const userId = createId();
  const catId = createId();
  const prodA = createId();
  const prodB = createId();
  const tableId = createId();
  const token = signToken({ sub: userId, restaurantId: rid, role: "ADMIN" });
  const deviceA = "e2e-device-a";
  const deviceB = "e2e-device-b";

  const auth = { authorization: `Bearer ${token}` };

  async function push(deviceId: string, body: Record<string, unknown>) {
    const res = await app.inject({
      method: "POST", url: "/sync/push", headers: auth,
      payload: {
        deviceId, restaurantId: rid,
        orders: [], orderItems: [], products: [], ...body,
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().data as {
      synced: { orders: string[]; orderItems: string[]; products: string[] };
      updates: { orders: WireOrder[]; orderItems: WireItem[]; products: any[] };
      rejected: { entity: string; id: string; reason: string }[];
      serverTs: number;
    };
  }

  async function pull(entities = "orders,orderItems,products") {
    const res = await app.inject({
      method: "GET", url: `/sync/pull?entities=${entities}`,
      headers: auth,
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().data as {
      changes: {
        orders?: WireOrder[]; orderItems?: WireItem[]; products?: any[];
      };
      serverTs: number;
    };
  }

  function orderRow(over: Partial<WireOrder> & { id: string }) {
    return {
      restaurantId: rid, tableId: null, userId, deviceId: deviceA,
      status: "OPEN", notes: null, applyGst: true,
      subtotalCents: 0, taxCents: 0, totalCents: 0,
      discountCents: 0, discountReason: null, paymentMethod: null,
      tenderedCents: null, changeCents: null, invoiceNumber: null,
      refundedCents: 0, refundedAt: null, refundReason: null,
      parentOrderId: null, paidAt: null,
      createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null,
      ...over,
    };
  }

  function itemRow(over: Partial<WireItem> & { id: string; orderId: string; productId: string }) {
    return {
      restaurantId: rid, deviceId: deviceA, quantity: 1,
      unitPriceCents: 0, productName: "", taxRatePct: 0,
      notes: null, createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null,
      ...over,
    };
  }

  try {
    await prisma.restaurant.create({
      data: { id: rid, name: "E2E Kitchen", slug: `e2e-${rid}` },
    });
    await prisma.user.create({
      data: {
        id: userId, restaurantId: rid, name: "E2E Admin",
        email: `e2e-${rid}@example.test`, passwordHash: "x", role: "ADMIN",
      },
    });
    await prisma.category.create({
      data: { id: catId, restaurantId: rid, name: "Mains", sortOrder: 1 },
    });
    await prisma.product.createMany({
      data: [
        { id: prodA, restaurantId: rid, categoryId: catId, name: "Burger", priceCents: 10000, taxRatePct: 5 },
        { id: prodB, restaurantId: rid, categoryId: catId, name: "Fries",  priceCents: 5000,  taxRatePct: 5 },
      ],
    });
    await prisma.restaurantTable.create({
      data: { id: tableId, restaurantId: rid, label: "T1", capacity: 4 },
    });

    // ── 1. Device A creates an order; device B pulls it canonically ─────────
    const order1 = createId();
    const item1  = createId();
    const t0 = Date.now();
    let result = await push(deviceA, {
      orders: [orderRow({
        id: order1, tableId, status: "OPEN",
        createdAt: t0, updatedAt: t0,
      })],
      orderItems: [itemRow({
        id: item1, orderId: order1, productId: prodA, quantity: 1,
        createdAt: t0, updatedAt: t0,
      })],
    });
    assert.deepEqual(result.rejected, []);
    assert.ok(result.synced.orders.includes(order1));
    assert.ok(result.synced.orderItems.includes(item1));
    const canonical1 = result.updates.orders.find(o => o.id === order1)!;
    assert.equal(canonical1.subtotalCents, 10000);
    assert.equal(canonical1.taxCents, 500);
    assert.equal(canonical1.totalCents, 10500);

    const pullB = await pull();
    const seenByB = pullB.changes.orders!.find(o => o.id === order1)!;
    assert.equal(seenByB.totalCents, 10500);

    // ── 2. Skewed clocks: B is ahead, A is behind. Server clamps both. ─────
    const bTs = Date.now() + 5 * 60_000;        // B clock 5 min fast
    result = await push(deviceB, {
      orders: [orderRow({ id: order1, tableId, notes: "B note", updatedAt: bTs, createdAt: t0 })],
    });
    assert.equal(result.updates.orders.find(o => o.id === order1)?.notes, "B note");

    const aTs = Date.now() - 60_000;             // A clock 1 min slow
    result = await push(deviceA, {
      orders: [orderRow({ id: order1, tableId, notes: "A note", updatedAt: aTs, createdAt: t0 })],
    });
    // Stale write loses; the server returns the canonical row so A rewinds.
    assert.equal(result.updates.orders.find(o => o.id === order1)?.notes, "B note");
    assert.ok(!result.synced.orders.includes(order1));

    const afterSkew = await pull();
    assert.equal(afterSkew.changes.orders!.find(o => o.id === order1)!.notes, "B note");
    // Clamped future timestamp must not poison the global pull cursor.
    assert.ok(afterSkew.changes.orders!.every(o => o.updatedAt <= Date.now() + 1000));

    // ── 3. Completion assigns a canonical invoice visible to both devices ──
    let current = afterSkew.changes.orders!.find(o => o.id === order1)!;
    for (const status of ["SENT_TO_KITCHEN", "READY"] as const) {
      result = await push(deviceA, {
        orders: [orderRow({
          id: order1, tableId, status, notes: "B note",
          createdAt: t0, updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        })],
      });
      assert.deepEqual(result.rejected, []);
      current = result.updates.orders.find(o => o.id === order1)!;
      assert.equal(current.status, status);
    }

    // ── 3a. GST may still change after READY; the cloud keeps money authority.
    //         This is the offline path that used to freeze the flag at SEND. ──
    result = await push(deviceA, {
      orders: [orderRow({
        id: order1, tableId, status: "READY", notes: "B note", applyGst: false,
        createdAt: t0, updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      })],
    });
    assert.deepEqual(result.rejected, []);
    current = result.updates.orders.find(o => o.id === order1)!;
    assert.equal(current.applyGst, false);
    assert.equal(current.subtotalCents, 10000);
    assert.equal(current.taxCents, 0);
    assert.equal(current.totalCents, 10000);

    result = await push(deviceA, {
      orders: [orderRow({
        id: order1, tableId, status: "COMPLETED", notes: "B note", applyGst: false,
        paymentMethod: "CASH", tenderedCents: 20000,
        createdAt: t0, updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        paidAt: Date.now(),
      })],
    });
    assert.deepEqual(result.rejected, []);
    const paid = result.updates.orders.find(o => o.id === order1)!;
    assert.equal(paid.status, "COMPLETED");
    assert.equal(paid.applyGst, false);
    assert.equal(paid.totalCents, 10000);
    assert.equal(paid.changeCents, 10000);
    assert.match(paid.invoiceNumber ?? "", /^INV-\d{6}$/);
    assert.ok(paid.paidAt);

    const pullAfterPay = await pull();
    assert.equal(
      pullAfterPay.changes.orders!.find(o => o.id === order1)!.invoiceNumber,
      paid.invoiceNumber,
    );

    // ── 3b. Offline refund syncs as a cumulative, audited post-completion
    //         mutation without reopening the bill. ─────────────────────────
    result = await push(deviceA, {
      orders: [orderRow({
        id: order1, tableId, status: "COMPLETED", notes: "B note", applyGst: true,
        paymentMethod: "CASH", tenderedCents: 20000,
        refundedCents: 5000, refundedAt: Date.now(),
        refundReason: "cold food",
        createdAt: t0, updatedAt: paid.updatedAt + 1,
        paidAt: paid.paidAt,
      })],
    });
    assert.deepEqual(result.rejected, []);
    const refundedOrder = result.updates.orders.find(o => o.id === order1)!;
    assert.equal(refundedOrder.refundedCents, 5000);
    assert.equal(refundedOrder.refundReason, "cold food");
    assert.equal(refundedOrder.status, "COMPLETED");
    // Post-payment GST edits are ignored: the paid bill cannot be rewritten.
    assert.equal(refundedOrder.applyGst, false);

    // A stale row with no refund must not erase the refund on other devices.
    result = await push(deviceB, {
      orders: [orderRow({
        id: order1, tableId, status: "COMPLETED", notes: "B note",
        paymentMethod: "CASH", tenderedCents: 20000,
        createdAt: t0, updatedAt: refundedOrder.updatedAt + 1,
        paidAt: paid.paidAt,
      })],
    });
    assert.equal(result.updates.orders.find(o => o.id === order1)!.refundedCents, 5000);

    // ── 4. Two devices create independent orders; both survive exactly once ─
    const order2 = createId();
    const order3 = createId();
    const i2a = createId(), i2b = createId(), i3 = createId();
    const t1 = Date.now();
    const [r2, r3] = await Promise.all([
      push(deviceA, {
        orders: [orderRow({ id: order2, status: "OPEN", createdAt: t1, updatedAt: t1 })],
        orderItems: [
          itemRow({ id: i2a, orderId: order2, productId: prodA, quantity: 2, createdAt: t1, updatedAt: t1 }),
          itemRow({ id: i2b, orderId: order2, productId: prodB, quantity: 1, createdAt: t1, updatedAt: t1 }),
        ],
      }),
      push(deviceB, {
        orders: [orderRow({ id: order3, status: "OPEN", deviceId: deviceB, createdAt: t1, updatedAt: t1 })],
        orderItems: [itemRow({ id: i3, orderId: order3, productId: prodB, quantity: 1, deviceId: deviceB, createdAt: t1, updatedAt: t1 })],
      }),
    ]);
    assert.deepEqual(r2.rejected, []);
    assert.deepEqual(r3.rejected, []);

    const afterCreate = await pull();
    const o2 = afterCreate.changes.orders!.find(o => o.id === order2)!;
    const o3 = afterCreate.changes.orders!.find(o => o.id === order3)!;
    assert.equal(o2.subtotalCents, 25000); // 2×10000 + 5000
    assert.equal(o2.taxCents, 1250);
    assert.equal(o3.subtotalCents, 5000);
    assert.equal(afterCreate.changes.orders!.filter(o => o.id === order2).length, 1);

    // ── 5. Split: move one line to a brand-new child bill ───────────────────
    const child = createId();
    result = await push(deviceA, {
      orders: [orderRow({ id: child, status: "OPEN", parentOrderId: order2, createdAt: Date.now(), updatedAt: Date.now() })],
      orderItems: [itemRow({
        id: i2b, orderId: child, productId: prodB, quantity: 1,
        createdAt: t1, updatedAt: Math.max(Date.now(), o2.updatedAt + 1),
      })],
    });
    assert.deepEqual(result.rejected, []);
    const splitParent = result.updates.orders.find(o => o.id === order2)!;
    const splitChild  = result.updates.orders.find(o => o.id === child)!;
    assert.equal(splitParent.subtotalCents, 20000);
    assert.equal(splitParent.taxCents, 1000);
    assert.equal(splitChild.subtotalCents, 5000);
    assert.equal(splitChild.parentOrderId, order2);

    // ── 6. Second payment increments the invoice sequence monotonically ────
    let o3Now = (await pull()).changes.orders!.find(o => o.id === order3)!;
    for (const status of ["SENT_TO_KITCHEN", "READY"] as const) {
      result = await push(deviceB, {
        orders: [orderRow({
          id: order3, status, deviceId: deviceB,
          createdAt: t1, updatedAt: Math.max(Date.now(), o3Now.updatedAt + 1),
        })],
      });
      assert.deepEqual(result.rejected, []);
      o3Now = result.updates.orders.find(o => o.id === order3)!;
      assert.equal(o3Now.status, status);
    }
    result = await push(deviceB, {
      orders: [orderRow({
        id: order3, status: "COMPLETED", deviceId: deviceB,
        paymentMethod: "UPI", tenderedCents: null,
        createdAt: t1, updatedAt: Math.max(Date.now(), o3Now.updatedAt + 1),
        paidAt: Date.now(),
      })],
    });
    assert.deepEqual(result.rejected, []);
    const paid3 = result.updates.orders.find(o => o.id === order3)!;
    assert.equal(paid3.status, "COMPLETED");
    assert.equal(paid3.invoiceNumber, "INV-000002");
    assert.equal(paid3.changeCents, 0);

    // ── 7. A clock far in the future cannot advance the pull cursor past
    //        server writes; a subsequent server row is still pullable. ─────
    const prodRow = {
      id: prodA, restaurantId: rid, categoryId: catId, name: "Burger",
      description: null, priceCents: 11000, taxRatePct: 5,
      isAvailable: true, imageUrl: null,
      createdAt: t0, updatedAt: Date.now() + 3_600_000, deletedAt: null,
    };
    result = await push(deviceA, { products: [prodRow] });
    assert.deepEqual(result.rejected, []);
    const clamps = await prisma.product.findFirst({ where: { id: prodA } });
    assert.ok(clamps!.updatedAt.getTime() <= Date.now() + 1000);
    assert.equal(clamps!.priceCents, 11000);
  } finally {
    // Delete in FK-safe order; keep the test tenant isolated.
    await prisma.auditLog.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.shift.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.orderItem.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.order.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.product.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.category.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.restaurantTable.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.device.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.user.deleteMany({ where: { restaurantId: rid } }).catch(() => {});
    await prisma.restaurant.deleteMany({ where: { id: rid } }).catch(() => {});
    await app.close();
  }
});
