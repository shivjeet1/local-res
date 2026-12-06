// src/routes/auth.ts
import { FastifyInstance } from "fastify";
import { z } from "zod";
import { loginUser, refreshToken, requireAuth, signWsTicket } from "../auth/auth.service.js";

const LoginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(8),
});

export async function authRoutes(app: FastifyInstance) {
  // POST /auth/login — strict per-route limit: bcrypt is expensive and this is
  // the primary credential-guessing surface.
  app.post("/login", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const body = LoginSchema.safeParse(req.body);
    if (!body.success) {
      return reply.code(400).send({ success: false, error: body.error.flatten() });
    }
    const result = await loginUser(body.data.email, body.data.password);
    return reply.send({ success: true, data: result });
  });

  // POST /auth/refresh — re-issue a token after checking the user still exists
  // and still has the same role. Requires a currently-valid token.
  app.post("/refresh", { preHandler: requireAuth }, async (req, reply) => {
    const token = await refreshToken(req.jwtPayload!.sub);
    return reply.send({ success: true, data: { token } });
  });

  // POST /auth/ws-ticket — short-lived, single-purpose credential for the
  // WebSocket handshake. Avoids putting the session JWT in a query string.
  app.post("/ws-ticket", { preHandler: requireAuth }, async (req, reply) => {
    const ticket = signWsTicket(req.jwtPayload!);
    return reply.send({ success: true, data: { ticket, expiresIn: 60 } });
  });
}
