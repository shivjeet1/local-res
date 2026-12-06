// src/auth/auth.service.ts
import { FastifyRequest, FastifyReply } from "fastify";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { prisma } from "../prisma/client.js";
import { getConfig } from "../config.js";
import { HttpError, unauthorized } from "../lib/http-error.js";

export type UserRole = "ADMIN" | "STAFF" | "KITCHEN";

export type JwtPayload = {
  sub:          string;   // userId
  restaurantId: string;
  role:         UserRole;
  deviceId?:    string;
};

const JWT_EXPIRES = "7d";
const JWT_ISSUER  = "local-res";

// ── Token ──────────────────────────────────────────────────────────────────

export function signToken(payload: JwtPayload): string {
  // Never pass an existing exp/iat back into jwt.sign(): it conflicts with
  // expiresIn and jsonwebtoken throws.
  return jwt.sign(
    {
      sub:          payload.sub,
      restaurantId: payload.restaurantId,
      role:         payload.role,
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
    },
    getConfig().jwtSecret,
    { expiresIn: JWT_EXPIRES, issuer: JWT_ISSUER },
  );
}

export function verifyToken(token: string): JwtPayload {
  return jwt.verify(token, getConfig().jwtSecret, {
    issuer: JWT_ISSUER,
  }) as JwtPayload;
}

// WebSocket handshakes cannot set an Authorization header, and putting the
// long-lived session JWT in a URL leaks it into proxy/access logs and browser
// history. The client instead exchanges its session for a single-use, 60s
// ticket which is only valid for the realtime channel (audience "ws").
const WS_AUDIENCE = "local-res-ws";

export function signWsTicket(payload: JwtPayload): string {
  return jwt.sign(
    {
      sub:          payload.sub,
      restaurantId: payload.restaurantId,
      role:         payload.role,
      typ:          "ws",
      ...(payload.deviceId ? { deviceId: payload.deviceId } : {}),
    },
    getConfig().jwtSecret,
    { expiresIn: "60s", issuer: JWT_ISSUER, audience: WS_AUDIENCE },
  );
}

export function verifyWsTicket(token: string): JwtPayload {
  const payload = jwt.verify(token, getConfig().jwtSecret, {
    issuer: JWT_ISSUER, audience: WS_AUDIENCE,
  }) as JwtPayload & { typ?: string };
  if (payload.typ !== "ws") throw unauthorized("Not a realtime ticket");
  return payload;
}

// ── Login / refresh ────────────────────────────────────────────────────────

export async function loginUser(email: string, password: string) {
  // Email is unique per restaurant, so the same address may exist in more
  // than one tenant. Compare against every candidate and require exactly one
  // password match; an ambiguous match is rejected rather than guessing.
  const candidates = await prisma.user.findMany({
    where: { email: email.toLowerCase().trim(), deletedAt: null },
    select: {
      id: true, restaurantId: true, name: true,
      email: true, role: true, passwordHash: true,
    },
  });

  const matches = [];
  for (const candidate of candidates) {
    if (await bcrypt.compare(password, candidate.passwordHash)) {
      matches.push(candidate);
    }
  }
  if (matches.length !== 1) throw unauthorized();
  const user = matches[0]!;

  const { passwordHash, ...safeUser } = user;
  const token = signToken({
    sub:          user.id,
    restaurantId: user.restaurantId,
    role:         user.role,
  });

  return { user: safeUser, token };
}

export async function refreshToken(userId: string) {
  const user = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { id: true, restaurantId: true, role: true },
  });
  if (!user) throw unauthorized("User no longer active");

  return signToken({
    sub:          user.id,
    restaurantId: user.restaurantId,
    role:         user.role,
  });
}

// ── Fastify preHandler guards ──────────────────────────────────────────────

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return reply.code(401).send({ success: false, error: "Missing token" });
  }

  let payload: JwtPayload;
  try {
    payload = verifyToken(header.slice(7));
  } catch {
    return reply.code(401).send({ success: false, error: "Invalid or expired token" });
  }

  // Re-check the user on every request so deleted users and role changes take
  // effect immediately instead of waiting for the 7-day token to expire.
  const user = await prisma.user.findFirst({
    where: { id: payload.sub, restaurantId: payload.restaurantId, deletedAt: null },
    select: { id: true, restaurantId: true, role: true },
  });
  if (!user) {
    return reply.code(401).send({ success: false, error: "User no longer active" });
  }

  req.jwtPayload = {
    sub:          user.id,
    restaurantId: user.restaurantId,
    role:         user.role,
    deviceId:     payload.deviceId,
  };
}

export function requireRole(...roles: UserRole[]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await requireAuth(req, reply);
    if (reply.sent) return;
    if (!roles.includes(req.jwtPayload!.role)) {
      return reply.code(403).send({ success: false, error: "Forbidden" });
    }
  };
}

export function isHttpError(err: unknown): err is HttpError {
  return err instanceof HttpError;
}

// Augment Fastify types
declare module "fastify" {
  interface FastifyRequest {
    jwtPayload?: JwtPayload;
  }
}
