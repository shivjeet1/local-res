// src/routes/rpc.ts
//
// Browser/dev command surface. Every command validates its payload, checks the
// caller's role, and enforces the same order state machine as the REST routes.

import { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client.js";
import { requireAuth } from "../auth/auth.service.js";
import { createId } from "@paralleldrive/cuid2";
import { broadcastToRestaurant } from "../realtime.js";
import { audit } from "../audit.js";
import {
  assertGstTogglable, assertOrderEditable, assertTransition, computeTotals, formatInvoiceNumber,
  assertTender, ORDER_STATUSES, PAYMENT_METHODS,
} from "../domain/orders.js";
import { HttpError } from "../lib/http-error.js";

const RpcSchema = z.object({
  command: z.string(),
  args:    z.any(),
});

const SaveOrder = z.object({
  deviceId: z.string().min(1),
  payload:  z.object({ tableId: z.string().optional(), notes: z.string().max(2000).optional() }).default({}),
});

const AddItem = z.object({
  deviceId: z.string().min(1),
  payload: z.object({
    orderId:   z.string().min(1),
    productId: z.string().min(1),
    quantity:  z.number().int().positive(),
    notes:     z.string().max(500).optional(),
  }),
});

const UpdateItem = z.object({
  payload: z.object({
    orderId:  z.string().min(1),
    itemId:   z.string().min(1),
    quantity: z.number().int().positive(),
    notes:    z.string().max(500).nullable().optional(),
  }),
});

const RemoveItem = z.object({
  orderId: z.string().min(1),
  itemId:  z.string().min(1),
});

const UpdateStatus = z.object({
  payload: z.object({ orderId: z.string().min(1), status: z.enum(ORDER_STATUSES) }),
});

const ToggleGst = z.object({
  payload: z.object({ orderId: z.string().min(1), applyGst: z.boolean() }),
});

const UpdateNotes = z.object({
  payload: z.object({
    orderId: z.string().min(1),
    notes:   z.string().max(2000).nullable(),
  }),
});

const VoidOrder = z.object({
  orderId: z.string().min(1),
});

const PayOrder = z.object({
  orderId:        z.string().min(1),
  paymentMethod:  z.enum(PAYMENT_METHODS),
  tenderedCents:  z.number().int().nonnegative().nullable().optional(),
});

const DiscountOrder = z.object({
  orderId:       z.string().min(1),
  discountCents: z.number().int().nonnegative(),
  reason:        z.string().max(500).nullable().optional(),
});

const SplitOrder = z.object({
  orderId:  z.string().min(1),
  itemIds:  z.array(z.string().min(1)).min(1),
  tableId:  z.string().min(1).nullable().optional(),
  deviceId: z.string().min(1).optional(),
});

const RefundOrder = z.object({
  orderId:     z.string().min(1),
  amountCents: z.number().int().positive().optional(),
  reason:      z.string().min(1).max(500),
});

type Tx = Prisma.TransactionClient;

async function loadOrder(orderId: string, restaurantId: string) {
  const order = await prisma.order.findFirst({
    where: { id: orderId, restaurantId, deletedAt: null },
  });
  if (!order) throw new HttpError(404, "Order not found");
  return order;
}

/** Recompute from immutable line snapshots, never from the client or current menu. */
async function recalcTotals(tx: Tx, orderId: string, restaurantId: string) {
  const order = await tx.order.findFirst({
    where: { id: orderId, restaurantId, deletedAt: null },
  });
  if (!order) throw new HttpError(404, "Order not found");
  const items = await tx.orderItem.findMany({
    where: { orderId, restaurantId, deletedAt: null },
    select: { quantity: true, unitPriceCents: true, taxRatePct: true },
  });

  const totals = computeTotals(items, {
    applyGst:      order.applyGst,
    discountCents: order.discountCents,
  });

  return tx.order.update({
    where: { id: orderId },
    data: {
      subtotalCents: totals.subtotalCents,
      taxCents:      totals.taxCents,
      totalCents:    totals.totalCents,
      updatedAt:     new Date(),
      syncedAt:      new Date(),
    },
    include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
  });
}

export async function rpcRoutes(app: FastifyInstance) {
  app.post("/", { preHandler: requireAuth }, async (req, reply) => {
    const body = RpcSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { command, args } = body.data;
    const { restaurantId, role, sub: userId } = req.jwtPayload!;

    if (role === "KITCHEN" && command !== "update_order_status") {
      throw new HttpError(403, "Kitchen users cannot use this command");
    }

    try {
      switch (command) {
        case "save_order_locally": {
          const { deviceId, payload } = SaveOrder.parse(args);
          if (payload.tableId) {
            const table = await prisma.restaurantTable.findFirst({
              where: { id: payload.tableId, restaurantId, deletedAt: null },
              select: { id: true },
            });
            if (!table) throw new HttpError(400, "Invalid table");
          }
          const order = await prisma.order.create({
            data: {
              id: createId(), restaurantId,
              tableId: payload.tableId ?? null,
              userId, deviceId,
              status: "OPEN",
              notes: payload.notes ?? null,
              applyGst: true,
              subtotalCents: 0, taxCents: 0, totalCents: 0,
              syncedAt: new Date(),
            },
            include: { items: true, table: true },
          });
          await audit({
            restaurantId, userId, action: "order.create", entityType: "order",
            entityId: order.id, after: { status: order.status },
          });
          broadcastToRestaurant(restaurantId, "order", deviceId);
          return reply.send({ success: true, data: order });
        }

        case "add_order_item": {
          const { deviceId, payload } = AddItem.parse(args);
          const order = await loadOrder(payload.orderId, restaurantId);
          assertOrderEditable(role, order.status);

          const product = await prisma.product.findFirst({
            where: { id: payload.productId, restaurantId, deletedAt: null },
          });
          if (!product) throw new HttpError(404, "Product not found");

          const updated = await prisma.$transaction(async (tx) => {
            const existing = await tx.orderItem.findFirst({
              where: {
                orderId: payload.orderId, productId: payload.productId,
                restaurantId, deletedAt: null, notes: payload.notes ?? null,
              },
            });
            if (existing) {
              await tx.orderItem.update({
                where: { id: existing.id },
                data: {
                  quantity: existing.quantity + payload.quantity,
                  updatedAt: new Date(), syncedAt: new Date(),
                },
              });
            } else {
              await tx.orderItem.create({
                data: {
                  id: createId(), restaurantId,
                  orderId: payload.orderId,
                  productId: payload.productId,
                  deviceId,
                  quantity: payload.quantity,
                  unitPriceCents: product.priceCents,
                  productName: product.name,
                  taxRatePct: product.taxRatePct,
                  notes: payload.notes ?? null,
                  syncedAt: new Date(),
                },
              });
            }
            return recalcTotals(tx, payload.orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.item.add", entityType: "order",
            entityId: payload.orderId, after: { productId: payload.productId, quantity: payload.quantity },
          });
          broadcastToRestaurant(restaurantId, "order", deviceId);
          return reply.send({ success: true, data: updated });
        }

        case "update_order_item": {
          const { payload } = UpdateItem.parse(args);
          const order = await loadOrder(payload.orderId, restaurantId);
          assertOrderEditable(role, order.status);

          const updated = await prisma.$transaction(async (tx) => {
            const item = await tx.orderItem.findFirst({
              where: {
                id: payload.itemId, orderId: payload.orderId,
                restaurantId, deletedAt: null,
              },
            });
            if (!item) throw new HttpError(404, "Item not found");

            await tx.orderItem.update({
              where: { id: item.id },
              data: {
                quantity:  payload.quantity,
                notes:     payload.notes === undefined ? item.notes : payload.notes,
                updatedAt: new Date(),
                syncedAt:  new Date(),
              },
            });
            return recalcTotals(tx, payload.orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.item.update", entityType: "order",
            entityId: payload.orderId, after: { itemId: payload.itemId, quantity: payload.quantity },
          });
          broadcastToRestaurant(restaurantId, "order", payload.itemId);
          return reply.send({ success: true, data: updated });
        }

        case "remove_order_item": {
          const { orderId, itemId } = RemoveItem.parse(args);
          const order = await loadOrder(orderId, restaurantId);
          assertOrderEditable(role, order.status);

          const updated = await prisma.$transaction(async (tx) => {
            const item = await tx.orderItem.findFirst({
              where: { id: itemId, orderId, restaurantId, deletedAt: null },
            });
            if (!item) throw new HttpError(404, "Item not found");
            await tx.orderItem.update({
              where: { id: itemId },
              data: { deletedAt: new Date(), updatedAt: new Date(), syncedAt: new Date() },
            });
            return recalcTotals(tx, orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.item.remove", entityType: "order",
            entityId: orderId, before: { itemId }, after: { itemId },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: updated });
        }

        case "update_order_status": {
          const { payload } = UpdateStatus.parse(args);
          if (payload.status === "COMPLETED") {
            throw new HttpError(400, "Use pay_order to collect payment and complete an order");
          }
          const order = await loadOrder(payload.orderId, restaurantId);
          assertTransition(role, order.status, payload.status);

          const result = await prisma.order.updateMany({
            where: { id: payload.orderId, restaurantId, status: order.status, deletedAt: null },
            data: {
              status: payload.status,
              updatedAt: new Date(),
              syncedAt:  new Date(),
            },
          });
          if (result.count === 0) throw new HttpError(409, "Order changed concurrently; retry");

          await audit({
            restaurantId, userId, action: "order.status", entityType: "order",
            entityId: payload.orderId, before: { status: order.status }, after: { status: payload.status },
          });
          broadcastToRestaurant(
            restaurantId,
            payload.status === "READY" ? "order_ready" : "order",
          );
          return reply.send({ success: true, data: { id: payload.orderId, status: payload.status } });
        }

        case "update_order_notes": {
          const { payload } = UpdateNotes.parse(args);
          const order = await loadOrder(payload.orderId, restaurantId);
          assertOrderEditable(role, order.status);

          const updated = await prisma.order.update({
            where: { id: payload.orderId },
            data: {
              notes:     payload.notes,
              updatedAt: new Date(),
              syncedAt:  new Date(),
            },
            include: {
              items: { where: { deletedAt: null }, include: { product: true } },
              table: true,
            },
          });

          await audit({
            restaurantId, userId, action: "order.notes", entityType: "order",
            entityId: payload.orderId, before: { notes: order.notes }, after: { notes: payload.notes },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: updated });
        }

        case "void_order": {
          const { orderId } = VoidOrder.parse(args);
          if (role !== "ADMIN") throw new HttpError(403, "Only an admin can void an order");
          const order = await loadOrder(orderId, restaurantId);
          if (order.status === "COMPLETED") {
            throw new HttpError(400, "Completed orders cannot be voided; issue a refund/credit note");
          }
          if (order.status === "VOIDED") {
            return reply.send({ success: true, data: { id: orderId } });
          }

          await prisma.$transaction(async (tx) => {
            const now = new Date();
            await tx.orderItem.updateMany({
              where: { orderId, restaurantId, deletedAt: null },
              data: { deletedAt: now, updatedAt: now, syncedAt: now },
            });
            await tx.order.update({
              where: { id: orderId },
              data: {
                status: "VOIDED", deletedAt: now, updatedAt: now, syncedAt: now,
              },
            });
          });

          await audit({
            restaurantId, userId, action: "order.void", entityType: "order",
            entityId: orderId, before: { status: order.status }, after: { status: "VOIDED" },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: { id: orderId } });
        }

        case "toggle_order_gst": {
          const { payload } = ToggleGst.parse(args);
          const order = await loadOrder(payload.orderId, restaurantId);
          assertGstTogglable(role, order.status);

          let beforeApplyGst = order.applyGst;
          const updated = await prisma.$transaction(async (tx) => {
            // Re-check inside the transaction: a different terminal may take
            // payment between the load above and this write. GST belongs to
            // the bill and must not mutate a COMPLETED row.
            const current = await tx.order.findFirst({
              where: { id: payload.orderId, restaurantId, deletedAt: null },
              select: { status: true, applyGst: true },
            });
            if (!current) throw new HttpError(404, "Order not found");
            if (current.status === "COMPLETED" || current.status === "VOIDED") {
              throw new HttpError(409, `Order is ${current.status}; GST cannot be changed after payment`);
            }
            beforeApplyGst = current.applyGst;

            const claim = await tx.order.updateMany({
              where: {
                id: payload.orderId, restaurantId, deletedAt: null,
                status: { notIn: ["COMPLETED", "VOIDED"] },
              },
              data: { applyGst: payload.applyGst, updatedAt: new Date(), syncedAt: new Date() },
            });
            if (claim.count === 0) {
              throw new HttpError(409, "Order is already paid; GST cannot be changed");
            }
            return recalcTotals(tx, payload.orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.gst", entityType: "order",
            entityId: payload.orderId, before: { applyGst: beforeApplyGst }, after: { applyGst: payload.applyGst },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: updated });
        }

        case "pay_order": {
          const p = PayOrder.parse(args);
          const order = await loadOrder(p.orderId, restaurantId);
          if (order.status === "COMPLETED") throw new HttpError(409, "Order is already paid");
          assertTransition(role, order.status, "COMPLETED");

          const paid = await prisma.$transaction(async (tx) => {
            const current = await tx.order.findFirst({
              where: { id: p.orderId, restaurantId, deletedAt: null },
            });
            if (!current || current.status !== order.status) {
              throw new HttpError(409, "Order changed concurrently; refresh and retry");
            }
            const items = await tx.orderItem.findMany({
              where: { orderId: p.orderId, restaurantId, deletedAt: null },
              select: { quantity: true, unitPriceCents: true, taxRatePct: true },
            });
            const totals = computeTotals(items, {
              applyGst: current.applyGst, discountCents: current.discountCents,
            });
            const tendered = p.tenderedCents ?? totals.totalCents;
            const change = assertTender(p.paymentMethod, totals.totalCents, tendered);

            const rows = await tx.$queryRaw<Array<{ invoice_seq: number }>>`
              UPDATE restaurants
              SET invoice_seq = invoice_seq + 1
              WHERE id = ${restaurantId}
              RETURNING invoice_seq`;
            const invoiceNumber = formatInvoiceNumber(Number(rows[0]?.invoice_seq ?? 0));

            return tx.order.update({
              where: { id: p.orderId },
              data: {
                status:        "COMPLETED",
                subtotalCents: totals.subtotalCents,
                taxCents:      totals.taxCents,
                totalCents:    totals.totalCents,
                discountCents: totals.discountCents,
                paymentMethod: p.paymentMethod,
                tenderedCents: tendered,
                changeCents:   change,
                invoiceNumber,
                paidAt:        new Date(),
                updatedAt:     new Date(),
                syncedAt:      new Date(),
              },
              include: { items: { where: { deletedAt: null }, include: { product: true } }, table: true },
            });
          });

          await audit({
            restaurantId, userId, action: "order.pay", entityType: "order",
            entityId: p.orderId,
            after: {
              invoiceNumber: paid.invoiceNumber, paymentMethod: p.paymentMethod,
              totalCents: paid.totalCents, tenderedCents: paid.tenderedCents,
              changeCents: paid.changeCents,
            },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: paid });
        }

        case "discount_order": {
          const p = DiscountOrder.parse(args);
          const order = await loadOrder(p.orderId, restaurantId);
          if (order.status !== "OPEN") throw new HttpError(409, "Only OPEN orders can be discounted");

          const updated = await prisma.$transaction(async (tx) => {
            const items = await tx.orderItem.findMany({
              where: { orderId: p.orderId, restaurantId, deletedAt: null },
              select: { quantity: true, unitPriceCents: true, taxRatePct: true },
            });
            const totals = computeTotals(items, {
              applyGst: order.applyGst, discountCents: p.discountCents,
            });
            await tx.order.update({
              where: { id: p.orderId },
              data: {
                discountCents:  totals.discountCents,
                discountReason: p.reason ?? null,
                updatedAt: new Date(), syncedAt: new Date(),
              },
            });
            return recalcTotals(tx, p.orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.discount", entityType: "order",
            entityId: p.orderId,
            before: { discountCents: order.discountCents },
            after:  { discountCents: updated.discountCents, reason: p.reason ?? null },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: updated });
        }

        case "split_order": {
          const p = SplitOrder.parse(args);
          const order = await loadOrder(p.orderId, restaurantId);
          if (order.status !== "OPEN") throw new HttpError(409, "Only OPEN orders can be split");
          if (p.tableId) {
            const table = await prisma.restaurantTable.findFirst({
              where: { id: p.tableId, restaurantId, deletedAt: null },
              select: { id: true },
            });
            if (!table) throw new HttpError(400, "Invalid table");
          }

          const items = await prisma.orderItem.findMany({
            where: { orderId: p.orderId, restaurantId, deletedAt: null },
            select: { id: true },
          });
          const wanted = new Set(p.itemIds);
          if (![...wanted].every((id) => items.some((item) => item.id === id))) {
            throw new HttpError(400, "One or more items do not belong to this order");
          }
          if (wanted.size >= items.length) {
            throw new HttpError(400, "Leave at least one item on the original bill");
          }

          const newId = createId();
          const now = new Date();
          const split = await prisma.$transaction(async (tx) => {
            await tx.order.create({
              data: {
                id: newId, restaurantId,
                tableId: p.tableId === undefined ? order.tableId : p.tableId,
                userId, deviceId: p.deviceId ?? order.deviceId,
                status: "OPEN",
                notes: `Split from #${p.orderId.slice(-6).toUpperCase()}`,
                applyGst: order.applyGst,
                discountCents: 0,
                parentOrderId: p.orderId,
                syncedAt: now,
              },
            });
            await tx.orderItem.updateMany({
              where: { id: { in: p.itemIds }, orderId: p.orderId, restaurantId, deletedAt: null },
              data:  { orderId: newId, updatedAt: now, syncedAt: now },
            });
            await recalcTotals(tx, p.orderId, restaurantId);
            return recalcTotals(tx, newId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.split", entityType: "order",
            entityId: p.orderId,
            after: { newOrderId: newId, itemIds: p.itemIds },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.code(201).send({ success: true, data: split });
        }

        case "refund_order": {
          if (role !== "ADMIN") throw new HttpError(403, "Only an admin can refund an order");
          const p = RefundOrder.parse(args);
          const order = await loadOrder(p.orderId, restaurantId);
          if (order.status !== "COMPLETED") {
            throw new HttpError(409, "Only paid orders can be refunded");
          }
          const remaining = order.totalCents - order.refundedCents;
          const amount = p.amountCents ?? remaining;
          if (remaining <= 0) throw new HttpError(409, "Order is already fully refunded");
          if (amount > remaining) {
            throw new HttpError(400, `Refund exceeds the remaining ${remaining} cents`);
          }

          const updated = await prisma.order.update({
            where: { id: p.orderId },
            data: {
              refundedCents: order.refundedCents + amount,
              refundedAt:    new Date(),
              refundReason:  p.reason,
              updatedAt:     new Date(),
              syncedAt:      new Date(),
            },
          });
          await audit({
            restaurantId, userId, action: "order.refund", entityType: "order",
            entityId: p.orderId,
            after: { amountCents: amount, reason: p.reason, refundedCents: updated.refundedCents },
          });
          broadcastToRestaurant(restaurantId, "order");
          return reply.send({ success: true, data: updated });
        }

        default:
          throw new HttpError(400, `Command ${command} not supported`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof z.ZodError) throw new HttpError(400, err.message);
      throw err;
    }
  });
}
