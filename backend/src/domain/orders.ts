// src/domain/orders.ts
//
// One order state machine used by the PATCH route, /rpc, and mirrored in the
// Tauri SQLite layer. Money that has been collected is never edited in place.

import { HttpError } from "../lib/http-error.js";

export const ORDER_STATUSES = [
  "OPEN",
  "SENT_TO_KITCHEN",
  "READY",
  "DELIVERED",
  "COMPLETED",
  "VOIDED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type Role = "ADMIN" | "STAFF" | "KITCHEN";

const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  OPEN: {
    SENT_TO_KITCHEN: ["ADMIN", "STAFF"],
    VOIDED: ["ADMIN"],
  },
  SENT_TO_KITCHEN: {
    READY: ["ADMIN", "KITCHEN"],
    VOIDED: ["ADMIN"],
  },
  READY: {
    DELIVERED: ["ADMIN", "STAFF"],
    COMPLETED: ["ADMIN", "STAFF"],
    VOIDED: ["ADMIN"],
  },
  DELIVERED: {
    COMPLETED: ["ADMIN", "STAFF"],
    VOIDED: ["ADMIN"],
  },
  COMPLETED: {},
  VOIDED: {},
};

export function assertTransition(role: Role, from: OrderStatus, to: OrderStatus): void {
  if (from === to) return;
  const allowedRoles = TRANSITIONS[from]?.[to];
  if (!allowedRoles) {
    throw new HttpError(409, `Invalid status transition ${from} -> ${to}`);
  }
  if (!allowedRoles.includes(role)) {
    throw new HttpError(403, `${role} cannot move an order ${from} -> ${to}`);
  }
}

/** Add/remove items, change GST, or repricing is only legal before SEND. */
export function assertOrderEditable(role: Role, status: OrderStatus): void {
  if (role === "KITCHEN") {
    throw new HttpError(403, "Kitchen users cannot modify orders");
  }
  if (status !== "OPEN") {
    throw new HttpError(409, `Order is ${status}; only OPEN orders can be edited`);
  }
}

export function canTransition(role: Role, from: OrderStatus, to: OrderStatus): boolean {
  if (from === to) return true;
  return Boolean(TRANSITIONS[from]?.[to]?.includes(role));
}

export function isTerminal(status: OrderStatus): boolean {
  return status === "COMPLETED" || status === "VOIDED";
}
