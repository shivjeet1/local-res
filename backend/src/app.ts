// src/app.ts
import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { pathToFileURL } from "node:url";
import { authRoutes }     from "./routes/auth.js";
import { menuRoutes }     from "./routes/menu.js";
import { orderRoutes }    from "./routes/orders.js";
import { syncRoutes }     from "./routes/sync.js";
import { adminRoutes }    from "./routes/admin.js";
import { rpcRoutes }      from "./routes/rpc.js";
import { shiftRoutes }    from "./routes/shifts.js";
import { realtimeRoutes } from "./routes/realtime.js";
import { getConfig, isOriginAllowed } from "./config.js";

export async function buildApp() {
  const config = getConfig(); // fail fast on missing/weak JWT_SECRET

  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    bodyLimit: 4 * 1024 * 1024, // sync batches can be large
  });

  // ── Plugins ──────────────────────────────────────────────────────────────

  await app.register(cors, {
    origin: (origin, cb) => {
      if (isOriginAllowed(origin)) cb(null, true);
      else cb(new Error("Origin not allowed"), false);
    },
    credentials: true,
  });

  await app.register(rateLimit, {
    max: 600,
    timeWindow: "1 minute",
  });

  await app.register(websocket);

  // ── Health ────────────────────────────────────────────────────────────────

  app.get("/health", async () => ({ status: "ok", ts: Date.now() }));

  // ── Routes ───────────────────────────────────────────────────────────────

  await app.register(authRoutes,  { prefix: "/auth" });
  await app.register(menuRoutes,  { prefix: "/menu" });
  await app.register(orderRoutes, { prefix: "/orders" });
  await app.register(syncRoutes,  { prefix: "/sync" });
  await app.register(adminRoutes, { prefix: "/admin" });
  await app.register(rpcRoutes,   { prefix: "/rpc" });
  await app.register(shiftRoutes, { prefix: "/shifts" });
  await app.register(realtimeRoutes);

  // ── Global error handler ─────────────────────────────────────────────────

  app.setErrorHandler((err, req, reply) => {
    const code = err.statusCode ?? 500;
    if (code >= 500) req.log.error(err);
    reply.code(code).send({
      success: false,
      error: code >= 500 ? "Internal server error" : err.message,
    });
  });

  return { app, config };
}

// ── Entry point ───────────────────────────────────────────────────────────

async function main() {
  const { app, config } = await buildApp();
  await app.listen({ port: config.port, host: "0.0.0.0" });
  console.log(`🔥 POS API running on :${config.port}`);

  // Cross-replica realtime fan-out. Optional: a single-replica/dev setup keeps
  // working even if the listener cannot be established.
  try {
    const { startRealtimeBridge } = await import("./realtime.js");
    await startRealtimeBridge();
  } catch (err) {
    app.log.warn({ err }, "realtime bridge unavailable; local-only broadcasts");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
