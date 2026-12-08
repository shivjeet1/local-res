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

/** Add/remove items or repricing is only legal before SEND. */
export function assertOrderEditable(role: Role, status: OrderStatus): void {
  if (role === "KITCHEN") {
    throw new HttpError(403, "Kitchen users cannot modify orders");
  }
  if (status !== "OPEN") {
    throw new HttpError(409, `Order is ${status}; only OPEN orders can be edited`);
  }
}

/**
 * GST is a pre-payment billing decision, not a kitchen instruction, so it may
 * change until the bill is paid even after the order leaves OPEN. It must never
 * change a completed or voided financial record, and kitchen never handles
 * money.
 */
export function assertGstTogglable(role: Role, status: OrderStatus): void {
  if (role === "KITCHEN") {
    throw new HttpError(403, "Kitchen users cannot modify orders");
  }
  if (isTerminal(status)) {
    throw new HttpError(409, `Order is ${status}; GST cannot be changed after payment`);
  }
}

export function canTransition(role: Role, from: OrderStatus, to: OrderStatus): boolean {
  if (from === to) return true;
  return Boolean(TRANSITIONS[from]?.[to]?.includes(role));
}

export function isTerminal(status: OrderStatus): boolean {
  return status === "COMPLETED" || status === "VOIDED";
}

export const PAYMENT_METHODS = ["CASH", "CARD", "UPI"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Invoice numbers are restaurant-scoped and monotonic, e.g. INV-000042. */
export function formatInvoiceNumber(seq: number): string {
  return `INV-${String(seq).padStart(6, "0")}`;
}

export function assertTender(paymentMethod: PaymentMethod, totalCents: number, tendered: number) {
  if (paymentMethod === "CASH" && tendered < totalCents) {
    throw new HttpError(400, "Tendered cash is less than the total");
  }
  return Math.max(0, tendered - totalCents);
}

export interface MoneyLine {
  quantity:       number;
  unitPriceCents: number;
  taxRatePct:     number;
}

/**
 * The one money calculation used by HTTP, RPC, and sync. A discount reduces
 * the subtotal before tax, and tax is scaled proportionally so a 100-rupee
 * discount cannot leave more tax than the discounted bill.
 */
export function computeTotals(
  items: MoneyLine[],
  opts: { applyGst: boolean; discountCents?: number },
): { subtotalCents: number; taxCents: number; totalCents: number; discountCents: number } {
  const subtotalCents = items.reduce(
    (sum, item) => sum + item.unitPriceCents * item.quantity,
    0,
  );
  const discountCents = Math.max(
    0,
    Math.min(Math.trunc(opts.discountCents ?? 0), subtotalCents),
  );

  let taxCents = 0;
  if (opts.applyGst) {
    const grossTax = items.reduce(
      (sum, item) => sum + Math.floor(
        (item.unitPriceCents * item.quantity * item.taxRatePct) / 100,
      ),
      0,
    );
    const net = subtotalCents - discountCents;
    taxCents = subtotalCents > 0
      ? Math.floor((grossTax * net) / subtotalCents)
      : 0;
  }

  return {
    subtotalCents,
    taxCents,
    totalCents: subtotalCents - discountCents + taxCents,
    discountCents,
  };
}
