// src/realtime.ts
//
// A tiny notify-only push channel. Sockets never carry order data; they only
// tell each device "something changed for your restaurant, pull now".
//
// Fan-out uses Postgres LISTEN/NOTIFY so it works with multiple backend
// replicas. A single process also keeps a local client map, so the common
// single-replica case does not depend on the bridge being up.

import type { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

export type RealtimeEventType = "order" | "order_ready" | "menu";

export interface RealtimeMessage {
  type:          RealtimeEventType;
  restaurantId:  string;
  originDeviceId?: string;
  originNode:    string;
  ts:            number;
}

interface ConnectedClient {
  socket:   WebSocket;
  deviceId: string;
}

const NODE_ID = randomUUID();
const CHANNEL = "pos_realtime";

const restaurantClients = new Map<string, Set<ConnectedClient>>();

export function registerClient(
  restaurantId: string,
  deviceId: string,
  socket: WebSocket,
): () => void {
  const client: ConnectedClient = { socket, deviceId };
  if (!restaurantClients.has(restaurantId)) {
    restaurantClients.set(restaurantId, new Set());
  }
  restaurantClients.get(restaurantId)!.add(client);

  return () => {
    const set = restaurantClients.get(restaurantId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) restaurantClients.delete(restaurantId);
  };
}

function broadcastLocal(message: RealtimeMessage): number {
  const set = restaurantClients.get(message.restaurantId);
  if (!set || set.size === 0) return 0;

  const payload = JSON.stringify(message);
  let sent = 0;
  for (const client of set) {
    if (client.socket.readyState === 1) {
      client.socket.send(payload);
      sent++;
    }
  }
  return sent;
}

let notifyClient: Client | null = null;
let bridgeClient: Client | null = null;
let bridgeStarted = false;

function databaseUrl(): string | null {
  const raw = process.env.DATABASE_URL;
  if (!raw) return null;
  // pg does not understand Prisma's ?schema=public parameter.
  return raw.split("?")[0] ?? raw;
}

/**
 * Notify every connected device for a restaurant that something changed.
 * Safe to call even if no devices are connected (no-op).
 */
export function broadcastToRestaurant(
  restaurantId: string,
  type: RealtimeEventType,
  originDeviceId?: string,
): number {
  const message: RealtimeMessage = {
    type,
    restaurantId,
    originDeviceId,
    originNode: NODE_ID,
    ts: Date.now(),
  };

  const local = broadcastLocal(message);

  if (notifyClient) {
    notifyClient
      .query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify(message)])
      .catch(() => { /* local delivery already happened */ });
  }

  return local;
}

/**
 * Start listening for events from other backend replicas. Optional: failure
 * logs and leaves local-only delivery intact.
 */
export async function startRealtimeBridge(): Promise<void> {
  if (bridgeStarted) return;
  const url = databaseUrl();
  if (!url) return;
  bridgeStarted = true;

  const connect = async () => {
    const client = new Client({ connectionString: url });
    client.on("error", () => {
      client.end().catch(() => {});
      bridgeClient = null;
      setTimeout(connect, 2_000).unref?.();
    });
    client.on("notification", (msg) => {
      if (!msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload) as RealtimeMessage;
        if (parsed.originNode === NODE_ID) return; // already delivered locally
        if (parsed.restaurantId) broadcastLocal(parsed);
      } catch {
        // Ignore malformed notifications.
      }
    });
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    bridgeClient = client;
  };

  try {
    await connect();
    notifyClient = bridgeClient;
  } catch (err) {
    bridgeStarted = false;
    throw err;
  }
}

/** Test/debug helper — number of connections currently tracked for a restaurant. */
export function connectionCount(restaurantId: string): number {
  return restaurantClients.get(restaurantId)?.size ?? 0;
}

/** Test/debug helper — clears all tracked connections. Used by test teardown. */
export function _resetForTests(): void {
  restaurantClients.clear();
}
