// src/sync/contract.ts
//
// The single wire contract for device sync. Kept free of Prisma/Fastify imports
// so backend contract tests and tooling can validate payloads without starting
// the server.

import { z } from "zod";

export const ORDER_STATUSES = [
  "OPEN", "SENT_TO_KITCHEN", "READY", "DELIVERED", "COMPLETED", "VOIDED",
] as const;

export const BaseRow = z.object({
  id:           z.string().min(1),
  restaurantId: z.string().optional(), // ignored: always taken from the JWT
  createdAt:    z.number().int().nonnegative(),
  updatedAt:    z.number().int().nonnegative(),
  deletedAt:    z.number().int().nonnegative().nullable().default(null),
});

export const PAYMENT_METHODS = ["CASH", "CARD", "UPI"] as const;

export const OrderRow = BaseRow.extend({
  tableId:       z.string().nullable().default(null),
  userId:        z.string().min(1),
  deviceId:      z.string().min(1),
  status:        z.enum(ORDER_STATUSES),
  notes:         z.string().nullable().default(null),
  applyGst:      z.boolean().default(true),
  subtotalCents: z.number().int(),
  taxCents:      z.number().int(),
  totalCents:    z.number().int(),
  discountCents: z.number().int().nonnegative().default(0),
  discountReason: z.string().nullable().default(null),
  paymentMethod: z.enum(PAYMENT_METHODS).nullable().default(null),
  tenderedCents: z.number().int().nonnegative().nullable().default(null),
  changeCents:   z.number().int().nonnegative().nullable().default(null),
  /// Device value is advisory only; the server stamps the canonical number.
  invoiceNumber: z.string().nullable().default(null),
  refundedCents: z.number().int().nonnegative().default(0),
  refundedAt:    z.number().int().nonnegative().nullable().default(null),
  refundReason:  z.string().nullable().default(null),
  parentOrderId: z.string().nullable().default(null),
  paidAt:        z.number().int().nonnegative().nullable().default(null),
});

export const OrderItemRow = BaseRow.extend({
  orderId:        z.string().min(1),
  productId:      z.string().min(1),
  deviceId:       z.string().min(1),
  quantity:       z.number().int().positive(),
  unitPriceCents: z.number().int().nonnegative(),
  productName:    z.string().default(""),
  taxRatePct:     z.number().min(0).max(100).default(0),
  notes:          z.string().nullable().default(null),
});

export const ProductRow = BaseRow.extend({
  categoryId:   z.string().nullable().default(null),
  name:         z.string().min(1),
  description:  z.string().nullable().default(null),
  priceCents:   z.number().int().nonnegative(),
  taxRatePct:   z.number().min(0).max(100).default(0),
  isAvailable:  z.boolean().default(true),
  imageUrl:     z.string().nullable().default(null),
});

export const PushSchema = z.object({
  deviceId:     z.string().min(1),
  restaurantId: z.string().optional(),
  orders:       z.array(OrderRow).default([]),
  orderItems:   z.array(OrderItemRow).default([]),
  products:     z.array(ProductRow).default([]),
});

export const CursorSchema = z.object({
  updatedAt: z.number().int().nonnegative().default(0),
  id:        z.string().default(""),
});
export const CursorsSchema = z.record(z.string(), CursorSchema).default({});

export const ENTITIES = [
  "users", "categories", "products", "tables", "orders", "orderItems",
] as const;
export type Entity = (typeof ENTITIES)[number];

export type PushPayload = z.infer<typeof PushSchema>;
export type Cursors = z.infer<typeof CursorsSchema>;
