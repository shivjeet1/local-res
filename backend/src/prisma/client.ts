// src/prisma/client.ts
//
// Prisma is deliberately explicit: every query must include restaurantId and
// deletedAt where relevant. An AsyncLocalStorage extension was removed because
// `enterWith()` leaked tenant ids between concurrent requests and the old
// soft-delete query extension could not actually change the operation.
//
// Keep the unscoped client for the few trusted, system-level call sites (sync).
import { PrismaClient } from "@prisma/client";
import { AsyncLocalStorage } from "node:async_hooks";

declare global {
  // Prevent multiple instances in dev hot-reload
  var __prisma: PrismaClient | undefined;
}

/** Retained for call sites that explicitly want tenant-aware helpers. */
export const tenantContext = new AsyncLocalStorage<{ restaurantId?: string }>();

export const unscopedPrisma = globalThis.__prisma ?? new PrismaClient({
  log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
});

if (process.env.NODE_ENV !== "production") globalThis.__prisma = unscopedPrisma;

/** Normal client. Scoping is enforced by explicit filters in repositories. */
export const prisma = unscopedPrisma;
