// src/lib/ipc.ts
// Single file allowed to call invoke().
// Falls back to full mock when running outside Tauri (browser dev).

import { usePosStore } from "./store";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/**
 * One API base resolution for every browser call. Precedence:
 *  1. window.__POS_API_URL__ (runtime-config.js / container mount)
 *  2. localStorage.pos_api_url (per-terminal override)
 *  3. NEXT_PUBLIC_API_URL (build-time)
 *  4. Tauri -> localhost:4000
 *  5. browser -> same host, port 4000 (LAN dev)
 */
export function getApiBase(): string {
  if (typeof window === "undefined") {
    return process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
  }
  try {
    const runtime = (window as any).__POS_API_URL__ as string | undefined;
    const stored = window.localStorage.getItem("pos_api_url") ?? "";
    const configured = (runtime || stored || process.env.NEXT_PUBLIC_API_URL || "").trim();
    if (configured) return configured.replace(/\/+$/, "");
  } catch {
    // localStorage can throw in private mode; fall through.
  }
  if (isTauri) return "http://localhost:4000";
  return `${window.location.protocol}//${window.location.hostname}:4000`;
}

export function isTauriApp(): boolean {
  return isTauri;
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) {
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    return tauriInvoke<T>(command, args);
  }
  
  const jwt = usePosStore.getState().jwt;
  if (!jwt && command !== "auth_user") return devMock<T>(command, args);

  try {
    let data;
    const p = (args?.payload ?? {}) as any;
    switch (command) {
      case "auth_user": 
        const res = await fetch(`${getApiBase()}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args?.payload)
        });
        const body = await res.json();
        if (!res.ok || !body.success) throw new Error(body.error || "Login failed");
        data = body.data;
        break;
      case "refresh_session": {
        const refreshed = await apiFetch<{ token: string }>(
          "/auth/refresh", jwt!, { method: "POST" },
        );
        data = refreshed.token;
        break;
      }
      case "fetch_menu": 
        data = await apiFetch("/menu", jwt!); break;
      case "fetch_tables": 
        data = await apiFetch("/menu/tables", jwt!); break;
      case "create_product":
        data = await apiFetch("/menu/products", jwt!, { method: "POST", body: JSON.stringify(args?.payload) }); break;
      case "delete_product":
        data = await apiFetch(`/menu/products/${args?.id}`, jwt!, { method: "DELETE" }); break;
      case "list_open_orders": 
        data = await apiFetch("/orders", jwt!); break;
      case "list_recent_orders":
        data = await apiFetch(`/orders/recent?limit=${Number(args?.limit ?? 50)}`, jwt!); break;
      case "get_order": 
        data = await apiFetch(`/orders/${args?.id}`, jwt!); break;
      case "pay_order":
        data = await apiFetch(`/orders/${p.orderId}/pay`, jwt!, {
          method: "POST",
          body: JSON.stringify({
            paymentMethod: p.paymentMethod,
            tenderedCents: p.tenderedCents ?? null,
          }),
        }); break;
      case "discount_order":
        data = await apiFetch(`/orders/${p.orderId}/discount`, jwt!, {
          method: "PATCH",
          body: JSON.stringify({
            discountCents: p.discountCents,
            reason:        p.reason ?? null,
          }),
        }); break;
      case "split_order":
        data = await apiFetch(`/orders/${p.orderId}/split`, jwt!, {
          method: "POST",
          body: JSON.stringify({
            itemIds:  p.itemIds,
            tableId:  p.tableId ?? null,
            deviceId: p.deviceId,
          }),
        }); break;
      case "refund_order":
        data = await apiFetch(`/orders/${p.orderId}/refund`, jwt!, {
          method: "POST",
          body: JSON.stringify({
            amountCents: p.amountCents,
            reason:      p.reason,
          }),
        }); break;
      case "list_sync_rejections":
        data = []; break;
      case "retry_sync_rejection":
      case "dismiss_sync_rejection":
        data = undefined; break;
      case "print_receipt":
        data = undefined; break;
      case "save_order_locally":
      case "add_order_item":
      case "update_order_item":
      case "update_order_notes":
      case "remove_order_item":
      case "toggle_order_gst":
      case "update_order_status":
        data = await apiFetch("/rpc", jwt!, { method: "POST", body: JSON.stringify({ command, args }) }); break;
      case "void_order": 
        data = await apiFetch(`/orders/${args?.orderId}`, jwt!, { method: "DELETE" }); break;
      case "trigger_sync": 
        data = { pushed: 0, pulled: 0 }; break;
      case "get_sync_status":
        data = {
          syncing: false, lastAttemptAt: Date.now(), lastSuccessAt: Date.now(),
          lastError: null, lastPushed: 0, lastPulled: 0, lastRejected: 0,
        }; break;
      case "get_current_user":
        data = usePosStore.getState().user; if (!data) throw new Error("Not logged in"); break;
      case "logout":
        return { success: true } as any;
      default:
        return devMock<T>(command, args);
    }
    return { success: true, data } as any;
  } catch (err: any) {
    return { success: false, error: err.message } as any;
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────

import type {
  UserRole, User, OrderStatus, OrderItem, Order, Product, Category, RestaurantTable,
  PaymentMethod,
} from "@local-res/shared";

export type {
  UserRole, User, OrderStatus, OrderItem, Order, Product, Category, RestaurantTable,
  PaymentMethod,
};

export interface Menu { categories: Category[]; products: Product[]; }

export interface CreateProductPayload {
  name: string; categoryId?: string; description?: string;
  priceCents: number; taxRatePct?: number; imageUrl?: string;
}

export interface SyncResult { pushed: number; pulled: number; rejected?: number; }

export interface SyncStatus {
  syncing:         boolean;
  lastAttemptAt:   number | null;
  lastSuccessAt:   number | null;
  lastError:       string | null;
  lastPushed:      number;
  lastPulled:      number;
  lastRejected:    number;
}

export interface AuthResult { user: User; token: string | null; deviceId?: string; }

export interface SyncRejection {
  id:           number;
  entity:       string;
  entityId:     string;
  reason:       string;
  createdAt:    number;
  dismissedAt:  number | null;
}

export interface PayOrderPayload {
  orderId:       string;
  paymentMethod: PaymentMethod;
  tenderedCents?: number | null;
}

export interface DiscountOrderPayload {
  orderId:       string;
  discountCents: number;
  reason?:       string | null;
}

export interface SplitOrderPayload {
  orderId:  string;
  itemIds:  string[];
  tableId?: string | null;
  deviceId?: string;
}

export interface RefundOrderPayload {
  orderId:      string;
  amountCents?: number;
  reason:       string;
}

// ── ApiResponse envelope ──────────────────────────────────────────────────────

interface ApiResponse<T> {
  success: boolean; data: T | null; error: string | null;
  meta: { total: number | null; page: number | null } | null;
}

async function cmd<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<ApiResponse<T>>(command, args ?? {});
  if (!res.success) {
    throw new Error(res.error ?? `Command '${command}' failed`);
  }
  // Commands such as logout/void_order legitimately return no payload.
  return (res.data ?? undefined) as T;
}

// ── Public API ────────────────────────────────────────────────────────────────

export const authUser       = (email: string, password: string) =>
  cmd<AuthResult>("auth_user", { payload: { email, password } });
export const getCurrentUser = () => cmd<User>("get_current_user");
export const refreshSession = () => cmd<string>("refresh_session");
export const logout         = () => cmd<void>("logout");

export const fetchMenu      = (restaurantId: string) =>
  cmd<Menu>("fetch_menu", { restaurantId });

export const fetchTables    = (restaurantId: string) =>
  cmd<RestaurantTable[]>("fetch_tables", { restaurantId });

export const createProduct  = (restaurantId: string, payload: CreateProductPayload) =>
  cmd<Product>("create_product", { restaurantId, payload });
export const deleteProduct  = (id: string) => cmd<void>("delete_product", { id });

export const listOpenOrders = (restaurantId: string) =>
  cmd<Order[]>("list_open_orders", { restaurantId });
export const listRecentOrders = (limit = 50) =>
  cmd<Order[]>("list_recent_orders", { limit });
export const getOrder       = (id: string) => cmd<Order>("get_order", { id });
export const saveOrderLocally = (
  restaurantId: string, userId: string, deviceId: string,
  payload: { tableId?: string; notes?: string }
) => cmd<Order>("save_order_locally", { restaurantId, userId, deviceId, payload });
export const addOrderItem   = (
  restaurantId: string, deviceId: string,
  payload: { orderId: string; productId: string; quantity: number; notes?: string }
) => cmd<Order>("add_order_item", { restaurantId, deviceId, payload });
export const updateOrderItem = (
  payload: { orderId: string; itemId: string; quantity: number; notes?: string | null }
) => cmd<Order>("update_order_item", { payload });
export const updateOrderNotes = (
  payload: { orderId: string; notes: string | null }
) => cmd<Order>("update_order_notes", { payload });
export const removeOrderItem = (orderId: string, itemId: string) =>
  cmd<Order>("remove_order_item", { orderId, itemId });
export const updateOrderStatus = (orderId: string, status: OrderStatus) =>
  cmd<Order>("update_order_status", { payload: { orderId, status } });
export const toggleOrderGst = (orderId: string, applyGst: boolean) =>
  cmd<Order>("toggle_order_gst", { payload: { orderId, applyGst } });
export const voidOrder      = (orderId: string) => cmd<void>("void_order", { orderId });

export type PrinterTarget =
  | { type: "usb"; path: string }
  | { type: "network"; host: string; port: number }
  | { type: "pdf"; outputPath: string };

/**
 * Send a receipt to the configured thermal printer. The target lives in
 * localStorage (`pos_printer`) so a terminal can be pointed at its own device
 * without a rebuild. Without configuration we emit a text file so an operator
 * can still retrieve the bill.
 */
export const printReceipt = (
  order: Order,
  opts?: { restaurantName?: string; printer?: PrinterTarget },
) => {
  let printer = opts?.printer;
  if (!printer) {
    try {
      const raw = localStorage.getItem("pos_printer");
      printer = raw ? JSON.parse(raw) : undefined;
    } catch {
      printer = undefined;
    }
  }
  if (!printer) {
    printer = { type: "pdf", outputPath: `local-res-receipt-${order.id.slice(-8)}.txt` };
  }
  const user = usePosStore.getState().user;
  const payload = {
    order,
    restaurantName: opts?.restaurantName ?? "LOCAL RES",
    restaurantAddr: null,
    cashierName:    user?.name ?? "CASHIER",
    printerTarget:  printer,
  };
  return cmd<void>("print_receipt", { payload });
};
export const payOrder       = (payload: PayOrderPayload) =>
  cmd<Order>("pay_order", { payload });
export const discountOrder  = (payload: DiscountOrderPayload) =>
  cmd<Order>("discount_order", { payload });
export const splitOrder     = (payload: SplitOrderPayload) =>
  cmd<Order>("split_order", { payload });
export const refundOrder    = (payload: RefundOrderPayload) =>
  cmd<Order>("refund_order", { payload });

export const listSyncRejections = (includeDismissed = false) =>
  cmd<SyncRejection[]>("list_sync_rejections", { includeDismissed });
export const retrySyncRejection = (rejectionId: number) =>
  cmd<void>("retry_sync_rejection", { rejectionId });
export const dismissSyncRejection = (rejectionId: number) =>
  cmd<void>("dismiss_sync_rejection", { rejectionId });

export const triggerSync    = () => cmd<SyncResult>("trigger_sync", {});
export const getSyncStatus  = () => cmd<SyncStatus>("get_sync_status");

export const centsToDisplay = (cents: number, currency = "₹"): string =>
  `${currency}${(cents / 100).toFixed(2)}`;

// ── Admin types ───────────────────────────────────────────────────────────────

export interface DailyReport {
  date:          string;
  orderCount:    number;
  subtotalCents: number;
  taxCents:      number;
  totalCents:    number;
  discountCents?: number;
  refundedCents?: number;
  netCents?:      number;
  byMethod?: { method: string; orderCount: number; totalCents: number; refundedCents: number }[];
}

export interface ShiftSummary {
  periodStart:   number;
  periodEnd:     number;
  orderCount:    number;
  grossCents:    number;
  taxCents:      number;
  discountCents: number;
  refundedCents: number;
  netCents:      number;
  byMethod: Record<string, { count: number; totalCents: number; refundedCents: number }>;
}

export interface Shift {
  id:                string;
  restaurantId:      string;
  openedByUserId:    string;
  openedAt:          string;
  openingFloatCents: number;
  closedByUserId:    string | null;
  closedAt:          string | null;
  countedCents:      number | null;
  notes:             string | null;
}

export interface ShiftReport {
  shift:             Shift;
  summary:           ShiftSummary;
  expectedCashCents: number;
  varianceCents:     number | null;
}

export interface AdminUser {
  id:    string;
  name:  string;
  email: string;
  role:  "ADMIN" | "STAFF" | "KITCHEN";
}

// ── HTTP API calls (backend, authenticated) ───────────────────────────────────
//
// Admin-only endpoints go through the cloud backend over HTTP, not Tauri IPC,
// since they're inherently cloud-side operations (multi-device user management,
// aggregated reports across all devices' synced data). The JWT from the store
// is passed as a Bearer token.

async function apiFetch<T>(path: string, jwt: string, init?: RequestInit): Promise<T> {
  // In dev/browser mode with no real backend, compute mock results from
  // the shared MOCK_STATE so the admin dashboard reflects actual test orders.
  if (!isTauri && !jwt) {
    return devMockHttp<T>(path, init?.method ?? "GET");
  }

  const res = await fetch(`${getApiBase()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${jwt}`,
      ...init?.headers,
    },
  });
  if (res.status === 401) {
    // Token expired or the user was disabled. Clear the local session so the
    // layout can redirect to login instead of showing endless 401 toasts.
    try { usePosStore.getState().clearSession(); } catch { /* noop */ }
    throw new Error("Session expired; please sign in again");
  }
  const body = await res.json() as ApiResponse<T>;
  if (!res.ok || !body.success || body.data === null) {
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return body.data;
}

function devMockHttp<T>(path: string, method: string): T {
  const today     = new Date().toISOString().split("T")[0];

  if (path.startsWith("/admin/reports/daily")) {
    const completed = MOCK_STATE.orders.filter(o =>
      o.status === "COMPLETED" && !o.deletedAt &&
      new Date(o.updatedAt).toISOString().split("T")[0] === today
    );
    const report: DailyReport = {
      date:          today,
      orderCount:    completed.length,
      subtotalCents: completed.reduce((s, o) => s + o.subtotalCents, 0),
      taxCents:      completed.reduce((s, o) => s + o.taxCents,      0),
      totalCents:    completed.reduce((s, o) => s + o.totalCents,    0),
    };
    return report as unknown as T;
  }

  if (path === "/admin/users" && method === "GET") {
    const users: AdminUser[] = MOCK_USERS.map(({ password: _pw, ...u }) => ({
      id:    u.id,
      name:  u.name,
      email: u.email,
      role:  u.role as AdminUser["role"],
    }));
    return users as unknown as T;
  }

  if (path.startsWith("/admin/users/") && method === "DELETE") {
    return undefined as unknown as T;
  }

  throw new Error(`devMockHttp: unhandled path ${method} ${path}`);
}

export const fetchDashboardReport = (jwt: string): Promise<any> =>
  apiFetch<any>("/admin/reports/dashboard", jwt);

export const fetchDailyReport = (jwt: string, date?: string): Promise<DailyReport> =>
  apiFetch<DailyReport>(`/admin/reports/daily${date ? `?date=${date}` : ""}`, jwt);

export const createAdminUser = (data: any, jwt: string): Promise<AdminUser> =>
  apiFetch<AdminUser>("/admin/users", jwt, { method: "POST", body: JSON.stringify(data) });

export const listAdminUsers = (jwt: string): Promise<AdminUser[]> =>
  apiFetch<AdminUser[]>("/admin/users", jwt);

export const deleteAdminUser = (jwt: string, userId: string): Promise<void> =>
  apiFetch<void>(`/admin/users/${userId}`, jwt, { method: "DELETE" });

// ── Admin / shift HTTP API ────────────────────────────────────────────────────

export const updateProduct = (jwt: string, id: string, payload: Partial<CreateProductPayload> & { isAvailable?: boolean }): Promise<void> =>
  apiFetch<void>(`/menu/products/${id}`, jwt, { method: "PATCH", body: JSON.stringify(payload) });

export const createCategory = (jwt: string, payload: { name: string; sortOrder?: number }): Promise<Category> =>
  apiFetch<Category>("/menu/categories", jwt, { method: "POST", body: JSON.stringify(payload) });

export const fetchCurrentShift = (jwt: string): Promise<(Shift & { summary: ShiftSummary }) | null> =>
  apiFetch<(Shift & { summary: ShiftSummary }) | null>("/shifts/current", jwt);

export const listShifts = (jwt: string): Promise<Shift[]> =>
  apiFetch<Shift[]>("/shifts", jwt);

export const openShift = (jwt: string, openingFloatCents: number): Promise<Shift> =>
  apiFetch<Shift>("/shifts/open", jwt, {
    method: "POST", body: JSON.stringify({ openingFloatCents }),
  });

export const closeShift = (jwt: string, id: string, countedCents: number | null, notes?: string): Promise<ShiftReport> =>
  apiFetch<ShiftReport>(`/shifts/${id}/close`, jwt, {
    method: "POST", body: JSON.stringify({ countedCents, notes: notes ?? null }),
  });

export const fetchShiftReport = (jwt: string, id: string): Promise<ShiftReport> =>
  apiFetch<ShiftReport>(`/shifts/${id}/z-report`, jwt);

// ── Dev mock ──────────────────────────────────────────────────────────────────
//
// In browser-dev mode (no Tauri backend) this is the *only* thing standing in
// for the database. Each browser tab loads its own copy of this module, so any
// state declared as a plain `let`/module variable is private to that one tab —
// an order created in the "staff" tab would never be visible from "kitchen".
//
// Fix: back the mutable state with `localStorage` (shared by every tab on the
// same origin) and broadcast a message on every write via `BroadcastChannel` so
// other open tabs know to reload from storage immediately, instead of waiting
// on a `storage` event (which is unreliable cross-browser timing-wise and never
// fires in the *writing* tab itself).

const MOCK_RID = "mock_restaurant_01";
const MOCK_DID = "mock_device_01";
const ts       = () => Date.now();

const STORAGE_KEY   = "local_res_dev_mock_v1";
const CHANNEL_NAME  = "local_res_dev_mock";

// ── All seed users (matches backend/src/prisma/seed.ts) ──────────────────
const MOCK_USERS: (User & { password: string })[] = [
  {
    id: "mock_user_admin", restaurantId: MOCK_RID,
    name: "Admin", email: "admin@pos.dev", role: "ADMIN",
    password: "admin1234",
    createdAt: ts(), updatedAt: ts(), deletedAt: null,
  },
  {
    id: "mock_user_staff", restaurantId: MOCK_RID,
    name: "Staff One", email: "staff@pos.dev", role: "STAFF",
    password: "staff1234",
    createdAt: ts(), updatedAt: ts(), deletedAt: null,
  },
  {
    id: "mock_user_kitchen", restaurantId: MOCK_RID,
    name: "Kitchen", email: "kitchen@pos.dev", role: "KITCHEN",
    password: "kitchen1234",
    createdAt: ts(), updatedAt: ts(), deletedAt: null,
  },
];

// Static seed fixtures — never mutated in place, so these don't need to live
// in shared storage. Per-tab copies of these are fine because they're constant.
const SEED_CATEGORIES: Category[] = [
  { id: "cat1", restaurantId: MOCK_RID, name: "Starters",  sortOrder: 1, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "cat2", restaurantId: MOCK_RID, name: "Mains",     sortOrder: 2, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "cat3", restaurantId: MOCK_RID, name: "Drinks",    sortOrder: 3, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "cat4", restaurantId: MOCK_RID, name: "Desserts",  sortOrder: 4, createdAt: ts(), updatedAt: ts(), deletedAt: null },
];

const SEED_PRODUCTS: Product[] = [
  { id: "p1", restaurantId: MOCK_RID, categoryId: "cat1", name: "Garlic Bread",        priceCents: 18000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p2", restaurantId: MOCK_RID, categoryId: "cat1", name: "Soup of the Day",     priceCents: 22000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p3", restaurantId: MOCK_RID, categoryId: "cat1", name: "Bruschetta",          priceCents: 24000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p4", restaurantId: MOCK_RID, categoryId: "cat2", name: "Grilled Chicken",     priceCents: 52000, taxRatePct: 12, isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p5", restaurantId: MOCK_RID, categoryId: "cat2", name: "Paneer Tikka Masala", priceCents: 42000, taxRatePct: 12, isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p6", restaurantId: MOCK_RID, categoryId: "cat2", name: "Dal Makhani",         priceCents: 32000, taxRatePct: 12, isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p7", restaurantId: MOCK_RID, categoryId: "cat2", name: "Fish & Chips",        priceCents: 58000, taxRatePct: 12, isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p8", restaurantId: MOCK_RID, categoryId: "cat3", name: "Fresh Lime Soda",     priceCents:  8000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "p9", restaurantId: MOCK_RID, categoryId: "cat3", name: "Masala Chai",         priceCents:  4000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id:"p10", restaurantId: MOCK_RID, categoryId: "cat3", name: "Cold Coffee",         priceCents: 12000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id:"p11", restaurantId: MOCK_RID, categoryId: "cat4", name: "Gulab Jamun",         priceCents: 14000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id:"p12", restaurantId: MOCK_RID, categoryId: "cat4", name: "Brownie + Ice Cream", priceCents: 18000, taxRatePct: 5,  isAvailable: true, description: null, imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null },
];

const SEED_TABLES: RestaurantTable[] = [
  { id: "tbl1", restaurantId: MOCK_RID, label: "T-01", capacity: 2, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "tbl2", restaurantId: MOCK_RID, label: "T-02", capacity: 2, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "tbl3", restaurantId: MOCK_RID, label: "T-03", capacity: 4, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "tbl4", restaurantId: MOCK_RID, label: "T-04", capacity: 4, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "tbl5", restaurantId: MOCK_RID, label: "T-05", capacity: 6, createdAt: ts(), updatedAt: ts(), deletedAt: null },
  { id: "tbl6", restaurantId: MOCK_RID, label: "Bar 1", capacity: 1, createdAt: ts(), updatedAt: ts(), deletedAt: null },
];

// ── Shared, persisted, cross-tab mock state ────────────────────────────────
//
// Everything that can be mutated (session, orders, products — since
// create/delete product mutate this list) lives here and is read/written
// through `loadState`/`saveState` so every tab agrees on the same data.

interface MockState {
  session:  User | null;
  orders:   Order[];
  products: Product[];
}

function defaultState(): MockState {
  return { session: null, orders: [], products: [...SEED_PRODUCTS] };
}

function loadState(): MockState {
  if (typeof window === "undefined") return defaultState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw) as Partial<MockState>;
    return {
      session:  parsed.session  ?? null,
      orders:   parsed.orders   ?? [],
      products: parsed.products ?? [...SEED_PRODUCTS],
    };
  } catch {
    return defaultState();
  }
}

function saveState(state: MockState) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // localStorage can throw in private-browsing / quota-exceeded cases.
    // Falling back to in-memory-only for this tab is better than crashing.
  }
  // Tell every other open tab "state changed, reload it" right away.
  // (A `storage` event also fires in other tabs, but BroadcastChannel is more
  // consistent across browsers and lets us notify listeners explicitly.)
  getChannel()?.postMessage({ type: "state-changed" });
}

let _channel: BroadcastChannel | null | undefined;
function getChannel(): BroadcastChannel | null {
  if (_channel !== undefined) return _channel;
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
    _channel = null;
    return _channel;
  }
  _channel = new BroadcastChannel(CHANNEL_NAME);
  return _channel;
}

// In-memory cache of the current tab's view of state. Reloaded from
// localStorage on startup and whenever another tab signals a change.
let MOCK_STATE: MockState = loadState();

type MockChangeListener = () => void;
const changeListeners = new Set<MockChangeListener>();

/**
 * Subscribe to be notified whenever mock data changes — either because this
 * tab wrote something, or because another tab did and broadcast it. Wired
 * into TanStack Query (see queries.ts) so screens refetch immediately rather
 * than waiting for the next polling interval.
 */
export function onDevMockChange(listener: MockChangeListener): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function notifyListeners() {
  for (const l of changeListeners) l();
}

if (typeof window !== "undefined") {
  // Another tab wrote new state — reload ours and notify subscribers.
  getChannel()?.addEventListener("message", (e: MessageEvent) => {
    if (e.data?.type === "state-changed") {
      MOCK_STATE = loadState();
      notifyListeners();
    }
  });

  // Fallback/extra signal: native storage event (fires in *other* tabs only;
  // belt-and-suspenders alongside BroadcastChannel).
  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) {
      MOCK_STATE = loadState();
      notifyListeners();
    }
  });
}

/** Read-modify-write helper: pass a function that mutates the draft state. */
function mutate<R>(fn: (state: MockState) => R): R {
  const result = fn(MOCK_STATE);
  saveState(MOCK_STATE);
  notifyListeners();
  return result;
}

function ok<T>(data: T): ApiResponse<T> {
  return { success: true, data, error: null, meta: null };
}
function err(msg: string): ApiResponse<never> {
  return { success: false, data: null, error: msg, meta: null };
}
function makeId() {
  return `mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function devMock<T>(command: string, args: any): Promise<T> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = (v: any) => Promise.resolve(v as T);

  switch (command) {

    // ── Auth ────────────────────────────────────────────────────────────────
    case "auth_user": {
      const { email, password } = args?.payload ?? {};
      const found = MOCK_USERS.find(
        u => u.email === email?.toLowerCase().trim() && u.password === password
      );
      if (!found) return r(err("Invalid credentials"));
      const { password: _pw, ...safeUser } = found;
      mutate(s => { s.session = safeUser; });
      // No real backend JWT in dev-mock mode — token is null, realtime WS
      // connection simply won't establish (no backend running), which is fine
      // since the BroadcastChannel path handles cross-tab sync in this mode.
      return r(ok({ user: safeUser, token: null }));
    }

    case "get_current_user":
      return MOCK_STATE.session
        ? r(ok(MOCK_STATE.session))
        : r(err("No active session"));

    case "logout":
      mutate(s => { s.session = null; });
      return r(ok(undefined));

    // ── Menu ────────────────────────────────────────────────────────────────
    case "fetch_menu":
      return r(ok({
        categories: SEED_CATEGORIES.filter(c => !c.deletedAt),
        products:   MOCK_STATE.products.filter(p => !p.deletedAt),
      }));

    case "fetch_tables":
      return r(ok(SEED_TABLES.filter(t => !t.deletedAt)));

    case "create_product": {
      const p = args?.payload as CreateProductPayload;
      const newP: Product = {
        id: makeId(), restaurantId: MOCK_RID,
        categoryId: p.categoryId ?? null, name: p.name,
        description: p.description ?? null, priceCents: p.priceCents,
        taxRatePct: p.taxRatePct ?? 0, isAvailable: true,
        imageUrl: null, createdAt: ts(), updatedAt: ts(), deletedAt: null,
      };
      mutate(s => { s.products.push(newP); });
      return r(ok(newP));
    }

    case "delete_product": {
      const found = mutate(s => {
        const p = s.products.find(p => p.id === args?.id);
        if (p) p.deletedAt = ts();
        return p ?? null;
      });
      return found ? r(ok(undefined)) : r(err("Product not found"));
    }

    // ── Orders ──────────────────────────────────────────────────────────────
    case "list_open_orders":
      return r(ok(
        MOCK_STATE.orders.filter(o => !["COMPLETED","VOIDED"].includes(o.status) && !o.deletedAt)
      ));

    case "list_recent_orders":
      return r(ok(
        [...MOCK_STATE.orders]
          .filter(o => ["COMPLETED","VOIDED"].includes(o.status) && !o.deletedAt)
          .sort((a, b) => (b.paidAt ?? b.updatedAt) - (a.paidAt ?? a.updatedAt))
          .slice(0, Number(args?.limit ?? 50))
      ));

    case "get_order": {
      const o = MOCK_STATE.orders.find(o => o.id === args?.id);
      return o ? r(ok(o)) : r(err("Order not found"));
    }

    case "save_order_locally": {
      const userId = MOCK_STATE.session?.id ?? "mock_user_admin";
      const order: Order = {
        id: makeId(), restaurantId: MOCK_RID,
        tableId:  (args?.payload as any)?.tableId ?? null,
        userId, deviceId: MOCK_DID,
        status: "OPEN", notes: args?.payload?.notes ?? null, applyGst: true,
        subtotalCents: 0, taxCents: 0, totalCents: 0,
        discountCents: 0, discountReason: null, paymentMethod: null,
        tenderedCents: null, changeCents: null, invoiceNumber: null,
        refundedCents: 0, refundedAt: null, refundReason: null,
        parentOrderId: null,
        paidAt: null, createdAt: ts(), updatedAt: ts(),
        deletedAt: null, syncedAt: null, items: [],
      };
      mutate(s => { s.orders.push(order); });
      return r(ok({ ...order }));
    }

    case "add_order_item": {
      const { orderId, productId, quantity, notes } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        const product = s.products.find(p => p.id === productId);
        if (!product) return { ok: false, error: "Product not found" } as const;

        const existing = order.items.find(i => i.productId === productId && !i.deletedAt);
        if (existing) {
          existing.quantity += quantity;
          existing.updatedAt = ts();
        } else {
          order.items.push({
            id: makeId(), restaurantId: MOCK_RID,
            orderId, productId, deviceId: MOCK_DID,
            quantity, unitPriceCents: product.priceCents,
            productName: product.name, taxRatePct: product.taxRatePct,
            notes: notes ?? null, createdAt: ts(), updatedAt: ts(),
            deletedAt: null, syncedAt: null,
          });
        }
        recalcTotals(order, s.products);
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "update_order_item": {
      const { orderId, itemId, quantity, notes } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        const item = order.items.find(i => i.id === itemId);
        if (!item) return { ok: false, error: "Item not found" } as const;
        item.quantity  = quantity;
        if (notes !== undefined) item.notes = notes;
        item.updatedAt = ts();
        recalcTotals(order, s.products);
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "update_order_notes": {
      const { orderId, notes } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        order.notes     = notes ?? null;
        order.updatedAt = ts();
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "remove_order_item": {
      const { orderId, itemId } = args ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        const item = order.items.find(i => i.id === itemId);
        if (item) item.deletedAt = ts();
        recalcTotals(order, s.products);
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "update_order_status": {
      const { orderId, status } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        order.status    = status;
        order.updatedAt = ts();
        if (status === "COMPLETED") order.paidAt = ts();
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "toggle_order_gst": {
      const { orderId, applyGst } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        order.applyGst  = applyGst;
        order.updatedAt = ts();
        recalcTotals(order, s.products);
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "void_order": {
      mutate(s => {
        const order = s.orders.find(o => o.id === args?.orderId);
        if (order) { order.status = "VOIDED"; order.deletedAt = ts(); }
      });
      return r(ok(undefined));
    }

    case "pay_order": {
      const { orderId, paymentMethod, tenderedCents } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        if (order.status === "COMPLETED") return { ok: false, error: "Order is already paid" } as const;
        recalcTotals(order, s.products);
        const tendered = tenderedCents ?? order.totalCents;
        if (paymentMethod === "CASH" && tendered < order.totalCents) {
          return { ok: false, error: "Tendered cash is less than the total" } as const;
        }
        order.status         = "COMPLETED";
        order.paymentMethod  = paymentMethod;
        order.tenderedCents  = tendered;
        order.changeCents    = paymentMethod === "CASH" ? tendered - order.totalCents : 0;
        order.invoiceNumber  = `INV-${String(s.orders.length + 1).padStart(6, "0")}`;
        order.paidAt         = ts();
        order.updatedAt      = ts();
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "discount_order": {
      const { orderId, discountCents, reason } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        if (order.status !== "OPEN") return { ok: false, error: "Only OPEN orders can be discounted" } as const;
        order.discountCents  = Math.max(0, discountCents);
        order.discountReason = reason ?? null;
        order.updatedAt      = ts();
        recalcTotals(order, s.products);
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "split_order": {
      const { orderId, itemIds, tableId } = args?.payload ?? {};
      const result = mutate(s => {
        const source = s.orders.find(o => o.id === orderId);
        if (!source) return { ok: false, error: "Order not found" } as const;
        if (source.status !== "OPEN") return { ok: false, error: "Only OPEN orders can be split" } as const;
        const moving = source.items.filter(i => itemIds.includes(i.id) && !i.deletedAt);
        if (moving.length === 0) return { ok: false, error: "Select at least one item" } as const;
        if (moving.length >= source.items.filter(i => !i.deletedAt).length) {
          return { ok: false, error: "Leave at least one item on the original bill" } as const;
        }
        const newOrder: Order = {
          ...source,
          id: makeId(),
          tableId: tableId === undefined ? source.tableId : tableId,
          status: "OPEN",
          notes: `Split from #${source.id.slice(-6).toUpperCase()}`,
          discountCents: 0, discountReason: null,
          paymentMethod: null, tenderedCents: null, changeCents: null,
          invoiceNumber: null, refundedCents: 0, refundedAt: null,
          refundReason: null, parentOrderId: source.id, paidAt: null,
          createdAt: ts(), updatedAt: ts(), items: [],
        };
        for (const item of moving) {
          item.orderId = newOrder.id;
          item.updatedAt = ts();
          newOrder.items.push(item);
        }
        source.items = source.items.filter(i => !moving.some(m => m.id === i.id));
        recalcTotals(source, s.products);
        recalcTotals(newOrder, s.products);
        s.orders.push(newOrder);
        return { ok: true, order: { ...newOrder, items: [...newOrder.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "refund_order": {
      const { orderId, amountCents, reason } = args?.payload ?? {};
      const result = mutate(s => {
        const order = s.orders.find(o => o.id === orderId);
        if (!order) return { ok: false, error: "Order not found" } as const;
        if (order.status !== "COMPLETED") return { ok: false, error: "Only paid orders can be refunded" } as const;
        const remaining = order.totalCents - order.refundedCents;
        const amount = amountCents ?? remaining;
        if (remaining <= 0) return { ok: false, error: "Order is already fully refunded" } as const;
        if (amount <= 0 || amount > remaining) return { ok: false, error: "Invalid refund amount" } as const;
        order.refundedCents += amount;
        order.refundedAt = ts();
        order.refundReason = reason;
        order.updatedAt = ts();
        return { ok: true, order: { ...order, items: [...order.items] } } as const;
      });
      return result.ok ? r(ok(result.order)) : r(err(result.error));
    }

    case "list_sync_rejections":
      return r(ok([]));
    case "retry_sync_rejection":
    case "dismiss_sync_rejection":
      return r(ok(undefined));
    case "print_receipt":
      return r(ok(undefined));

    case "trigger_sync":
      return r(ok({ pushed: 0, pulled: 0 }));

    case "get_sync_status":
      return r(ok({
        syncing: false, lastAttemptAt: ts(), lastSuccessAt: ts(),
        lastError: null, lastPushed: 0, lastPulled: 0, lastRejected: 0,
      }));

    default:
      return r(err(`Unknown command: ${command}`));
  }
}

function recalcTotals(order: Order, products: Product[]) {
  const active = order.items.filter(i => !i.deletedAt);
  const subtotal = active.reduce((s, i) => s + i.unitPriceCents * i.quantity, 0);
  const discount = Math.max(0, Math.min(order.discountCents ?? 0, subtotal));
  const grossTax = !order.applyGst ? 0 : active.reduce((s, i) => {
    const p = products.find(p => p.id === i.productId);
    const rate = i.taxRatePct ?? p?.taxRatePct ?? 0;
    return s + Math.floor(i.unitPriceCents * i.quantity * rate / 100);
  }, 0);
  const tax = subtotal > 0 ? Math.floor(grossTax * (subtotal - discount) / subtotal) : 0;
  order.subtotalCents = subtotal;
  order.discountCents = discount;
  order.taxCents = tax;
  order.totalCents = subtotal - discount + tax;
}
