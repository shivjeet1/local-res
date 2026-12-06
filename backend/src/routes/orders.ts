// src/routes/orders.ts
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma/client.js";
import { requireAuth, requireRole } from "../auth/auth.service.js";
import { createId } from "@paralleldrive/cuid2";
import { broadcastToRestaurant } from "../realtime.js";
import {
  assertTransition, computeTotals, formatInvoiceNumber, assertTender,
  ORDER_STATUSES, PAYMENT_METHODS, type OrderStatus,
} from "../domain/orders.js";
import { audit } from "../audit.js";
import { HttpError } from "../lib/http-error.js";

const OrderStatusSchema = z.enum(ORDER_STATUSES);

const PaySchema = z.object({
  paymentMethod: z.enum(PAYMENT_METHODS),
  tenderedCents: z.number().int().nonnegative().nullable().optional(),
});

const DiscountSchema = z.object({
  discountCents: z.number().int().nonnegative(),
  reason:        z.string().max(500).nullable().optional(),
});

const RefundSchema = z.object({
  amountCents: z.number().int().positive().optional(),
  reason:      z.string().min(1).max(500),
});

const SplitSchema = z.object({
  itemIds:  z.array(z.string().min(1)).min(1),
  tableId:  z.string().min(1).nullable().optional(),
  deviceId: z.string().min(1).optional(),
});

/** Canonical totals for one order, from its immutable line snapshots. */
async function orderTotals(orderId: string, restaurantId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, restaurantId, deletedAt: null },
  });
  if (!order) throw new HttpError(404, "Order not found");
  const items = await prisma.orderItem.findMany({
    where: { orderId, restaurantId, deletedAt: null },
    select: { id: true, quantity: true, unitPriceCents: true, taxRatePct: true },
  });
  return { order, items, totals: computeTotals(items, {
    applyGst: order.applyGst, discountCents: order.discountCents,
  }) };
}

const CreateOrderSchema = z.object({
  id:       z.string().min(1),
  tableId:  z.string().min(1).optional(),
  deviceId: z.string().min(1),
  notes:    z.string().max(2000).optional(),
  items: z.array(z.object({
    id:             z.string().min(1),
    productId:      z.string().min(1),
    quantity:       z.number().int().positive(),
    unitPriceCents: z.number().int().nonnegative().optional(),
    notes:          z.string().max(500).optional(),
  })).min(1),
});

export async function orderRoutes(app: FastifyInstance) {
  // GET /orders — open orders for this restaurant
  app.get("/", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const orders = await prisma.order.findMany({
      where:   { restaurantId, deletedAt: null, status: { notIn: ["COMPLETED","VOIDED"] } },
      include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
      orderBy: { createdAt: "desc" },
    });
    return reply.send({ success: true, data: orders });
  });

  // GET /orders/recent — receipt history (paid/voided), newest first
  app.get("/recent", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const query = req.query as Record<string, string>;
    const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
    const orders = await prisma.order.findMany({
      where: {
        restaurantId,
        status: { in: ["COMPLETED", "VOIDED"] },
      },
      include: {
        items: { where: { deletedAt: null }, include: { product: true } },
        table: true,
      },
      orderBy: [{ paidAt: "desc" }, { updatedAt: "desc" }],
      take: limit,
    });
    return reply.send({ success: true, data: orders });
  });

  // GET /orders/:id
  app.get("/:id", { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId } = req.jwtPayload!;
    const order = await prisma.order.findFirst({
      where:   { id, restaurantId, deletedAt: null },
      include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
    });
    if (!order) return reply.code(404).send({ success: false, error: "Not found" });
    return reply.send({ success: true, data: order });
  });

  // POST /orders/:id/pay — take payment, assign invoice number, complete.
  app.post("/:id/pay", { preHandler: requireRole("ADMIN","STAFF") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, role, sub: userId } = req.jwtPayload!;
    const body = PaySchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { order, totals } = await orderTotals(id, restaurantId);
    if (order.status === "COMPLETED") throw new HttpError(409, "Order is already paid");
    assertTransition(role, order.status, "COMPLETED");

    const method   = body.data.paymentMethod;
    const total    = totals.totalCents;
    const tendered = body.data.tenderedCents ?? total;
    const change   = assertTender(method, total, tendered);
    const invoiceNumber = await prisma.$transaction(async (tx) => {
      const current = await tx.order.findFirst({
        where: { id, restaurantId, deletedAt: null },
        select: { status: true, discountCents: true, applyGst: true },
      });
      if (!current || current.status !== order.status) {
        throw new HttpError(409, "Order changed concurrently; refresh and retry");
      }
      const lines = await tx.orderItem.findMany({
        where: { orderId: id, restaurantId, deletedAt: null },
        select: { quantity: true, unitPriceCents: true, taxRatePct: true },
      });
      const fresh = computeTotals(lines, {
        applyGst: current.applyGst, discountCents: current.discountCents,
      });

      const rows = await tx.$queryRaw<Array<{ invoice_seq: number }>>`
        UPDATE restaurants
        SET invoice_seq = invoice_seq + 1
        WHERE id = ${restaurantId}
        RETURNING invoice_seq`;
      const seq = Number(rows[0]?.invoice_seq ?? 0);
      const invoice = formatInvoiceNumber(seq);

      await tx.order.update({
        where: { id },
        data: {
          status:        "COMPLETED",
          subtotalCents: fresh.subtotalCents,
          taxCents:      fresh.taxCents,
          totalCents:    fresh.totalCents,
          discountCents: fresh.discountCents,
          paymentMethod: method,
          tenderedCents: tendered,
          changeCents:   change,
          invoiceNumber: invoice,
          paidAt:        new Date(),
          updatedAt:     new Date(),
          syncedAt:      new Date(),
        },
      });
      return invoice;
    });

    await audit({
      restaurantId, userId, action: "order.pay", entityType: "order", entityId: id,
      after: {
        invoiceNumber, paymentMethod: method, totalCents: totals.totalCents,
        tenderedCents: tendered, changeCents: change,
      },
    });
    broadcastToRestaurant(restaurantId, "order");
    const paid = await prisma.order.findFirst({
      where: { id, restaurantId },
      include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
    });
    return reply.send({ success: true, data: paid });
  });

  // PATCH /orders/:id/discount — pre-payment discount.
  app.patch("/:id/discount", { preHandler: requireRole("ADMIN","STAFF") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = DiscountSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { order, items, totals } = await orderTotals(id, restaurantId);
    if (order.status !== "OPEN") throw new HttpError(409, "Only OPEN orders can be discounted");
    if (body.data.discountCents > totals.subtotalCents) {
      throw new HttpError(400, "Discount cannot exceed the subtotal");
    }

    const fresh = computeTotals(items, {
      applyGst: order.applyGst, discountCents: body.data.discountCents,
    });
    const updated = await prisma.order.update({
      where: { id },
      data: {
        discountCents:  fresh.discountCents,
        discountReason: body.data.reason ?? null,
        subtotalCents:  fresh.subtotalCents,
        taxCents:       fresh.taxCents,
        totalCents:     fresh.totalCents,
        updatedAt:      new Date(),
        syncedAt:       new Date(),
      },
      include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
    });

    await audit({
      restaurantId, userId, action: "order.discount", entityType: "order", entityId: id,
      before: { discountCents: order.discountCents },
      after:  { discountCents: fresh.discountCents, reason: body.data.reason ?? null },
    });
    broadcastToRestaurant(restaurantId, "order");
    return reply.send({ success: true, data: updated });
  });

  // POST /orders/:id/refund — full or partial refund of a paid order.
  app.post("/:id/refund", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = RefundSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const order = await prisma.order.findFirst({
      where: { id, restaurantId, deletedAt: null },
    });
    if (!order) throw new HttpError(404, "Order not found");
    if (order.status !== "COMPLETED") {
      throw new HttpError(409, "Only paid orders can be refunded");
    }

    const remaining = order.totalCents - order.refundedCents;
    const amount = body.data.amountCents ?? remaining;
    if (remaining <= 0) throw new HttpError(409, "Order is already fully refunded");
    if (amount > remaining) {
      throw new HttpError(400, `Refund exceeds the remaining ${remaining} cents`);
    }

    const updated = await prisma.order.update({
      where: { id },
      data: {
        refundedCents: order.refundedCents + amount,
        refundedAt:    new Date(),
        refundReason:  body.data.reason,
        updatedAt:     new Date(),
        syncedAt:      new Date(),
      },
    });

    await audit({
      restaurantId, userId, action: "order.refund", entityType: "order", entityId: id,
      after: { amountCents: amount, reason: body.data.reason, refundedCents: updated.refundedCents },
    });
    broadcastToRestaurant(restaurantId, "order");
    return reply.send({ success: true, data: updated });
  });

  // POST /orders/:id/split — move selected lines onto a new bill.
  app.post("/:id/split", { preHandler: requireRole("ADMIN","STAFF") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = SplitSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { order, items } = await orderTotals(id, restaurantId);
    if (order.status !== "OPEN") throw new HttpError(409, "Only OPEN orders can be split");
    if (body.data.tableId) {
      const table = await prisma.restaurantTable.findFirst({
        where: { id: body.data.tableId, restaurantId, deletedAt: null },
        select: { id: true },
      });
      if (!table) throw new HttpError(400, "Invalid table");
    }

    const wanted = new Set(body.data.itemIds);
    const moving = items.filter((item) => wanted.has(item.id));
    if (moving.length !== wanted.size) {
      throw new HttpError(400, "One or more items do not belong to this order");
    }
    if (moving.length >= items.length) {
      throw new HttpError(400, "Leave at least one item on the original bill");
    }

    const newId = createId();
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.order.create({
        data: {
          id: newId, restaurantId,
          tableId: body.data.tableId === undefined ? order.tableId : body.data.tableId,
          userId, deviceId: body.data.deviceId ?? order.deviceId,
          status: "OPEN",
          notes: `Split from #${id.slice(-6).toUpperCase()}`,
          applyGst: order.applyGst,
          discountCents: 0,
          parentOrderId: id,
          syncedAt: now,
        },
      });
      await tx.orderItem.updateMany({
        where: { id: { in: body.data.itemIds }, orderId: id, restaurantId, deletedAt: null },
        data:  { orderId: newId, updatedAt: now, syncedAt: now },
      });
    });

    // Recompute both bills from their now-current line sets.
    const recalc = async (orderId: string) => {
      const { totals } = await orderTotals(orderId, restaurantId);
      return prisma.order.update({
        where: { id: orderId },
        data: {
          subtotalCents: totals.subtotalCents,
          taxCents:      totals.taxCents,
          totalCents:    totals.totalCents,
          updatedAt:     new Date(),
          syncedAt:      new Date(),
        },
      });
    };
    await recalc(id);
    await recalc(newId);

    await audit({
      restaurantId, userId, action: "order.split", entityType: "order", entityId: id,
      after: { newOrderId: newId, itemIds: body.data.itemIds },
    });
    broadcastToRestaurant(restaurantId, "order");

    const full = await prisma.order.findFirst({
      where: { id: newId, restaurantId },
      include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
    });
    if (!full) throw new HttpError(500, "Split order was not persisted");
    return reply.code(201).send({ success: true, data: full });
  });

  // POST /orders — STAFF/ADMIN create
  app.post("/", { preHandler: requireRole("ADMIN","STAFF") }, async (req, reply) => {
    const body = CreateOrderSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { restaurantId, sub: userId } = req.jwtPayload!;
    const { id, tableId, deviceId, notes, items } = body.data;

    if (tableId) {
      const table = await prisma.restaurantTable.findFirst({
        where: { id: tableId, restaurantId, deletedAt: null },
        select: { id: true },
      });
      if (!table) throw new HttpError(400, "Invalid table");
    }

    // Verify all products belong to this restaurant. Deduplicate first: the
    // same product can legally appear on two lines with different notes.
    const productIds = [...new Set(items.map(i => i.productId))];
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, restaurantId, deletedAt: null },
    });
    if (products.length !== productIds.length) {
      throw new HttpError(400, "Invalid product(s)");
    }

    // Calculate totals server-side from the canonical product records.
    const productMap = new Map(products.map(p => [p.id, p]));
    const totals = computeTotals(
      items.map(item => {
        const p = productMap.get(item.productId)!;
        return { quantity: item.quantity, unitPriceCents: p.priceCents, taxRatePct: p.taxRatePct };
      }),
      { applyGst: true },
    );

    const order = await prisma.order.create({
      data: {
        id, restaurantId, tableId: tableId ?? null, userId, deviceId,
        notes: notes ?? null,
        subtotalCents: totals.subtotalCents,
        taxCents:      totals.taxCents,
        totalCents:    totals.totalCents,
        syncedAt:      new Date(),
        items: {
          create: items.map(item => {
            const p = productMap.get(item.productId)!;
            return {
              id:             item.id,
              restaurantId,
              product:        { connect: { id: item.productId } },
              deviceId,
              quantity:       item.quantity,
              unitPriceCents: p.priceCents,
              productName:    p.name,
              taxRatePct:     p.taxRatePct,
              notes:          item.notes ?? null,
              syncedAt:       new Date(),
            };
          }),
        },
      },
      include: { items: true, table: true },
    });

    await audit({
      restaurantId, userId, action: "order.create", entityType: "order",
      entityId: order.id, after: { status: order.status, totalCents: order.totalCents },
    });

    broadcastToRestaurant(restaurantId, "order", deviceId);
    return reply.code(201).send({ success: true, data: order });
  });

  // PATCH /orders/:id/status
  app.patch("/:id/status", { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, role, sub: userId } = req.jwtPayload!;
    const body = z.object({ status: OrderStatusSchema }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const status = body.data.status as OrderStatus;

    if (status === "COMPLETED") {
      throw new HttpError(400, "Use POST /orders/:id/pay to collect payment and complete an order");
    }

    const current = await prisma.order.findFirst({
      where: { id, restaurantId, deletedAt: null },
      select: { status: true, paidAt: true, totalCents: true },
    });
    if (!current) return reply.code(404).send({ success: false, error: "Not found" });

    assertTransition(role, current.status, status);

    const updated = await prisma.order.updateMany({
      where: { id, restaurantId, deletedAt: null, status: current.status },
      data: {
        status,
        updatedAt: new Date(),
        syncedAt:  new Date(),
      },
    });
    if (updated.count === 0) {
      throw new HttpError(409, "Order changed concurrently; refresh and retry");
    }

    await audit({
      restaurantId, userId, action: "order.status", entityType: "order", entityId: id,
      before: { status: current.status }, after: { status },
    });

    const eventType = status === "READY" ? "order_ready" : "order";
    broadcastToRestaurant(restaurantId, eventType);

    return reply.send({ success: true });
  });

  // DELETE /orders/:id — soft delete/void (ADMIN only)
  app.delete("/:id", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;

    const current = await prisma.order.findFirst({
      where: { id, restaurantId, deletedAt: null },
      select: { status: true },
    });
    if (!current) return reply.code(404).send({ success: false, error: "Not found" });
    if (current.status === "COMPLETED") {
      throw new HttpError(409, "Completed orders cannot be voided; issue a refund/credit note");
    }

    await prisma.$transaction([
      prisma.orderItem.updateMany({
        where: { orderId: id, restaurantId, deletedAt: null },
        data:  { deletedAt: new Date(), updatedAt: new Date(), syncedAt: new Date() },
      }),
      prisma.order.updateMany({
        where: { id, restaurantId, deletedAt: null },
        data:  { deletedAt: new Date(), updatedAt: new Date(), status: "VOIDED", syncedAt: new Date() },
      }),
    ]);

    await audit({
      restaurantId, userId, action: "order.void", entityType: "order", entityId: id,
      before: { status: current.status }, after: { status: "VOIDED" },
    });

    broadcastToRestaurant(restaurantId, "order");
    return reply.send({ success: true });
  });
}
