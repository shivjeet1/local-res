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
import { assertOrderEditable, assertTransition, ORDER_STATUSES } from "../domain/orders.js";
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

  let subtotal = 0;
  let tax = 0;
  for (const item of items) {
    const lineTotal = item.unitPriceCents * item.quantity;
    subtotal += lineTotal;
    if (order.applyGst) tax += Math.floor(lineTotal * item.taxRatePct / 100);
  }

  return tx.order.update({
    where: { id: orderId },
    data: {
      subtotalCents: subtotal,
      taxCents:      tax,
      totalCents:    subtotal + tax,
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
          const order = await loadOrder(payload.orderId, restaurantId);
          assertTransition(role, order.status, payload.status);

          const result = await prisma.order.updateMany({
            where: { id: payload.orderId, restaurantId, status: order.status, deletedAt: null },
            data: {
              status: payload.status,
              ...(payload.status === "COMPLETED" && !order.paidAt ? { paidAt: new Date() } : {}),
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
          assertOrderEditable(role, order.status);

          const updated = await prisma.$transaction(async (tx) => {
            await tx.order.update({
              where: { id: payload.orderId },
              data: { applyGst: payload.applyGst, updatedAt: new Date(), syncedAt: new Date() },
            });
            return recalcTotals(tx, payload.orderId, restaurantId);
          });

          await audit({
            restaurantId, userId, action: "order.gst", entityType: "order",
            entityId: payload.orderId, before: { applyGst: order.applyGst }, after: { applyGst: payload.applyGst },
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
