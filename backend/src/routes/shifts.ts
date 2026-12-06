// src/routes/shifts.ts
//
// Cash-drawer sessions. A shift starts when the drawer is counted in and ends
// with a Z-report when it is counted out. Payments are attributed by paidAt,
// which is stamped by the payment route, so a shift report is a pure query
// over immutable payment timestamps.

import { FastifyInstance } from "fastify";
import { z } from "zod";
import { createId } from "@paralleldrive/cuid2";
import { prisma } from "../prisma/client.js";
import { requireAuth, requireRole } from "../auth/auth.service.js";
import { audit } from "../audit.js";
import { HttpError } from "../lib/http-error.js";

const OpenSchema = z.object({
  openingFloatCents: z.number().int().nonnegative().default(0),
});

const CloseSchema = z.object({
  countedCents: z.number().int().nonnegative().nullable().optional(),
  notes:        z.string().max(1000).nullable().optional(),
});

type ShiftOrder = {
  totalCents: number;
  taxCents: number;
  discountCents: number;
  refundedCents: number;
  paymentMethod: string | null;
};

async function shiftSummary(restaurantId: string, openedAt: Date, closedAt: Date | null) {
  const end = closedAt ?? new Date();
  const orders = await prisma.order.findMany({
    where: {
      restaurantId,
      status:    "COMPLETED",
      deletedAt: null,
      paidAt:    { gte: openedAt, lte: end },
    },
    select: {
      totalCents: true, taxCents: true, discountCents: true,
      refundedCents: true, paymentMethod: true,
    },
  });

  const byMethod: Record<string, { count: number; totalCents: number; refundedCents: number }> = {};
  let grossCents = 0;
  let taxCents = 0;
  let discountCents = 0;
  let refundedCents = 0;

  for (const order of orders as ShiftOrder[]) {
    grossCents    += order.totalCents;
    taxCents      += order.taxCents;
    discountCents += order.discountCents;
    refundedCents += order.refundedCents;

    const method = order.paymentMethod ?? "UNKNOWN";
    byMethod[method] ??= { count: 0, totalCents: 0, refundedCents: 0 };
    byMethod[method].count        += 1;
    byMethod[method].totalCents   += order.totalCents;
    byMethod[method].refundedCents += order.refundedCents;
  }

  return {
    periodStart: openedAt.getTime(),
    periodEnd:   end.getTime(),
    orderCount:  orders.length,
    grossCents,
    taxCents,
    discountCents,
    refundedCents,
    netCents:    grossCents - refundedCents,
    byMethod,
  };
}

export async function shiftRoutes(app: FastifyInstance) {
  // GET /shifts/current — the open shift, if any.
  app.get("/current", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const shift = await prisma.shift.findFirst({
      where: { restaurantId, closedAt: null },
      orderBy: { openedAt: "desc" },
    });
    if (!shift) return reply.send({ success: true, data: null });
    const summary = await shiftSummary(restaurantId, shift.openedAt, null);
    return reply.send({ success: true, data: { ...shift, summary } });
  });

  // GET /shifts — recent shifts for history.
  app.get("/", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const shifts = await prisma.shift.findMany({
      where:   { restaurantId },
      orderBy: { openedAt: "desc" },
      take:    100,
    });
    return reply.send({ success: true, data: shifts });
  });

  // POST /shifts/open — start a shift. Only one may be open at a time.
  app.post("/open", { preHandler: requireRole("ADMIN","STAFF") }, async (req, reply) => {
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = OpenSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const shift = await prisma.$transaction(async (tx) => {
      const open = await tx.shift.findFirst({
        where: { restaurantId, closedAt: null },
        select: { id: true },
      });
      if (open) throw new HttpError(409, "A shift is already open; close it first");
      return tx.shift.create({
        data: {
          id: createId(),
          restaurantId,
          openedByUserId: userId,
          openedAt: new Date(),
          openingFloatCents: body.data.openingFloatCents,
        },
      });
    });

    await audit({
      restaurantId, userId, action: "shift.open", entityType: "shift", entityId: shift.id,
      after: { openingFloatCents: shift.openingFloatCents },
    });
    return reply.code(201).send({ success: true, data: shift });
  });

  // GET /shifts/:id/z-report — X report for the open shift, Z if closed.
  app.get("/:id/z-report", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId } = req.jwtPayload!;
    const shift = await prisma.shift.findFirst({ where: { id, restaurantId } });
    if (!shift) throw new HttpError(404, "Shift not found");

    const summary = await shiftSummary(restaurantId, shift.openedAt, shift.closedAt);
    const expectedCashCents =
      shift.openingFloatCents +
      (summary.byMethod.CASH?.totalCents ?? 0) -
      (summary.byMethod.CASH?.refundedCents ?? 0);

    return reply.send({
      success: true,
      data: {
        shift,
        summary,
        expectedCashCents,
        varianceCents: shift.countedCents === null ? null : shift.countedCents - expectedCashCents,
      },
    });
  });

  // POST /shifts/:id/close — count the drawer and finalize the Z-report.
  app.post("/:id/close", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = CloseSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const shift = await prisma.shift.findFirst({ where: { id, restaurantId } });
    if (!shift) throw new HttpError(404, "Shift not found");
    if (shift.closedAt) throw new HttpError(409, "Shift is already closed");

    const closedAt = new Date();
    const summary = await shiftSummary(restaurantId, shift.openedAt, closedAt);
    const expectedCashCents =
      shift.openingFloatCents +
      (summary.byMethod.CASH?.totalCents ?? 0) -
      (summary.byMethod.CASH?.refundedCents ?? 0);

    const updated = await prisma.shift.update({
      where: { id },
      data: {
        closedAt,
        closedByUserId: userId,
        countedCents: body.data.countedCents ?? null,
        notes: body.data.notes ?? null,
      },
    });

    await audit({
      restaurantId, userId, action: "shift.close", entityType: "shift", entityId: id,
      after: {
        countedCents: body.data.countedCents ?? null,
        expectedCashCents,
        differenceCents:
          body.data.countedCents === null || body.data.countedCents === undefined
            ? null
            : body.data.countedCents - expectedCashCents,
      },
    });

    return reply.send({
      success: true,
      data: {
        shift: updated,
        summary,
        expectedCashCents,
        varianceCents:
          body.data.countedCents === null || body.data.countedCents === undefined
            ? null
            : body.data.countedCents - expectedCashCents,
      },
    });
  });
}
