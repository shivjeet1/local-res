// src/routes/orders.ts
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma/client.js";
import { requireAuth, requireRole } from "../auth/auth.service.js";
import { createId } from "@paralleldrive/cuid2";
import { broadcastToRestaurant } from "../realtime.js";
import { assertTransition, ORDER_STATUSES, type OrderStatus } from "../domain/orders.js";
import { audit } from "../audit.js";
import { HttpError } from "../lib/http-error.js";

const OrderStatusSchema = z.enum(ORDER_STATUSES);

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
    let subtotal = 0, tax = 0;
    for (const item of items) {
      const p = productMap.get(item.productId)!;
      const lineTotal = p.priceCents * item.quantity;
      subtotal += lineTotal;
      tax += Math.floor(lineTotal * p.taxRatePct / 100);
    }

    const order = await prisma.order.create({
      data: {
        id, restaurantId, tableId: tableId ?? null, userId, deviceId,
        notes: notes ?? null,
        subtotalCents: subtotal,
        taxCents:      tax,
        totalCents:    subtotal + tax,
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
        // Never erase a previous paid timestamp when moving between
        // non-completed states.
        ...(status === "COMPLETED" && !current.paidAt ? { paidAt: new Date() } : {}),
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
