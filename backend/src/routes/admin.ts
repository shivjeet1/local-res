// src/routes/admin.ts — ADMIN role only
import { FastifyInstance } from "fastify";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { prisma } from "../prisma/client.js";
import { requireRole } from "../auth/auth.service.js";
import { createId } from "@paralleldrive/cuid2";
import { audit } from "../audit.js";
import { toCsv } from "../lib/csv.js";
import { HttpError } from "../lib/http-error.js";
import {
  dateKeyInTimeZone, dayRange, recentDayRanges,
} from "../domain/time.js";

const CreateUserSchema = z.object({
  name:     z.string().min(1).max(120),
  email:    z.string().email(),
  password: z.string().min(8).max(200),
  role:     z.enum(["ADMIN","STAFF","KITCHEN"]).default("STAFF"),
});

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

async function restaurantSettings(restaurantId: string) {
  const restaurant = await prisma.restaurant.findFirst({
    where: { id: restaurantId, deletedAt: null },
    select: { name: true, timezone: true, currency: true },
  });
  if (!restaurant) throw new HttpError(404, "Restaurant not found");
  return restaurant;
}

function resolveDateKey(raw: string | undefined, timezone: string): string {
  if (raw && DATE_KEY.test(raw)) return raw;
  return dateKeyInTimeZone(new Date(), timezone);
}

export async function adminRoutes(app: FastifyInstance) {

  // GET /admin/users
  app.get("/users", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const users = await prisma.user.findMany({
      where:  { restaurantId, deletedAt: null },
      select: { id:true, name:true, email:true, role:true, createdAt:true, updatedAt:true },
      orderBy: { name: "asc" },
    });
    return reply.send({ success: true, data: users });
  });

  // POST /admin/users
  app.post("/users", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const body = CreateUserSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { restaurantId, sub: actorId } = req.jwtPayload!;
    const email = body.data.email.toLowerCase().trim();
    const passwordHash = await bcrypt.hash(body.data.password, 12);

    const existing = await prisma.user.findFirst({
      where: { restaurantId, email, deletedAt: null },
      select: { id: true },
    });
    if (existing) throw new HttpError(409, "A user with that email already exists");

    const user = await prisma.user.create({
      data: {
        id: createId(),
        restaurantId,
        name:  body.data.name.trim(),
        email,
        passwordHash,
        role:  body.data.role,
      },
      select: { id:true, name:true, email:true, role:true, createdAt:true },
    });

    await audit({
      restaurantId, userId: actorId, action: "user.create", entityType: "user",
      entityId: user.id, after: { email, role: user.role },
    });

    return reply.code(201).send({ success: true, data: user });
  });

  // DELETE /admin/users/:id — soft delete, cannot delete self
  app.delete("/users/:id", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub } = req.jwtPayload!;

    if (id === sub) throw new HttpError(400, "Cannot delete self");

    const target = await prisma.user.findFirst({
      where: { id, restaurantId, deletedAt: null },
      select: { id: true, email: true, role: true },
    });
    if (!target) return reply.code(404).send({ success: false, error: "Not found" });

    await prisma.user.updateMany({
      where: { id, restaurantId, deletedAt: null },
      data:  { deletedAt: new Date() },
    });

    await audit({
      restaurantId, userId: sub, action: "user.delete", entityType: "user",
      entityId: id, before: target,
    });

    return reply.send({ success: true });
  });

  // GET /admin/devices — registered devices
  app.get("/devices", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const devices = await prisma.device.findMany({
      where:   { restaurantId, deletedAt: null },
      orderBy: { lastSeenAt: "desc" },
    });
    return reply.send({ success: true, data: devices });
  });

  // GET /admin/reports/export — CSV export of daily sales
  app.get("/reports/export", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const query = req.query as Record<string, string>;
    const settings = await restaurantSettings(restaurantId);
    const dateKey = resolveDateKey(query.date, settings.timezone);
    const { start, end } = dayRange(dateKey, settings.timezone);

    const orders = await prisma.order.findMany({
      where: {
        restaurantId,
        status: "COMPLETED",
        paidAt: { gte: start, lte: end },
        deletedAt: null,
      },
      include: {
        table: true,
        items: { where: { deletedAt: null } },
      },
      orderBy: { paidAt: "asc" },
    });

    const timeFmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: settings.timezone, hour12: false,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });

    const headers = [
      "Order ID", "Invoice", "Paid At", "Table", "Status", "Payment",
      `Subtotal ${settings.currency}`, `Discount ${settings.currency}`,
      `Tax ${settings.currency}`, `Total ${settings.currency}`,
      `Refunded ${settings.currency}`, `Net ${settings.currency}`, "Items",
    ];
    const rows = orders.map(o => [
      o.id,
      o.invoiceNumber ?? "",
      o.paidAt ? timeFmt.format(o.paidAt) : "",
      o.table?.label ?? "N/A",
      o.status,
      o.paymentMethod ?? "",
      (o.subtotalCents / 100).toFixed(2),
      (o.discountCents / 100).toFixed(2),
      (o.taxCents / 100).toFixed(2),
      (o.totalCents / 100).toFixed(2),
      (o.refundedCents / 100).toFixed(2),
      ((o.totalCents - o.refundedCents) / 100).toFixed(2),
      o.items.map(i => `${i.quantity}x ${i.productName || i.productId}`).join("; "),
    ]);

    const csvData = toCsv(headers, rows);
    reply.header("Content-Type", "text/csv; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="sales_report_${dateKey}.csv"`);
    return reply.send(csvData);
  });

  // GET /admin/reports/daily — daily sales totals in the restaurant timezone
  app.get("/reports/daily", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const query = req.query as Record<string, string>;
    const settings = await restaurantSettings(restaurantId);
    const dateKey = resolveDateKey(query.date, settings.timezone);
    const { start, end } = dayRange(dateKey, settings.timezone);

    const result = await prisma.order.aggregate({
      where: {
        restaurantId,
        status:    "COMPLETED",
        paidAt:    { gte: start, lte: end },
        deletedAt: null,
      },
      _sum:   {
        totalCents: true, taxCents: true, subtotalCents: true,
        discountCents: true, refundedCents: true,
      },
      _count: { id: true },
    });

    const byMethodRows = await prisma.order.groupBy({
      by: ["paymentMethod"],
      where: {
        restaurantId,
        status:    "COMPLETED",
        paidAt:    { gte: start, lte: end },
        deletedAt: null,
      },
      _sum:   { totalCents: true, refundedCents: true },
      _count: { id: true },
    });

    const grossCents    = result._sum.totalCents ?? 0;
    const refundedCents = result._sum.refundedCents ?? 0;

    return reply.send({
      success: true,
      data: {
        date:          dateKey,
        currency:      settings.currency,
        orderCount:    result._count.id,
        subtotalCents: result._sum.subtotalCents ?? 0,
        discountCents: result._sum.discountCents ?? 0,
        taxCents:      result._sum.taxCents ?? 0,
        totalCents:    grossCents,
        refundedCents,
        netCents:      grossCents - refundedCents,
        byMethod: byMethodRows.map(row => ({
          method:        row.paymentMethod ?? "UNKNOWN",
          orderCount:    row._count.id,
          totalCents:    row._sum.totalCents ?? 0,
          refundedCents: row._sum.refundedCents ?? 0,
        })),
      },
    });
  });

  // GET /admin/reports/dashboard — today + last 7 local days
  app.get("/reports/dashboard", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const settings = await restaurantSettings(restaurantId);

    const todayKey = dateKeyInTimeZone(new Date(), settings.timezone);
    const today = dayRange(todayKey, settings.timezone);
    const week = recentDayRanges(todayKey, 7, settings.timezone);
    const weekStart = week[0]!.start;
    const weekEnd = week[week.length - 1]!.end;

    const [todayStats, activeOrders, weekOrders, todayOrderItems] = await Promise.all([
      prisma.order.aggregate({
        where: {
          restaurantId, status: "COMPLETED",
          paidAt: { gte: today.start, lte: today.end }, deletedAt: null,
        },
        _sum: { totalCents: true, refundedCents: true },
        _count: { id: true },
      }),
      prisma.order.count({
        where: {
          restaurantId,
          status: { in: ["OPEN", "SENT_TO_KITCHEN", "READY", "DELIVERED"] },
          deletedAt: null,
        },
      }),
      prisma.order.findMany({
        where: {
          restaurantId, status: "COMPLETED",
          paidAt: { gte: weekStart, lte: weekEnd }, deletedAt: null,
        },
        select: { paidAt: true, totalCents: true, refundedCents: true },
      }),
      prisma.orderItem.findMany({
        where: {
          order: {
            restaurantId, status: "COMPLETED",
            paidAt: { gte: today.start, lte: today.end }, deletedAt: null,
          },
          deletedAt: null,
        },
        select: {
          productId: true, quantity: true, unitPriceCents: true, productName: true,
        },
      }),
    ]);

    const revenue = (todayStats._sum.totalCents ?? 0) - (todayStats._sum.refundedCents ?? 0);
    const orderCount = todayStats._count.id;
    const averageOrderValue = orderCount > 0 ? Math.floor(revenue / orderCount) : 0;

    const trendMap = new Map<string, number>(week.map(r => [r.dateKey, 0]));
    for (const order of weekOrders) {
      if (!order.paidAt) continue;
      const key = dateKeyInTimeZone(order.paidAt, settings.timezone);
      if (trendMap.has(key)) {
        trendMap.set(key, trendMap.get(key)! + order.totalCents - order.refundedCents);
      }
    }

    const itemCounts = new Map<string, { name: string; qty: number; revenue: number }>();
    for (const item of todayOrderItems) {
      if (!itemCounts.has(item.productId)) {
        itemCounts.set(item.productId, {
          name: item.productName || item.productId, qty: 0, revenue: 0,
        });
      }
      const entry = itemCounts.get(item.productId)!;
      entry.qty += item.quantity;
      entry.revenue += item.quantity * item.unitPriceCents;
    }
    const topItems = Array.from(itemCounts.values())
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 5);

    return reply.send({
      success: true,
      data: {
        currency: settings.currency,
        today: { revenue, orderCount, averageOrderValue, activeOrders },
        trend: week.map(r => ({ date: r.dateKey, total: trendMap.get(r.dateKey) ?? 0 })),
        topItems,
      },
    });
  });
}
