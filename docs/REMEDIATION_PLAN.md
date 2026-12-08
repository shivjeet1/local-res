# Local-Res Remediation Plan

Status date: 2026-12-12
Scope: backend (Fastify/Prisma/Postgres), UI (Next.js), Tauri desktop + SQLite sync,
shared package, Docker/K8s.

This plan is ordered by risk. Phase 0 removes showstoppers, Phase 1 makes sync
correct, Phase 2 makes money and access safe, Phase 3 closes the POS feature
gaps. Do not add features on top of a broken sync protocol.

---

## Phase 0 — Stop the bleeding

- [x] Remove committed production secrets and hard-coded JWT fallbacks.
- [x] Fail backend startup when `JWT_SECRET` is missing, short, or a known default.
- [x] Return `401` for invalid credentials instead of `500`; add per-login rate limiting.
- [x] Add `DELIVERED` to the SQLite orders CHECK constraint (table rebuild migration).
- [x] Add `DELIVERED` to the backend push schema.
- [x] Unify sync wire timestamps on epoch milliseconds.
- [x] Unwrap the `{ success, data }` API envelope in Rust.
- [x] Make the cloud base URL configurable (`LOCAL_RES_CLOUD_BASE`).
- [x] Fix backend production build (`rootDir` / shared package resolution).
- [x] Stop ignoring lockfiles; keep a root lockfile for `npm ci`.
- [x] Generate and commit all Tauri icons.
- [x] Add CSP `connect-src` and a script policy compatible with Next static export.
- [x] Add CI for typecheck, tests, backend/UI production builds, and `cargo check`.
- [x] Make seed idempotent; do not hide seed failures.
- [x] Move migrate/seed out of the backend container start path in k8s.
- [x] Add probes, resource limits, and sane image pull policy.

## Phase 1 — Correct, observable sync

- [x] Define a typed sync contract (envelope, epoch ms, camelCase, per-entity pages).
- [x] Push typed rows from Rust instead of raw SQLite column maps.
- [x] Force tenant id from the JWT; reject cross-tenant rows and relations.
- [x] Per-entity pull cursors with `(updatedAt, id)` keyset pagination and `hasMore`.
- [x] Apply pulled pages in FK-safe order inside one SQLite transaction.
- [x] Advance a cursor only after the page commits; loop until caught up.
- [x] Pull users, categories, products, tables, orders, and order items.
- [x] Never let pulled rows land dirty (`_synced = 1` on insert and update).
- [x] Resolve conflicts by returning the canonical server row; force-apply it locally.
- [x] Add a bootstrap endpoint for first-run users/menu/tables.
- [x] Allow first-run online login when the local user does not exist yet.
- [x] Persist a stable per-installation device id, shared by Rust and the UI.
- [x] Persist the desktop session so the sync ticker survives an app restart.
- [x] Add HTTP timeouts, bounded retries/backoff, and a visible sync status.
- [x] Reconnect WebSocket realtime on page reload.
- [x] Add Postgres LISTEN/NOTIFY so realtime survives multi-replica backends.
- [x] Add a manual "sync now" control and last-sync/error indicator.
- [x] Add contract tests / fixtures shared by backend and Rust expectations.

## Phase 2 — Authorization and financial integrity

- [x] Central order status transition graph shared by PATCH, `/rpc`, and Tauri.
- [x] Command-to-role permission matrix.
- [x] Freeze price/tax/status mutations after an order leaves `OPEN`.
- [x] Snapshot product name and tax rate on every order line.
- [x] Server recomputes totals; never trust device totals.
- [x] Add an append-only audit log for status, item, price, tax, and void changes.
- [x] Add tenant ownership checks for table, user, order, product, and category ids.
- [x] Explicit tenant filter in every query; remove the unsafe ALS/soft-delete magic.
- [x] Scope user email uniqueness per restaurant.
- [x] Validate token users on every request (deleted users, changed roles).
- [x] Fix token refresh; short-lived access token with per-request revalidation.
  UI and desktop refresh the JWT on a timer before the 7-day expiry.
- [x] Restaurant-timezone-aware daily/trend reports.
- [x] One currency, CSV escaping, and CSV injection protection.
- [x] Fix admin export URL and response handling.

## Phase 3 — POS completeness

- [x] Table picker and order notes on new orders.
- [x] Quantity controls and line notes.
- [x] Receipts print product names from line snapshots.
- [x] Show sync/offline state per terminal.
- [x] Kitchen display only shows confirmed kitchen work (no un-sent orders).
- [x] Kitchen role can move `SENT_TO_KITCHEN` to `READY`.
- [x] PWA manifest icon and service worker for the browser build.
- [x] Payment method, tendered amount, change, invoice numbering, shift close/Z-report.
- [x] Split bills, discounts, refunds/credit notes, reprint flow.
- [x] Menu edit UI, category management, 86/availability toggle.
- [x] Offline outbox with per-row error/dead-letter state.
- [x] Stronghold-backed token storage (Argon2-derived vault key, legacy file migrated).
- [x] WebSocket ticket instead of JWT query parameter.
- [x] Full POS E2E suite across two devices and clock skew.

## Test matrix (must pass before real money)

- Fresh install: login, bootstrap, create order, sync, second device sees it.
- Backend down from first launch; login later; no data loss.
- Two devices edit the same order offline; clocks ±1h; conflicts converge.
- >500 changed rows; poisoned row; backend dies mid-push; restart mid-pull.
- Every role attempts every command; every illegal transition is rejected.
- Remove/void after SEND; GST remains togglable through DELIVERED; all edits
  (including GST) rejected after COMPLETED.
- Reports across midnight, DST, and restaurant timezone.
- Tenant A pushes rows for B; A references B's table/order/product.
- Fresh clone `docker compose up --build`; backend/UI production images; Tauri installer.
- SQLite lock contention, disk full, power loss, sync flood from six terminals.

## Rollout order

1. Deploy Phase 0 to a staging environment with a generated secret.
2. Wipe/rebuild desktop installs once, then verify bootstrap + sync with two devices.
3. Enable audit and freeze rules in staging; run the money/state test matrix.
4. Roll Phase 1/2 to production before Phase 3 features.

## Verification log (2026-12-12)

Automated checks:

- `npm run build` — shared package, backend (`tsc`), and Next.js static export all pass.
- `npm run typecheck` — all three TypeScript workspaces pass.
- `npm test` — backend domain, timezone, CSV, and sync-contract tests: 15/15.
- `cargo test --manifest-path tauri/src-tauri/Cargo.toml` — migration/FK/snapshot
  test plus pull-does-not-clobber-dirty-local-rows tests: 3/3.
- `cargo check` — no warnings.
- `npx tauri build --no-bundle` — release binary builds and embeds `ui/out`.
- `JWT_SECRET=... docker compose config` — development compose file parses.

Postgres 15 integration smoke test (fresh database, migrations + seed):

- Admin login, bootstrap (3 users, 4 categories, 12 products, 6 tables).
- Push of an offline order + line: server recalculated totals from the product
  snapshot (₹180 garlic bread × 2 + 5% GST → ₹378), not device totals.
- Pull paging with `limit=1`: `hasMore` flips and the `(updatedAt, id)` cursor
  resumes with no duplicates or gaps; delta pull with a fresh cursor is empty.
- `update_order_item`, `update_order_notes`, and role checks: staff void → 403,
  kitchen `OPEN → SENT` → 403, staff `OPEN → SENT` → 200,
  kitchen `SENT → READY` → 200, kitchen `READY → DELIVERED` → 403.
- Illegal push transitions (`READY → OPEN`) and post-send item edits are
  rejected; a newly created order may push its lines and SEND in one batch.
- Deleted users are rejected on the next request (401), not after token expiry.

## Verification log (2026-12-13)

Phase 3 automated checks:

- `npm run typecheck` — shared, backend, and UI workspaces pass.
- `npm test` — backend domain, timezone, CSV, and sync-contract tests: 15/15.
- `E2E_DATABASE_URL=... npm run test:e2e --workspace=backend` — two-device
  Postgres E2E: 1/1. Covers canonical pull by a second terminal, +5 min / -1 min
  clock skew (stale write loses, future timestamps clamp), server-assigned
  invoice `INV-000001`/`INV-000002` reaching both devices, independent order
  creation without duplicates, and split-item reconciliation across two bills.
- `cargo test --manifest-path tauri/src-tauri/Cargo.toml --locked` — migration,
  FK, snapshot, pull-does-not-clobber-dirty-rows, and payment/discount/split/
  refund tests: 4/4.
- `cargo check` — no warnings; Stronghold-backed `auth_state` compiles.
- `npm run build` — shared package, backend, and Next.js static export pass.

Phase 3 behavior verified manually and in the E2E:

- Payment is server-authoritative: method, tendered, change, `paidAt`, and a
  monotonic invoice number are assigned by the cloud; offline receipts carry a
  provisional number that is replaced on sync.
- A completion push from a `READY` bill now writes the operator's tendered
  amount (previously frozen-field preservation dropped it and forced exact
  tender).
- Discounts reduce the subtotal before tax and scale tax proportionally; the
  UI previews the result but the server remains canonical.
- Splits create a child `OPEN` bill, move selected lines, and recalculate both.
- Refunds are admin-only, reason-required, partial or full, and audit-logged.
- The dead-letter page lists rejected rows with retry/dismiss; rejected rows
  stop retrying until an operator acts.
- WS auth exchanges the session JWT for a 60s, audience-restricted ticket; the
  JWT never appears in the WebSocket URL.
- Stronghold stores the desktop session; the legacy `session.json` is migrated
  once and deleted.

Remaining production hardening: none tracked in Phase 3. Continue with the
Test matrix above in staging before enabling real money.
