// src/routes/sync.ts
//
// Sync protocol v2.
//
// Push:  device POSTs dirty rows (camelCase, epoch ms). Server forces tenant
//        ownership, resolves LWW conflicts, returns canonical rows to apply.
// Pull:  device GETs per-entity keyset pages `(updatedAt, id)` with `hasMore`.
//        Cursors advance only after the device commits a page.
// Bootstrap: first-run import of users/menu/tables/open orders.

import { FastifyInstance } from "fastify";
import { prisma } from "../prisma/client.js";
import { requireAuth } from "../auth/auth.service.js";
import { broadcastToRestaurant } from "../realtime.js";
import { audit } from "../audit.js";
import { HttpError } from "../lib/http-error.js";
import { assertTransition, computeTotals, formatInvoiceNumber, assertTender } from "../domain/orders.js";
import type { JwtPayload } from "../auth/auth.service.js";
import {
  PushSchema, CursorsSchema, ENTITIES, type Entity,
} from "../sync/contract.js";

// ── Wire schemas ────────────────────────────────────────────────────────────
// Kept in ../sync/contract.ts so tests and other tooling can import them
// without pulling in Prisma/auth configuration.

// ── Serialization (Prisma Date -> epoch ms) ─────────────────────────────────

type Row = Record<string, any>;
const ms = (d: Date | null | undefined): number | null => d ? d.getTime() : null;

const userOut = (u: Row) => ({
  id: u.id, restaurantId: u.restaurantId, name: u.name, email: u.email,
  role: u.role, createdAt: ms(u.createdAt), updatedAt: ms(u.updatedAt),
  deletedAt: ms(u.deletedAt),
});
const userBootstrapOut = (u: Row) => ({ ...userOut(u), passwordHash: u.passwordHash });
const categoryOut = (c: Row) => ({
  id: c.id, restaurantId: c.restaurantId, name: c.name, sortOrder: c.sortOrder,
  createdAt: ms(c.createdAt), updatedAt: ms(c.updatedAt), deletedAt: ms(c.deletedAt),
});
const productOut = (p: Row) => ({
  id: p.id, restaurantId: p.restaurantId, categoryId: p.categoryId, name: p.name,
  description: p.description, priceCents: p.priceCents, taxRatePct: p.taxRatePct,
  isAvailable: p.isAvailable, imageUrl: p.imageUrl,
  createdAt: ms(p.createdAt), updatedAt: ms(p.updatedAt), deletedAt: ms(p.deletedAt),
});
const tableOut = (t: Row) => ({
  id: t.id, restaurantId: t.restaurantId, label: t.label, capacity: t.capacity,
  createdAt: ms(t.createdAt), updatedAt: ms(t.updatedAt), deletedAt: ms(t.deletedAt),
});
const orderOut = (o: Row) => ({
  id: o.id, restaurantId: o.restaurantId, tableId: o.tableId, userId: o.userId,
  deviceId: o.deviceId, status: o.status, notes: o.notes, applyGst: o.applyGst,
  subtotalCents: o.subtotalCents, taxCents: o.taxCents, totalCents: o.totalCents,
  discountCents: o.discountCents ?? 0, discountReason: o.discountReason ?? null,
  paymentMethod: o.paymentMethod ?? null, tenderedCents: o.tenderedCents ?? null,
  changeCents: o.changeCents ?? null, invoiceNumber: o.invoiceNumber ?? null,
  refundedCents: o.refundedCents ?? 0, refundedAt: ms(o.refundedAt),
  refundReason: o.refundReason ?? null, parentOrderId: o.parentOrderId ?? null,
  paidAt: ms(o.paidAt), createdAt: ms(o.createdAt), updatedAt: ms(o.updatedAt),
  deletedAt: ms(o.deletedAt),
});
const itemOut = (i: Row) => ({
  id: i.id, restaurantId: i.restaurantId, orderId: i.orderId, productId: i.productId,
  deviceId: i.deviceId, quantity: i.quantity, unitPriceCents: i.unitPriceCents,
  productName: i.productName ?? "", taxRatePct: i.taxRatePct ?? 0, notes: i.notes,
  createdAt: ms(i.createdAt), updatedAt: ms(i.updatedAt), deletedAt: ms(i.deletedAt),
});

// Device clocks are not trustworthy. A timestamp in the future would poison
// the global `(updatedAt, id)` pull cursor (every later server write would
// sort before it), so clamp all client timestamps to server time.
const clampDate = (value: number | null) =>
  value === null ? null : new Date(Math.min(value, Date.now()));

function emptyEntityMap<T>(make: () => T): Record<Entity, T> {
  return {
    users: make(), categories: make(), products: make(),
    tables: make(), orders: make(), orderItems: make(),
  };
}

// ── Pull paging ─────────────────────────────────────────────────────────────

interface Cursor { updatedAt: number; id: string }

async function page(
  model: any,
  restaurantId: string,
  cursor: Cursor,
  limit: number,
): Promise<{ rows: Row[]; next: Cursor & { hasMore: boolean } }> {
  const rows: Row[] = await model.findMany({
    where: {
      restaurantId,
      OR: [
        { updatedAt: { gt: new Date(cursor.updatedAt) } },
        {
          AND: [
            { updatedAt: new Date(cursor.updatedAt) },
            { id: { gt: cursor.id } },
          ],
        },
      ],
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: limit + 1,
  });

  const hasMore = rows.length > limit;
  const included = hasMore ? rows.slice(0, limit) : rows;
  const last = included[included.length - 1];
  return {
    rows: included,
    next: last
      ? { updatedAt: last.updatedAt.getTime(), id: last.id, hasMore }
      : { ...cursor, hasMore: false },
  };
}

// ── Push helpers ────────────────────────────────────────────────────────────

interface Rejection { entity: Entity; id: string; reason: string }

async function ownsTable(restaurantId: string, tableId: string): Promise<boolean> {
  return Boolean(await prisma.restaurantTable.findFirst({
    where: { id: tableId, restaurantId, deletedAt: null }, select: { id: true },
  }));
}
async function ownsUser(restaurantId: string, userId: string): Promise<boolean> {
  return Boolean(await prisma.user.findFirst({
    where: { id: userId, restaurantId, deletedAt: null }, select: { id: true },
  }));
}
async function ownsProduct(restaurantId: string, productId: string): Promise<boolean> {
  return Boolean(await prisma.product.findFirst({
    where: { id: productId, restaurantId, deletedAt: null }, select: { id: true },
  }));
}
async function ownsCategory(restaurantId: string, categoryId: string): Promise<boolean> {
  return Boolean(await prisma.category.findFirst({
    where: { id: categoryId, restaurantId, deletedAt: null }, select: { id: true },
  }));
}

async function recalcOrder(orderId: string, restaurantId: string): Promise<Row | null> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, restaurantId },
  });
  if (!order) return null;

  const items = await prisma.orderItem.findMany({
    where: { orderId, restaurantId, deletedAt: null },
    select: { quantity: true, unitPriceCents: true, taxRatePct: true },
  });

  const totals = computeTotals(items, {
    applyGst:      order.applyGst,
    discountCents: order.discountCents,
  });

  // Timestamps are bumped so both directions of a conflict converge: the
  // canonical totals always sort after the device row that triggered them.
  const nextUpdatedAt = new Date(Math.max(Date.now(), order.updatedAt.getTime() + 1));

  return prisma.$transaction(async (tx) => {
    let invoiceNumber = order.invoiceNumber;
    let tenderedCents = order.tenderedCents;
    let changeCents   = order.changeCents;

    if (order.status === "COMPLETED") {
      tenderedCents ??= totals.totalCents;
      changeCents = assertTender(
        (order.paymentMethod as "CASH" | "CARD" | "UPI" | null) ?? "CASH",
        totals.totalCents,
        tenderedCents,
      );

      // Invoice numbers are always issued by the server. A device that went
      // offline gets a provisional receipt, then pulls the canonical number.
      if (!invoiceNumber) {
        const rows = await tx.$queryRaw<Array<{ invoice_seq: number }>>`
          UPDATE restaurants
          SET invoice_seq = invoice_seq + 1
          WHERE id = ${restaurantId}
          RETURNING invoice_seq`;
        const candidate = formatInvoiceNumber(Number(rows[0]?.invoice_seq ?? 0));
        const claimed = await tx.order.updateMany({
          where: { id: orderId, restaurantId, invoiceNumber: null },
          data:  { invoiceNumber: candidate },
        });
        if (claimed.count > 0) {
          invoiceNumber = candidate;
        } else {
          const fresh = await tx.order.findFirst({
            where: { id: orderId, restaurantId },
            select: { invoiceNumber: true },
          });
          invoiceNumber = fresh?.invoiceNumber ?? candidate;
        }
      }
    }

    return tx.order.update({
      where: { id: orderId },
      data: {
        subtotalCents: totals.subtotalCents,
        taxCents:      totals.taxCents,
        totalCents:    totals.totalCents,
        discountCents: totals.discountCents,
        ...(order.status === "COMPLETED"
          ? { tenderedCents, changeCents, invoiceNumber }
          : {}),
        updatedAt:     nextUpdatedAt,
        syncedAt:      new Date(),
      },
    });
  });
}

// ── Routes ──────────────────────────────────────────────────────────────────

export async function syncRoutes(app: FastifyInstance) {

  app.post("/push", { preHandler: requireAuth }, async (req, reply) => {
    const parsed = PushSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ success: false, error: parsed.error.flatten() });
    }

    const { restaurantId, role, sub: userId } = req.jwtPayload!;
    const body = parsed.data;

    if (body.restaurantId && body.restaurantId !== restaurantId) {
      return reply.code(403).send({ success: false, error: "Restaurant mismatch" });
    }

    const synced = emptyEntityMap<string[]>(() => []);
    const updates = emptyEntityMap<Row[]>(() => []);
    const rejected: Rejection[] = [];
    const touchedOrders = new Set<string>();
    const createdOrders = new Set<string>();

    const reject = (entity: Entity, id: string, reason: unknown) => {
      rejected.push({ entity, id, reason: reason instanceof Error ? reason.message : String(reason) });
    };

    // ── Products ────────────────────────────────────────────────────────────
    for (const row of body.products) {
      try {
        // Menu/price changes are admin-only; STAFF sells, KITCHEN cooks.
        if (role !== "ADMIN") throw new Error("Only admins can push menu changes");
        if (row.categoryId && !(await ownsCategory(restaurantId, row.categoryId))) {
          throw new Error("Category does not belong to this restaurant");
        }
        const existing = await prisma.product.findFirst({
          where: { id: row.id, restaurantId },
        });
        if (existing && row.updatedAt <= existing.updatedAt.getTime()) {
          updates.products.push(productOut(existing));
          continue;
        }
        const data = {
          categoryId:   row.categoryId,
          name:         row.name,
          description:  row.description,
          priceCents:   row.priceCents,
          taxRatePct:   row.taxRatePct,
          isAvailable:  row.isAvailable,
          imageUrl:     row.imageUrl,
          updatedAt:    clampDate(row.updatedAt)!,
          deletedAt:    clampDate(row.deletedAt),
        };
        const saved = existing
          ? await prisma.product.update({ where: { id: existing.id }, data })
          : await prisma.product.create({
              data: {
                id: row.id, restaurantId,
                createdAt: clampDate(row.createdAt)!, ...data,
              },
            });
        synced.products.push(saved.id);
        updates.products.push(productOut(saved));
        await audit({
          restaurantId, userId, action: existing ? "sync.product.update" : "sync.product.create",
          entityType: "product", entityId: saved.id,
          after: { name: saved.name, priceCents: saved.priceCents },
        });
      } catch (err) { reject("products", row.id, err); }
    }

    // ── Orders ──────────────────────────────────────────────────────────────
    for (const row of body.orders) {
      try {
        const existing = await prisma.order.findFirst({
          where: { id: row.id, restaurantId },
        });
        const frozen = Boolean(existing && existing.status !== "OPEN");

        // Validate only fields that will actually be written. A frozen order
        // may still point at a since-deleted table/user; those values are
        // preserved, not taken from the device.
        if (
          !frozen && row.tableId &&
          (!existing || row.tableId !== existing.tableId) &&
          !(await ownsTable(restaurantId, row.tableId))
        ) {
          throw new Error("Table does not belong to this restaurant");
        }

        if (!existing && role === "KITCHEN") {
          throw new Error("Kitchen users cannot create orders");
        }
        if (row.deletedAt !== null && row.status !== "VOIDED") {
          throw new Error("Deleted orders must have status VOIDED");
        }
        if (existing && existing.status !== row.status) {
          // Offline devices may not bypass the shared transition graph.
          assertTransition(role, existing.status, row.status);
        }
        if (existing && (existing.status === "COMPLETED" || existing.status === "VOIDED")) {
          if (existing.status !== row.status) {
            throw new Error(`Cannot reopen a ${existing.status} order`);
          }

          // Refunds are the one financial mutation allowed after completion.
          // They are admin-only, cumulative (never regress), cannot exceed the
          // bill, and require a reason for the audit trail.
          const alreadyRefunded = existing.refundedCents ?? 0;
          if (existing.status === "COMPLETED" && row.refundedCents > alreadyRefunded) {
            if (role !== "ADMIN") throw new Error("Only admins can refund an order");
            if (row.refundedCents > existing.totalCents) {
              throw new Error("Refund exceeds the order total");
            }
            if (!row.refundReason?.trim()) {
              throw new Error("A refund reason is required");
            }
            const refunded = await prisma.order.update({
              where: { id: existing.id },
              data: {
                refundedCents: row.refundedCents,
                refundedAt:    clampDate(row.refundedAt) ?? new Date(),
                refundReason:  row.refundReason,
                updatedAt:     new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)),
                syncedAt:      new Date(),
              },
            });
            await audit({
              restaurantId, userId, action: "order.refund", entityType: "order",
              entityId: existing.id,
              before: { refundedCents: alreadyRefunded },
              after: {
                refundedCents: refunded.refundedCents,
                reason: refunded.refundReason,
              },
            });
            updates.orders.push(orderOut(refunded));
            continue;
          }

          // Otherwise the financial record is immutable: return the canonical
          // row instead of accepting changed totals/notes from a device.
          updates.orders.push(orderOut(existing));
          continue;
        }
        if (existing && row.updatedAt <= existing.updatedAt.getTime()) {
          updates.orders.push(orderOut(existing));
          continue;
        }

        // A kitchen terminal may only report SENT -> READY. Any same-state
        // row is a stale/echo push and must not rewrite notes, table, GST,
        // or totals.
        if (role === "KITCHEN" && existing && existing.status === row.status) {
          updates.orders.push(orderOut(existing));
          continue;
        }
        // The status change itself is allowed, but a kitchen push must not
        // smuggle a GST edit alongside it; only ADMIN/STAFF own billing.
        if (role === "KITCHEN" && existing && existing.applyGst !== row.applyGst) {
          throw new Error("Kitchen users cannot change GST");
        }

        // Once an order leaves OPEN, notes, table, and device-computed totals
        // are frozen. The GST flag is deliberately NOT frozen: it is a
        // pre-payment billing decision, so an offline terminal may still switch
        // it after SEND. Canonical totals are always recomputed below from the
        // cloud line snapshots, so the device never supplies money.
        const orderUserId = existing
          ? existing.userId
          : ((await ownsUser(restaurantId, row.userId)) ? row.userId : userId);

        // Completion is the one transition that carries payment facts. The
        // invoice number and change are recomputed by recalcOrder, never taken
        // from the device.
        if (row.status === "COMPLETED" && !existing?.paymentMethod && !row.paymentMethod) {
          throw new Error("A completed order must include a payment method");
        }
        const completing = row.status === "COMPLETED" &&
          (!existing || existing.status !== "COMPLETED");

        // Splits create a brand new bill, so the parent must already exist in
        // this restaurant (the original bill is pushed in the same batch).
        if (!existing && row.parentOrderId) {
          const parent = await prisma.order.findFirst({
            where: { id: row.parentOrderId, restaurantId },
            select: { id: true },
          });
          if (!parent) throw new Error("Parent order does not belong to this restaurant");
        }

        // Completing an order must always stamp a payment time; reports use it.
        const paidAt = row.status === "COMPLETED"
          ? (frozen ? existing!.paidAt ?? new Date() : clampDate(row.paidAt) ?? new Date())
          : (frozen ? existing!.paidAt : clampDate(row.paidAt));

        const data = {
          tableId:       frozen ? existing!.tableId : row.tableId,
          userId:        orderUserId,
          deviceId:      body.deviceId,
          status:        row.status,
          notes:         frozen ? existing!.notes : row.notes,
          applyGst:      row.applyGst,
          subtotalCents: frozen ? existing!.subtotalCents : row.subtotalCents,
          taxCents:      frozen ? existing!.taxCents : row.taxCents,
          totalCents:    frozen ? existing!.totalCents : row.totalCents,
          discountCents:  frozen ? existing!.discountCents : row.discountCents,
          discountReason: frozen ? existing!.discountReason : row.discountReason,
          paymentMethod:  frozen && !completing
            ? existing!.paymentMethod
            : completing ? row.paymentMethod : existing?.paymentMethod ?? null,
          tenderedCents:  frozen && !completing
            ? existing!.tenderedCents
            : completing ? row.tenderedCents : existing?.tenderedCents ?? null,
          changeCents:    frozen ? existing!.changeCents : null, // recomputed server-side
          invoiceNumber:  existing?.invoiceNumber ?? null,       // server-issued only
          parentOrderId:  existing?.parentOrderId ?? row.parentOrderId,
          paidAt,
          updatedAt:     clampDate(row.updatedAt)!,
          deletedAt:     clampDate(row.deletedAt),
          syncedAt:      new Date(),
        };
        const saved = existing
          ? await prisma.order.update({
              where: { id: existing.id },
              data: {
                tableId: data.tableId, status: data.status, notes: data.notes,
                applyGst: data.applyGst, subtotalCents: data.subtotalCents,
                taxCents: data.taxCents, totalCents: data.totalCents,
                discountCents: data.discountCents, discountReason: data.discountReason,
                paymentMethod: data.paymentMethod, tenderedCents: data.tenderedCents,
                changeCents: data.changeCents, invoiceNumber: data.invoiceNumber,
                parentOrderId: data.parentOrderId,
                paidAt: data.paidAt, updatedAt: data.updatedAt,
                deletedAt: data.deletedAt, syncedAt: data.syncedAt,
              },
            })
          : await prisma.order.create({
              data: {
                id: row.id, restaurantId,
                createdAt: clampDate(row.createdAt)!, ...data,
              },
            });

        synced.orders.push(saved.id);
        touchedOrders.add(saved.id);
        if (!existing) createdOrders.add(saved.id);
        if (existing && existing.status !== saved.status) {
          await audit({
            restaurantId, userId, action: "sync.order.status", entityType: "order",
            entityId: saved.id, before: { status: existing.status }, after: { status: saved.status },
          });
        }
        if (existing && existing.applyGst !== saved.applyGst) {
          // Offline GST changes must be as traceable as online ones.
          await audit({
            restaurantId, userId, action: "sync.order.gst", entityType: "order",
            entityId: saved.id,
            before: { applyGst: existing.applyGst }, after: { applyGst: saved.applyGst },
          });
        }
      } catch (err) { reject("orders", row.id, err); }
    }

    // ── Order items ─────────────────────────────────────────────────────────
    for (const row of body.orderItems) {
      try {
        if (role === "KITCHEN") throw new Error("Kitchen users cannot push order items");
        const order = await prisma.order.findFirst({
          where: { id: row.orderId, restaurantId },
          select: { status: true, updatedAt: true, deletedAt: true },
        });
        if (!order) {
          throw new Error("Order does not belong to this restaurant");
        }
        // Once an order leaves OPEN (or is voided), only lines that predate the
        // transition may still arrive. This lets a terminal push "add item"
        // and "send to kitchen" in one batch without allowing post-send edits.
        if (order.deletedAt !== null || order.status === "VOIDED" || order.status === "COMPLETED") {
          if (!createdOrders.has(row.orderId)) {
            throw new Error(`Order is ${order.status}; its items are frozen`);
          }
        }
        if (
          (order.deletedAt !== null || order.status !== "OPEN") &&
          row.updatedAt > order.updatedAt.getTime()
        ) {
          throw new Error(`Order is ${order.status}; items can no longer be edited`);
        }
        const existing = await prisma.orderItem.findFirst({
          where: { id: row.id, restaurantId },
        });
        if (existing && row.updatedAt <= existing.updatedAt.getTime()) {
          updates.orderItems.push(itemOut(existing));
          continue;
        }

        // A split moves a line to a different OPEN bill. Both source and
        // target must be editable, and the source is recalculated below.
        const moving = Boolean(existing && existing.orderId !== row.orderId);
        if (moving) {
          const source = await prisma.order.findFirst({
            where: { id: existing!.orderId, restaurantId },
            select: { status: true, deletedAt: true },
          });
          if (!source || source.deletedAt !== null || source.status !== "OPEN") {
            throw new Error("Cannot move an item off a non-OPEN order");
          }
          touchedOrders.add(existing!.orderId);
        }

        // Only new lines need the live product. Existing lines keep their
        // historical snapshot, so editing a quantity still works after the
        // product is deleted or marked unavailable.
        const product = existing ? null : await prisma.product.findFirst({
          where: { id: row.productId, restaurantId, deletedAt: null },
        });
        if (!existing && !product) {
          throw new Error("Product does not belong to this restaurant");
        }

        // New lines take price/tax/name from the server's product record.
        // Existing lines keep their historical snapshot.
        const data = {
          quantity:       row.quantity,
          notes:          row.notes,
          ...(moving ? { orderId: row.orderId } : {}),
          updatedAt:      clampDate(row.updatedAt)!,
          deletedAt:      clampDate(row.deletedAt),
          syncedAt:       new Date(),
        };
        const saved = existing
          ? await prisma.orderItem.update({ where: { id: existing.id }, data })
          : await prisma.orderItem.create({
              data: {
                id: row.id, restaurantId,
                orderId: row.orderId, productId: row.productId,
                deviceId: body.deviceId,
                quantity: row.quantity,
                unitPriceCents: product!.priceCents,
                productName: product!.name,
                taxRatePct: product!.taxRatePct,
                notes: row.notes,
                createdAt: clampDate(row.createdAt)!,
                updatedAt: clampDate(row.updatedAt)!,
                deletedAt: clampDate(row.deletedAt),
                syncedAt: new Date(),
              },
            });
        synced.orderItems.push(saved.id);
        updates.orderItems.push(itemOut(saved));
        touchedOrders.add(row.orderId);
      } catch (err) { reject("orderItems", row.id, err); }
    }

    // ── Canonical totals ────────────────────────────────────────────────────
    for (const orderId of touchedOrders) {
      try {
        const canonical = await recalcOrder(orderId, restaurantId);
        if (canonical) updates.orders.push(orderOut(canonical));
      } catch (err) {
        reject("orders", orderId, err);
      }
    }

    // Device registry (scoped; never move a device to another tenant).
    const existingDevice = await prisma.device.findUnique({ where: { id: body.deviceId } });
    if (!existingDevice) {
      await prisma.device.create({
        data: {
          id: body.deviceId, restaurantId,
          label: body.deviceId, lastSeenAt: new Date(),
        },
      }).catch(() => {});
    } else if (existingDevice.restaurantId === restaurantId) {
      await prisma.device.update({
        where: { id: body.deviceId },
        data: { lastSeenAt: new Date() },
      }).catch(() => {});
    }

    if (synced.orders.length || synced.orderItems.length || synced.products.length) {
      broadcastToRestaurant(restaurantId, "order", body.deviceId);
    }

    return reply.send({
      success: true,
      data: {
        synced,
        updates,
        rejected,
        serverTs: Date.now(),
      },
    });
  });

  // GET /sync/pull?cursors=<json>&limit=500
  app.get("/pull", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const query = req.query as Record<string, string>;

    let rawCursors: unknown = {};
    if (query.cursors) {
      try { rawCursors = JSON.parse(query.cursors); }
      catch { return reply.code(400).send({ success: false, error: "Invalid cursors JSON" }); }
    }
    const parsedCursors = CursorsSchema.safeParse(rawCursors);
    if (!parsedCursors.success) {
      return reply.code(400).send({ success: false, error: parsedCursors.error.flatten() });
    }
    const limit = Math.min(Math.max(Number(query.limit ?? 500) || 500, 1), 1000);
    const cursors = parsedCursors.data;

    // Optional filter lets a device pull reference tables first (users/menu/
    // tables), then transactional rows, so SQLite foreign keys are always
    // satisfiable when a page is applied.
    const requested = query.entities
      ? new Set(query.entities.split(",").map((e) => e.trim()).filter(Boolean))
      : null;
    const wants = (entity: Entity) => requested === null || requested.has(entity);

    const cursorFor = (entity: Entity): Cursor =>
      cursors[entity] ?? { updatedAt: 0, id: "" };

    const emptyPage = (entity: Entity) => ({
      rows: [] as Row[],
      next: { ...cursorFor(entity), hasMore: false },
    });
    const pageFor = (entity: Entity, model: any) =>
      wants(entity) ? page(model, restaurantId, cursorFor(entity), limit) : Promise.resolve(emptyPage(entity));

    const [
      users, categories, products, tables, orders, orderItems,
    ] = await Promise.all([
      pageFor("users", prisma.user),
      pageFor("categories", prisma.category),
      pageFor("products", prisma.product),
      pageFor("tables", prisma.restaurantTable),
      pageFor("orders", prisma.order),
      pageFor("orderItems", prisma.orderItem),
    ]);

    return reply.send({
      success: true,
      data: {
        changes: {
          ...(wants("users")      ? { users:      users.rows.map(userOut) }      : {}),
          ...(wants("categories") ? { categories: categories.rows.map(categoryOut) } : {}),
          ...(wants("products")   ? { products:   products.rows.map(productOut) }   : {}),
          ...(wants("tables")     ? { tables:     tables.rows.map(tableOut) }       : {}),
          ...(wants("orders")     ? { orders:     orders.rows.map(orderOut) }       : {}),
          ...(wants("orderItems") ? { orderItems: orderItems.rows.map(itemOut) }    : {}),
        },
        next: {
          ...(wants("users")      ? { users:      users.next }      : {}),
          ...(wants("categories") ? { categories: categories.next } : {}),
          ...(wants("products")   ? { products:   products.next }   : {}),
          ...(wants("tables")     ? { tables:     tables.next }     : {}),
          ...(wants("orders")     ? { orders:     orders.next }     : {}),
          ...(wants("orderItems") ? { orderItems: orderItems.next } : {}),
        },
        serverTs: Date.now(),
      },
    });
  });

  // GET /sync/bootstrap — first-run import. ADMIN also receives password
  // hashes so a provisioned terminal can authenticate staff while offline.
  app.get("/bootstrap", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId, role } = req.jwtPayload!;

    const [restaurant, users, categories, products, tables, orders, orderItems] =
      await Promise.all([
        prisma.restaurant.findFirst({
          where: { id: restaurantId, deletedAt: null },
          select: { id: true, name: true, timezone: true, currency: true },
        }),
        // Reference rows include soft-deleted records: open orders/items can
        // still point at a deleted user, table, category, or product, and
        // SQLite foreign keys must be satisfiable when bootstrap is applied.
        prisma.user.findMany({ where: { restaurantId } }),
        prisma.category.findMany({ where: { restaurantId } }),
        prisma.product.findMany({ where: { restaurantId } }),
        prisma.restaurantTable.findMany({ where: { restaurantId } }),
        prisma.order.findMany({
          where: { restaurantId, deletedAt: null, status: { notIn: ["COMPLETED", "VOIDED"] } },
        }),
        prisma.orderItem.findMany({
          where: {
            restaurantId,
            deletedAt: null,
            order: { deletedAt: null, status: { notIn: ["COMPLETED", "VOIDED"] } },
          },
        }),
      ]);

    if (!restaurant) throw new HttpError(404, "Restaurant not found");

    return reply.send({
      success: true,
      data: {
        restaurant,
        users: users.map(u => role === "ADMIN" ? userBootstrapOut(u) : userOut(u)),
        categories: categories.map(categoryOut),
        products: products.map(productOut),
        tables: tables.map(tableOut),
        orders: orders.map(orderOut),
        orderItems: orderItems.map(itemOut),
        serverTs: Date.now(),
      },
    });
  });
}
