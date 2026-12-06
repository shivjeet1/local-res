// src/routes/menu.ts
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../prisma/client.js";
import { requireAuth, requireRole } from "../auth/auth.service.js";
import { createId } from "@paralleldrive/cuid2";
import { audit } from "../audit.js";
import { HttpError } from "../lib/http-error.js";

import { CreateProductSchema, CreateCategorySchema } from "@local-res/shared";

export async function menuRoutes(app: FastifyInstance) {
  // GET /menu — all staff can read
  app.get("/", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const [categories, products] = await Promise.all([
      prisma.category.findMany({
        where:   { restaurantId, deletedAt: null },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.product.findMany({
        where:   { restaurantId, deletedAt: null },
        orderBy: { name: "asc" },
      }),
    ]);
    return reply.send({ success: true, data: { categories, products } });
  });

  // GET /tables — restaurant seating, all staff can read
  app.get("/tables", { preHandler: requireAuth }, async (req, reply) => {
    const { restaurantId } = req.jwtPayload!;
    const tables = await prisma.restaurantTable.findMany({
      where:   { restaurantId, deletedAt: null },
      orderBy: { label: "asc" },
    });
    return reply.send({ success: true, data: tables });
  });

  // POST /menu/categories — ADMIN only
  app.post("/categories", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const body = CreateCategorySchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { restaurantId, sub: userId } = req.jwtPayload!;
    const category = await prisma.category.create({
      data: { id: createId(), restaurantId, ...body.data },
    });
    await audit({
      restaurantId, userId, action: "category.create", entityType: "category",
      entityId: category.id, after: { name: category.name },
    });
    return reply.code(201).send({ success: true, data: category });
  });

  // POST /menu/products — ADMIN only
  app.post("/products", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const body = CreateProductSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const { restaurantId, sub: userId } = req.jwtPayload!;
    const { name, priceCents, taxRatePct, categoryId, description, imageUrl } = body.data;

    if (categoryId) {
      const category = await prisma.category.findFirst({
        where: { id: categoryId, restaurantId, deletedAt: null },
        select: { id: true },
      });
      if (!category) throw new HttpError(400, "Invalid category");
    }

    const product = await prisma.product.create({
      data: {
        id: createId(),
        restaurantId,
        name,
        priceCents,
        taxRatePct,
        categoryId:  categoryId ?? null,
        description: description ?? null,
        imageUrl:    imageUrl ?? null,
      },
    });

    await audit({
      restaurantId, userId, action: "product.create", entityType: "product",
      entityId: product.id, after: { name, priceCents, taxRatePct, categoryId },
    });

    return reply.code(201).send({ success: true, data: product });
  });

  // PATCH /menu/products/:id — ADMIN only (incl. availability / 86 toggle)
  app.patch("/products/:id", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;
    const body = CreateProductSchema.partial().extend({
      isAvailable: z.boolean().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ success: false, error: body.error.flatten() });

    const existing = await prisma.product.findFirst({
      where: { id, restaurantId, deletedAt: null },
    });
    if (!existing) return reply.code(404).send({ success: false, error: "Not found" });

    if (body.data.categoryId) {
      const category = await prisma.category.findFirst({
        where: { id: body.data.categoryId, restaurantId, deletedAt: null },
        select: { id: true },
      });
      if (!category) throw new HttpError(400, "Invalid category");
    }

    const updateData = Object.fromEntries(
      Object.entries(body.data).filter(([, v]) => v !== undefined),
    );

    await prisma.product.update({
      where: { id },
      data: { ...updateData, updatedAt: new Date() },
    });

    await audit({
      restaurantId, userId, action: "product.update", entityType: "product",
      entityId: id, before: { name: existing.name, priceCents: existing.priceCents }, after: updateData,
    });

    return reply.send({ success: true });
  });

  // DELETE /menu/products/:id — soft delete, ADMIN only
  app.delete("/products/:id", { preHandler: requireRole("ADMIN") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { restaurantId, sub: userId } = req.jwtPayload!;

    const existing = await prisma.product.findFirst({
      where: { id, restaurantId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!existing) return reply.code(404).send({ success: false, error: "Not found" });

    await prisma.product.update({
      where: { id },
      data: { deletedAt: new Date(), updatedAt: new Date() },
    });

    await audit({
      restaurantId, userId, action: "product.delete", entityType: "product",
      entityId: id, before: existing,
    });

    return reply.send({ success: true });
  });
}
