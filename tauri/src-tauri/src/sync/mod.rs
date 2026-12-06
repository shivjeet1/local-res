// src-tauri/src/sync/mod.rs
//
// Sync protocol v2 for the desktop terminal.
//
// Push:  dirty SQLite rows -> POST /sync/push (typed, camelCase, epoch ms).
// Pull:  per-entity keyset pages `(updatedAt, id)`; reference data is pulled
//        to completion before orders/items so SQLite foreign keys are safe.
//        A page and its cursor advance commit in one transaction.
// Boot:  first-run online login imports users/menu/tables/open orders.

use std::collections::HashMap;
use std::time::Duration;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::db::{now_ms, DbPool};
use crate::models::order::{OrderStatus};
use crate::models::user::{User, UserRole};

const PAGE_LIMIT: usize = 500;
const MAX_PAGES: usize = 100;
const BATCH_SIZE: usize = 200;
const HTTP_TIMEOUT_SECS: u64 = 20;

const REFERENCE_ENTITIES: &[&str] = &["users", "categories", "products", "tables"];
const TRANSACTION_ENTITIES: &[&str] = &["orders", "orderItems"];

// ── Wire rows ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireUser {
    pub id:            String,
    #[serde(default)]
    pub restaurant_id: String,
    #[serde(default)]
    pub name:          String,
    #[serde(default)]
    pub email:         String,
    #[serde(default)]
    pub role:          String,
    #[serde(default)]
    pub password_hash: Option<String>,
    #[serde(default)]
    pub created_at:    i64,
    #[serde(default)]
    pub updated_at:    i64,
    #[serde(default)]
    pub deleted_at:    Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireCategory {
    pub id:            String,
    #[serde(default)]
    pub restaurant_id: String,
    #[serde(default)]
    pub name:          String,
    #[serde(default)]
    pub sort_order:    i32,
    #[serde(default)]
    pub created_at:    i64,
    #[serde(default)]
    pub updated_at:    i64,
    #[serde(default)]
    pub deleted_at:    Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireProduct {
    pub id:            String,
    #[serde(default)]
    pub restaurant_id: String,
    #[serde(default)]
    pub category_id:   Option<String>,
    #[serde(default)]
    pub name:          String,
    #[serde(default)]
    pub description:   Option<String>,
    #[serde(default)]
    pub price_cents:   i64,
    #[serde(default)]
    pub tax_rate_pct:  f64,
    #[serde(default = "default_true")]
    pub is_available:  bool,
    #[serde(default)]
    pub image_url:     Option<String>,
    #[serde(default)]
    pub created_at:    i64,
    #[serde(default)]
    pub updated_at:    i64,
    #[serde(default)]
    pub deleted_at:    Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireTable {
    pub id:            String,
    #[serde(default)]
    pub restaurant_id: String,
    #[serde(default)]
    pub label:         String,
    #[serde(default)]
    pub capacity:      i32,
    #[serde(default)]
    pub created_at:    i64,
    #[serde(default)]
    pub updated_at:    i64,
    #[serde(default)]
    pub deleted_at:    Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireOrder {
    pub id:             String,
    #[serde(default)]
    pub restaurant_id:  String,
    #[serde(default)]
    pub table_id:       Option<String>,
    #[serde(default)]
    pub user_id:        String,
    #[serde(default)]
    pub device_id:      String,
    #[serde(default)]
    pub status:         String,
    #[serde(default)]
    pub notes:          Option<String>,
    #[serde(default = "default_true")]
    pub apply_gst:      bool,
    #[serde(default)]
    pub subtotal_cents: i64,
    #[serde(default)]
    pub tax_cents:      i64,
    #[serde(default)]
    pub total_cents:    i64,
    #[serde(default)]
    pub discount_cents: i64,
    #[serde(default)]
    pub discount_reason: Option<String>,
    #[serde(default)]
    pub payment_method: Option<String>,
    #[serde(default)]
    pub tendered_cents: Option<i64>,
    #[serde(default)]
    pub change_cents:   Option<i64>,
    #[serde(default)]
    pub invoice_number: Option<String>,
    #[serde(default)]
    pub refunded_cents: i64,
    #[serde(default)]
    pub refunded_at:    Option<i64>,
    #[serde(default)]
    pub refund_reason:  Option<String>,
    #[serde(default)]
    pub parent_order_id: Option<String>,
    #[serde(default)]
    pub paid_at:        Option<i64>,
    #[serde(default)]
    pub created_at:     i64,
    #[serde(default)]
    pub updated_at:     i64,
    #[serde(default)]
    pub deleted_at:     Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WireOrderItem {
    pub id:               String,
    #[serde(default)]
    pub restaurant_id:    String,
    #[serde(default)]
    pub order_id:         String,
    #[serde(default)]
    pub product_id:       String,
    #[serde(default)]
    pub device_id:        String,
    #[serde(default)]
    pub quantity:         i32,
    #[serde(default)]
    pub unit_price_cents: i64,
    #[serde(default)]
    pub product_name:     String,
    #[serde(default)]
    pub tax_rate_pct:     f64,
    #[serde(default)]
    pub notes:            Option<String>,
    #[serde(default)]
    pub created_at:       i64,
    #[serde(default)]
    pub updated_at:       i64,
    #[serde(default)]
    pub deleted_at:       Option<i64>,
}

fn default_true() -> bool { true }

// ── Envelopes / responses ──────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct ApiEnvelope<T> {
    #[serde(default)]
    success: bool,
    data:    Option<T>,
    error:   Option<String>,
}

impl<T: for<'de> Deserialize<'de>> ApiEnvelope<T> {
    fn into_data(self, context: &str) -> Result<T, String> {
        if self.success {
            self.data.ok_or_else(|| format!("{context}: empty response data"))
        } else {
            Err(self.error.unwrap_or_else(|| format!("{context}: request failed")))
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PushBatch {
    device_id:     String,
    restaurant_id: String,
    orders:        Vec<WireOrder>,
    order_items:   Vec<WireOrderItem>,
    products:      Vec<WireProduct>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PushSynced {
    orders:     Vec<String>,
    order_items: Vec<String>,
    products:   Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PushUpdates {
    orders:     Vec<WireOrder>,
    order_items: Vec<WireOrderItem>,
    products:   Vec<WireProduct>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PushRejection {
    entity: String,
    id:     String,
    reason: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PushData {
    synced:     PushSynced,
    updates:    PushUpdates,
    rejected:   Vec<PushRejection>,
    server_ts:  i64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PullChanges {
    users:      Vec<WireUser>,
    categories: Vec<WireCategory>,
    products:   Vec<WireProduct>,
    tables:     Vec<WireTable>,
    orders:     Vec<WireOrder>,
    order_items: Vec<WireOrderItem>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct NextCursor {
    updated_at: i64,
    id:         String,
    has_more:   bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PullData {
    changes:   PullChanges,
    next:      HashMap<String, NextCursor>,
    server_ts: i64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct BootstrapData {
    users:       Vec<WireUser>,
    categories:  Vec<WireCategory>,
    products:    Vec<WireProduct>,
    tables:      Vec<WireTable>,
    orders:      Vec<WireOrder>,
    order_items: Vec<WireOrderItem>,
    server_ts:   i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudLoginUser {
    id:            String,
    restaurant_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudLoginData {
    user:  CloudLoginUser,
    token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshData {
    token: String,
}

#[derive(Debug)]
pub struct PushOutcome {
    pub pushed:   usize,
    pub rejected: usize,
}

#[derive(Debug)]
pub struct PullOutcome {
    pub pulled: usize,
}

#[derive(Debug)]
pub struct BootstrappedSession {
    pub user: User,
    pub jwt:  String,
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

fn endpoint(base: &str, path: &str) -> String {
    format!("{}{}", base.trim_end_matches('/'), path)
}

async fn parse_response<T: for<'de> Deserialize<'de>>(
    res: reqwest::Response,
    context: &str,
) -> Result<T, String> {
    let status = res.status();
    let text = res.text().await.map_err(|e| format!("{context}: read body: {e}"))?;

    if !status.is_success() {
        if let Ok(env) = serde_json::from_str::<ApiEnvelope<serde_json::Value>>(&text) {
            if let Some(err) = env.error {
                return Err(err);
            }
        }
        return Err(format!("{context}: HTTP {status}"));
    }

    let env: ApiEnvelope<T> = serde_json::from_str(&text)
        .map_err(|e| format!("{context}: parse response: {e}"))?;
    env.into_data(context)
}

/// Login against the cloud and return the token plus the cloud user identity.
/// Used both for the normal "local login succeeded, fetch a JWT" path and for
/// first-run bootstrap.
async fn cloud_login(base: &str, email: &str, password: &str) -> Result<CloudLoginData, String> {
    let client = http_client()?;
    let res = client
        .post(endpoint(base, "/auth/login"))
        .json(&serde_json::json!({ "email": email, "password": password }))
        .send()
        .await
        .map_err(|e| format!("Cloud login: {e}"))?;

    parse_response::<CloudLoginData>(res, "Cloud login").await
}

pub async fn fetch_cloud_jwt(base: &str, email: &str, password: &str) -> Option<String> {
    cloud_login(base, email, password).await.ok().map(|d| d.token)
}

/// Extend a still-valid terminal session. Returns None on network failure or
/// when the token has already expired (the operator must sign in online).
pub async fn refresh_cloud_jwt(base: &str, jwt: &str) -> Option<String> {
    let client = http_client().ok()?;
    let res = client
        .post(endpoint(base, "/auth/refresh"))
        .bearer_auth(jwt)
        .send()
        .await
        .ok()?;
    parse_response::<RefreshData>(res, "Token refresh")
        .await
        .ok()
        .map(|d| d.token)
}

// ── Push ────────────────────────────────────────────────────────────────────

pub async fn push_dirty(
    pool: DbPool,
    base: String,
    device_id: String,
    restaurant_id: String,
    jwt: String,
) -> Result<PushOutcome, String> {
    let rid = restaurant_id.clone();
    let pool_fetch = pool.clone();
    let (orders, order_items, products) = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool_fetch.get().map_err(|e| e.to_string())?;
        Ok::<_, String>((
            fetch_dirty_orders(&*conn, &rid, BATCH_SIZE)?,
            fetch_dirty_order_items(&*conn, &rid, BATCH_SIZE)?,
            fetch_dirty_products(&*conn, &rid, BATCH_SIZE)?,
        ))
    })
    .await
    .map_err(|e| e.to_string())??;

    let total = orders.len() + order_items.len() + products.len();
    if total == 0 {
        return Ok(PushOutcome { pushed: 0, rejected: 0 });
    }

    let batch = PushBatch {
        device_id: device_id.clone(),
        restaurant_id: restaurant_id.clone(),
        orders,
        order_items,
        products,
    };

    let client = http_client()?;
    let res = client
        .post(endpoint(&base, "/sync/push"))
        .bearer_auth(&jwt)
        .json(&batch)
        .send()
        .await
        .map_err(|e| format!("Sync push: {e}"))?;

    let data: PushData = parse_response(res, "Sync push").await?;
    let rejected = data.rejected.len();
    for r in &data.rejected {
        eprintln!("[sync] rejected {}/{}: {}", r.entity, r.id, r.reason);
    }

    let pool2 = pool.clone();
    let server_ts = data.server_ts;
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = pool2.get().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        // Accepted rows plus every canonical row the server sent back. Stale
        // pushes and immutable-order replies are not listed in `synced`, and
        // must be marked clean before force-applying or the `_synced = 1`
        // guard in apply_* would discard the authoritative server state.
        let mut synced_orders = data.synced.orders.clone();
        let mut synced_items  = data.synced.order_items.clone();
        let mut synced_products = data.synced.products.clone();
        for row in &data.updates.orders      { synced_orders.push(row.id.clone()); }
        for row in &data.updates.order_items { synced_items.push(row.id.clone()); }
        for row in &data.updates.products    { synced_products.push(row.id.clone()); }

        // Rejections mean the local intent lost. Mark the row clean so it is
        // not retried on every sync, and rewind that entity's cursor so the
        // next pull replaces it with the server's canonical state.
        let mut rewind_orders = false;
        let mut rewind_items  = false;
        let mut rewind_products = false;
        for r in &data.rejected {
            match r.entity.as_str() {
                "orders" => { synced_orders.push(r.id.clone()); rewind_orders = true; }
                "orderItems" => { synced_items.push(r.id.clone()); rewind_items = true; }
                "products" => { synced_products.push(r.id.clone()); rewind_products = true; }
                _ => {}
            }
        }

        mark_synced(&tx, "orders", &synced_orders, server_ts)?;
        mark_synced(&tx, "order_items", &synced_items, server_ts)?;
        mark_synced(&tx, "products", &synced_products, server_ts)?;

        // Keep a durable dead-letter record so the UI can show exactly what
        // the server refused, and let an operator retry or dismiss it.
        for r in &data.rejected {
            crate::db::sync_issues::record(
                &tx, &restaurant_id, &r.entity, &r.id, &r.reason,
            )?;
        }

        // Canonical rows returned on conflict are authoritative: force-apply
        // them even when their updatedAt is not newer than the local row.
        let now = now_ms();
        apply_orders(&tx, &data.updates.orders, &restaurant_id, now)?;
        apply_order_items(&tx, &data.updates.order_items, &restaurant_id, now)?;
        apply_products(&tx, &data.updates.products, &restaurant_id, now)?;

        if rewind_orders   { set_cursor(&tx, "orders", 0, "")?; }
        if rewind_items    { set_cursor(&tx, "orderItems", 0, "")?; }
        if rewind_products { set_cursor(&tx, "products", 0, "")?; }

        tx.commit().map_err(|e| e.to_string())?;
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(PushOutcome { pushed: total, rejected })
}

// ── Pull ────────────────────────────────────────────────────────────────────

pub async fn pull_from_cloud(
    pool: DbPool,
    base: String,
    restaurant_id: String,
    jwt: String,
) -> Result<PullOutcome, String> {
    // Reference rows first: users/categories/products/tables must exist before
    // orders and line items reference them with foreign_keys=ON.
    let mut pulled = 0;

    for group in [REFERENCE_ENTITIES, TRANSACTION_ENTITIES] {
        let (n, _pages) = pull_group(
            pool.clone(), &base, &restaurant_id, &jwt, group,
        ).await?;
        pulled += n;
    }

    Ok(PullOutcome { pulled })
}

async fn pull_group(
    pool: DbPool,
    base: &str,
    restaurant_id: &str,
    jwt: &str,
    entities: &[&str],
) -> Result<(usize, usize), String> {
    let client = http_client()?;
    let mut total_rows = 0;
    let mut pages = 0;

    for _ in 0..MAX_PAGES {
        let pool_cursors = pool.clone();
        let group: Vec<String> = entities.iter().map(|s| s.to_string()).collect();
        let cursors = tauri::async_runtime::spawn_blocking(move || {
            let conn = pool_cursors.get().map_err(|e| e.to_string())?;
            let mut map = serde_json::Map::new();
            for entity in &group {
                let (updated_at, id) = get_cursor(&*conn, entity)?;
                map.insert(entity.clone(), serde_json::json!({
                    "updatedAt": updated_at,
                    "id": id,
                }));
            }
            Ok::<_, String>(serde_json::Value::Object(map).to_string())
        })
        .await
        .map_err(|e| e.to_string())??;

        let res = client
            .get(endpoint(base, "/sync/pull"))
            .bearer_auth(jwt)
            .query(&[
                ("cursors", cursors),
                ("limit", PAGE_LIMIT.to_string()),
                ("entities", entities.join(",")),
            ])
            .send()
            .await
            .map_err(|e| format!("Sync pull: {e}"))?;

        let data: PullData = parse_response(res, "Sync pull").await?;
        let row_count = data.changes.users.len()
            + data.changes.categories.len()
            + data.changes.products.len()
            + data.changes.tables.len()
            + data.changes.orders.len()
            + data.changes.order_items.len();

        let has_more = entities.iter().any(|entity| {
            data.next.get(*entity).map(|c| c.has_more).unwrap_or(false)
        });

        let pool_apply = pool.clone();
        let rid = restaurant_id.to_string();
        let next = data.next.clone();
        let entities_owned: Vec<String> = entities.iter().map(|s| s.to_string()).collect();
        tauri::async_runtime::spawn_blocking(move || {
            let mut conn = pool_apply.get().map_err(|e| e.to_string())?;
            let tx = conn.transaction().map_err(|e| e.to_string())?;

            // Deferred FKs let a single page contain a category and a product
            // that references it, or an order and its items.
            tx.execute_batch("PRAGMA defer_foreign_keys = ON;")
                .map_err(|e| e.to_string())?;

            let now = now_ms();
            apply_users(&tx, &data.changes.users, &rid, now)?;
            apply_categories(&tx, &data.changes.categories, &rid, now)?;
            apply_products(&tx, &data.changes.products, &rid, now)?;
            apply_tables(&tx, &data.changes.tables, &rid, now)?;
            apply_orders(&tx, &data.changes.orders, &rid, now)?;
            apply_order_items(&tx, &data.changes.order_items, &rid, now)?;

            // The cursor advances only if the whole page applied successfully.
            for entity in &entities_owned {
                if let Some(cursor) = next.get(entity) {
                    set_cursor(&tx, entity, cursor.updated_at, &cursor.id)?;
                }
            }

            tx.commit().map_err(|e| e.to_string())?;
            Ok::<_, String>(())
        })
        .await
        .map_err(|e| e.to_string())??;

        total_rows += row_count;
        pages += 1;
        if !has_more {
            break;
        }
    }

    Ok((total_rows, pages))
}

// ── Bootstrap ───────────────────────────────────────────────────────────────

pub async fn login_and_bootstrap(
    pool: DbPool,
    base: &str,
    email: &str,
    password: &str,
) -> Result<BootstrappedSession, String> {
    let login = cloud_login(base, email, password).await?;

    let client = http_client()?;
    let res = client
        .get(endpoint(base, "/sync/bootstrap"))
        .bearer_auth(&login.token)
        .send()
        .await
        .map_err(|e| format!("Bootstrap: {e}"))?;
    let data: BootstrapData = parse_response(res, "Bootstrap").await?;

    let own_id = login.user.id.clone();
    let password = password.to_string();
    let password_hash = tauri::async_runtime::spawn_blocking(move || {
        bcrypt::hash(password, 12)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Password hash: {e}"))?;

    let rid = login.user.restaurant_id.clone();
    let pool_apply = pool.clone();
    let own_id_apply = own_id.clone();
    let hash_apply = password_hash.clone();
    let server_ts = data.server_ts;
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = pool_apply.get().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;

        let now = now_ms();
        for user in &data.users {
            let mut row = user.clone();
            if row.id == own_id_apply {
                row.password_hash = Some(hash_apply.clone());
            } else if row.password_hash.as_deref().unwrap_or("").is_empty() {
                row.password_hash = Some(String::new());
            }
            apply_users(&tx, &[row], &rid, now)?;
        }

        apply_categories(&tx, &data.categories, &rid, now)?;
        apply_products(&tx, &data.products, &rid, now)?;
        apply_tables(&tx, &data.tables, &rid, now)?;
        apply_orders(&tx, &data.orders, &rid, now)?;
        apply_order_items(&tx, &data.order_items, &rid, now)?;

        // Everything up to the bootstrap snapshot is now local. Start pulls
        // after it; a row updated mid-bootstrap has a newer server timestamp
        // and will still be delivered.
        let start = if server_ts > 0 { server_ts } else { now_ms() };
        for entity in [
            "users", "categories", "products", "tables", "orders", "orderItems",
        ] {
            set_cursor(&tx, entity, start, "")?;
        }

        tx.commit().map_err(|e| e.to_string())?;
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;

    let pool_read = pool.clone();
    let own = own_id.clone();
    let local_user = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool_read.get().map_err(|e| e.to_string())?;
        crate::db::users::get_user(&*conn, &own).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(BootstrappedSession { user: local_user, jwt: login.token })
}

// ── Tauri commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn trigger_sync(
    auth: tauri::State<'_, crate::auth_state::AuthState>,
    config: tauri::State<'_, crate::config::AppConfig>,
    status: tauri::State<'_, crate::sync_state::SyncState>,
    pool: tauri::State<'_, DbPool>,
) -> Result<crate::error::ApiResponse<serde_json::Value>, String> {
    // A manual sync is also a good moment to extend a stale access token.
    if auth.jwt_needs_refresh(24 * 60 * 60 * 1000) {
        if let Some((_, _, jwt)) = auth.cloud_credentials() {
            if let Some(token) = refresh_cloud_jwt(&config.cloud_base, &jwt).await {
                auth.update_jwt(
                    token,
                    now_ms(),
                    &config.vault_path(),
                    &config.vault_key_material(),
                );
            }
        }
    }

    let Some((restaurant_id, device_id, jwt)) = auth.cloud_credentials() else {
        return Ok(crate::error::ApiResponse::err(
            "Offline: sign in online to sync, or wait for the next automatic retry",
        ));
    };

    status.begin();
    let p = pool.inner().clone();
    let result = sync_once(
        p, config.cloud_base.clone(), restaurant_id, device_id, jwt,
    ).await;

    match result {
        Ok((pushed, pulled, rejected)) => {
            status.success(pushed, pulled, rejected);
            Ok(crate::error::ApiResponse::ok(serde_json::json!({
                "pushed": pushed,
                "pulled": pulled,
                "rejected": rejected,
            })))
        }
        Err(err) => {
            status.failure(&err);
            Err(err)
        }
    }
}

/// One push-then-pull cycle. Shared by the manual command and the background
/// ticker so they cannot drift.
pub async fn sync_once(
    pool: DbPool,
    base: String,
    restaurant_id: String,
    device_id: String,
    jwt: String,
) -> Result<(usize, usize, usize), String> {
    let push = push_dirty(
        pool.clone(),
        base.clone(),
        device_id,
        restaurant_id.clone(),
        jwt.clone(),
    ).await?;

    let pull = pull_from_cloud(pool, base, restaurant_id, jwt).await?;

    Ok((push.pushed, pull.pulled, push.rejected))
}

// ── SQLite: dirty reads ────────────────────────────────────────────────────

fn fetch_dirty_orders(conn: &Connection, restaurant_id: &str, limit: usize) -> Result<Vec<WireOrder>, String> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, table_id, user_id, device_id, status, notes,
                apply_gst, subtotal_cents, tax_cents, total_cents,
                discount_cents, discount_reason, payment_method, tendered_cents,
                change_cents, invoice_number, refunded_cents, refunded_at,
                refund_reason, parent_order_id,
                paid_at, created_at, updated_at, deleted_at
         FROM orders
         WHERE restaurant_id = ?1 AND _synced = 0
         ORDER BY updated_at ASC LIMIT ?2",
    ).map_err(|e| e.to_string())?;

    let rows = stmt.query_map(params![restaurant_id, limit as i64], |r| {
        let apply_gst: i64 = r.get(7)?;
        Ok(WireOrder {
            id:             r.get(0)?,
            restaurant_id:  r.get(1)?,
            table_id:       r.get(2)?,
            user_id:        r.get(3)?,
            device_id:      r.get(4)?,
            status:         r.get(5)?,
            notes:          r.get(6)?,
            apply_gst:      apply_gst != 0,
            subtotal_cents: r.get(8)?,
            tax_cents:      r.get(9)?,
            total_cents:    r.get(10)?,
            discount_cents: r.get(11)?,
            discount_reason: r.get(12)?,
            payment_method: r.get(13)?,
            tendered_cents: r.get(14)?,
            change_cents:   r.get(15)?,
            invoice_number: r.get(16)?,
            refunded_cents: r.get(17)?,
            refunded_at:    r.get(18)?,
            refund_reason:  r.get(19)?,
            parent_order_id: r.get(20)?,
            paid_at:        r.get(21)?,
            created_at:     r.get(22)?,
            updated_at:     r.get(23)?,
            deleted_at:     r.get(24)?,
        })
    }).map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn fetch_dirty_order_items(conn: &Connection, restaurant_id: &str, limit: usize) -> Result<Vec<WireOrderItem>, String> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, order_id, product_id, device_id, quantity,
                unit_price_cents, product_name, tax_rate_pct, notes,
                created_at, updated_at, deleted_at
         FROM order_items
         WHERE restaurant_id = ?1 AND _synced = 0
         ORDER BY updated_at ASC LIMIT ?2",
    ).map_err(|e| e.to_string())?;

    let rows = stmt.query_map(params![restaurant_id, limit as i64], |r| Ok(WireOrderItem {
        id:               r.get(0)?,
        restaurant_id:    r.get(1)?,
        order_id:         r.get(2)?,
        product_id:       r.get(3)?,
        device_id:        r.get(4)?,
        quantity:         r.get(5)?,
        unit_price_cents: r.get(6)?,
        product_name:     r.get(7)?,
        tax_rate_pct:     r.get(8)?,
        notes:            r.get(9)?,
        created_at:       r.get(10)?,
        updated_at:       r.get(11)?,
        deleted_at:       r.get(12)?,
    })).map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn fetch_dirty_products(conn: &Connection, restaurant_id: &str, limit: usize) -> Result<Vec<WireProduct>, String> {
    let mut stmt = conn.prepare(
        "SELECT id, restaurant_id, category_id, name, description, price_cents,
                tax_rate_pct, is_available, image_url, created_at, updated_at, deleted_at
         FROM products
         WHERE restaurant_id = ?1 AND _synced = 0
         ORDER BY updated_at ASC LIMIT ?2",
    ).map_err(|e| e.to_string())?;

    let rows = stmt.query_map(params![restaurant_id, limit as i64], |r| {
        let available: i64 = r.get(7)?;
        Ok(WireProduct {
            id:            r.get(0)?,
            restaurant_id: r.get(1)?,
            category_id:   r.get(2)?,
            name:          r.get(3)?,
            description:   r.get(4)?,
            price_cents:   r.get(5)?,
            tax_rate_pct:  r.get(6)?,
            is_available:  available != 0,
            image_url:     r.get(8)?,
            created_at:    r.get(9)?,
            updated_at:    r.get(10)?,
            deleted_at:    r.get(11)?,
        })
    }).map_err(|e| e.to_string())?;

    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn mark_synced(conn: &Connection, table: &str, ids: &[String], synced_at: i64) -> Result<(), String> {
    // `table` is always one of the hard-coded literals above.
    for id in ids {
        let sql = format!("UPDATE {table} SET _synced = 1, synced_at = ?1 WHERE id = ?2");
        conn.execute(&sql, params![synced_at, id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ── SQLite: apply pulled rows ───────────────────────────────────────────────

fn check_tenant(row_rid: &str, expected: &str) -> Result<(), String> {
    if !row_rid.is_empty() && row_rid != expected {
        return Err("Server returned a row for another restaurant".into());
    }
    Ok(())
}

fn or_now(ts: i64) -> i64 {
    if ts > 0 { ts } else { now_ms() }
}

fn apply_users(conn: &Connection, rows: &[WireUser], rid: &str, now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        let created = or_now(row.created_at);
        let updated = or_now(row.updated_at);
        let hash = row.password_hash.clone().unwrap_or_default();
        let role = if row.role.is_empty() { "STAFF" } else { &row.role };
        conn.execute(
            "INSERT INTO users
                (id, restaurant_id, name, email, password_hash, role,
                 created_at, updated_at, deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id = excluded.restaurant_id,
                name          = excluded.name,
                email         = excluded.email,
                password_hash = CASE
                    WHEN excluded.password_hash <> '' THEN excluded.password_hash
                    ELSE users.password_hash
                END,
                role          = excluded.role,
                created_at    = excluded.created_at,
                updated_at    = excluded.updated_at,
                deleted_at    = excluded.deleted_at,
                _synced       = 1",
            params![
                row.id, rid, row.name, row.email, hash, role,
                created, updated, row.deleted_at
            ],
        ).map_err(|e| format!("Apply user {}: {e}", row.id))?;
        let _ = now;
    }
    Ok(())
}

fn apply_categories(conn: &Connection, rows: &[WireCategory], rid: &str, _now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        conn.execute(
            "INSERT INTO categories
                (id, restaurant_id, name, sort_order, created_at, updated_at, deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id = excluded.restaurant_id,
                name          = excluded.name,
                sort_order    = excluded.sort_order,
                created_at    = excluded.created_at,
                updated_at    = excluded.updated_at,
                deleted_at    = excluded.deleted_at,
                _synced       = 1",
            params![
                row.id, rid, row.name, row.sort_order,
                or_now(row.created_at), or_now(row.updated_at), row.deleted_at
            ],
        ).map_err(|e| format!("Apply category {}: {e}", row.id))?;
    }
    Ok(())
}

fn apply_products(conn: &Connection, rows: &[WireProduct], rid: &str, _now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        conn.execute(
            "INSERT INTO products
                (id, restaurant_id, category_id, name, description, price_cents,
                 tax_rate_pct, is_available, image_url, created_at, updated_at,
                 deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id = excluded.restaurant_id,
                category_id   = excluded.category_id,
                name          = excluded.name,
                description   = excluded.description,
                price_cents   = excluded.price_cents,
                tax_rate_pct  = excluded.tax_rate_pct,
                is_available  = excluded.is_available,
                image_url     = excluded.image_url,
                created_at    = excluded.created_at,
                updated_at    = excluded.updated_at,
                deleted_at    = excluded.deleted_at,
                _synced       = 1",
            params![
                row.id, rid, row.category_id, row.name, row.description,
                row.price_cents, row.tax_rate_pct, row.is_available as i64,
                row.image_url, or_now(row.created_at), or_now(row.updated_at),
                row.deleted_at
            ],
        ).map_err(|e| format!("Apply product {}: {e}", row.id))?;
    }
    Ok(())
}

fn apply_tables(conn: &Connection, rows: &[WireTable], rid: &str, _now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        conn.execute(
            "INSERT INTO restaurant_tables
                (id, restaurant_id, label, capacity, created_at, updated_at, deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id = excluded.restaurant_id,
                label         = excluded.label,
                capacity      = excluded.capacity,
                created_at    = excluded.created_at,
                updated_at    = excluded.updated_at,
                deleted_at    = excluded.deleted_at,
                _synced       = 1",
            params![
                row.id, rid, row.label, row.capacity,
                or_now(row.created_at), or_now(row.updated_at), row.deleted_at
            ],
        ).map_err(|e| format!("Apply table {}: {e}", row.id))?;
    }
    Ok(())
}

fn apply_orders(conn: &Connection, rows: &[WireOrder], rid: &str, _now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        // Ignore unknown statuses instead of crashing the whole page; the next
        // app release will understand new server states.
        let status = match OrderStatus::try_from(row.status.clone()) {
            Ok(s) => s.as_str().to_string(),
            Err(_) => continue,
        };
        conn.execute(
            "INSERT INTO orders
                (id, restaurant_id, table_id, user_id, device_id, status, notes,
                 apply_gst, subtotal_cents, tax_cents, total_cents,
                 discount_cents, discount_reason, payment_method, tendered_cents,
                 change_cents, invoice_number, refunded_cents, refunded_at,
                 refund_reason, parent_order_id,
                 paid_at, created_at, updated_at, deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,
                     ?17,?18,?19,?20,?21,?22,?23,?24,?25,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id  = excluded.restaurant_id,
                table_id       = excluded.table_id,
                user_id        = excluded.user_id,
                device_id      = excluded.device_id,
                status         = excluded.status,
                notes          = excluded.notes,
                apply_gst      = excluded.apply_gst,
                subtotal_cents = excluded.subtotal_cents,
                tax_cents      = excluded.tax_cents,
                total_cents    = excluded.total_cents,
                discount_cents = excluded.discount_cents,
                discount_reason = excluded.discount_reason,
                payment_method = excluded.payment_method,
                tendered_cents = excluded.tendered_cents,
                change_cents   = excluded.change_cents,
                invoice_number = excluded.invoice_number,
                refunded_cents = excluded.refunded_cents,
                refunded_at    = excluded.refunded_at,
                refund_reason  = excluded.refund_reason,
                parent_order_id = excluded.parent_order_id,
                paid_at        = excluded.paid_at,
                created_at     = excluded.created_at,
                updated_at     = excluded.updated_at,
                deleted_at     = excluded.deleted_at,
                _synced        = 1
             WHERE orders._synced = 1",
            params![
                row.id, rid, row.table_id, row.user_id,
                if row.device_id.is_empty() { "unknown" } else { &row.device_id },
                status, row.notes, row.apply_gst as i64,
                row.subtotal_cents, row.tax_cents, row.total_cents,
                row.discount_cents, row.discount_reason, row.payment_method,
                row.tendered_cents, row.change_cents, row.invoice_number,
                row.refunded_cents, row.refunded_at, row.refund_reason,
                row.parent_order_id, row.paid_at,
                or_now(row.created_at), or_now(row.updated_at), row.deleted_at
            ],
        ).map_err(|e| format!("Apply order {}: {e}", row.id))?;
    }
    Ok(())
}

fn apply_order_items(conn: &Connection, rows: &[WireOrderItem], rid: &str, _now: i64) -> Result<(), String> {
    for row in rows {
        check_tenant(&row.restaurant_id, rid)?;
        conn.execute(
            "INSERT INTO order_items
                (id, restaurant_id, order_id, product_id, device_id, quantity,
                 unit_price_cents, product_name, tax_rate_pct, notes,
                 created_at, updated_at, deleted_at, _synced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,1)
             ON CONFLICT(id) DO UPDATE SET
                restaurant_id    = excluded.restaurant_id,
                order_id         = excluded.order_id,
                product_id       = excluded.product_id,
                device_id        = excluded.device_id,
                quantity         = excluded.quantity,
                unit_price_cents = excluded.unit_price_cents,
                product_name     = excluded.product_name,
                tax_rate_pct     = excluded.tax_rate_pct,
                notes            = excluded.notes,
                created_at       = excluded.created_at,
                updated_at       = excluded.updated_at,
                deleted_at       = excluded.deleted_at,
                _synced          = 1
             WHERE order_items._synced = 1",
            params![
                row.id, rid, row.order_id, row.product_id,
                if row.device_id.is_empty() { "unknown" } else { &row.device_id },
                row.quantity, row.unit_price_cents, row.product_name,
                row.tax_rate_pct, row.notes,
                or_now(row.created_at), or_now(row.updated_at), row.deleted_at
            ],
        ).map_err(|e| format!("Apply order item {}: {e}", row.id))?;
    }
    Ok(())
}

// ── SQLite: cursors ────────────────────────────────────────────────────────

fn get_cursor(conn: &Connection, entity: &str) -> Result<(i64, String), String> {
    conn.query_row(
        "SELECT last_pulled_at, last_id FROM sync_checkpoints WHERE entity = ?1",
        params![entity],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .or_else(|_| Ok((0, String::new())))
}

fn set_cursor(conn: &Connection, entity: &str, updated_at: i64, id: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO sync_checkpoints(entity, last_pulled_at, last_id)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(entity) DO UPDATE SET
             last_pulled_at = excluded.last_pulled_at,
             last_id        = excluded.last_id",
        params![entity, updated_at, id],
    ).map_err(|e| format!("Update cursor {entity}: {e}"))?;
    Ok(())
}

/// Role parsing helper retained for bootstrap fallback code.
#[allow(dead_code)]
fn parse_role(raw: &str) -> Option<UserRole> {
    UserRole::try_from(raw.to_string()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::run_migrations;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        run_migrations(&conn).unwrap();
        conn.execute(
            "INSERT INTO users
                (id, restaurant_id, name, email, password_hash, role,
                 created_at, updated_at, _synced)
             VALUES ('u1','r1','Staff','s@example.com','hash','STAFF',1,1,1)",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO restaurant_tables
                (id, restaurant_id, label, capacity, created_at, updated_at, _synced)
             VALUES ('t1','r1','T-01',4,1,1,1)",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO products
                (id, restaurant_id, name, price_cents, tax_rate_pct,
                 created_at, updated_at, _synced)
             VALUES ('p1','r1','Tea',100,5,1,1,1)",
            [],
        ).unwrap();
        conn
    }

    fn order_row(notes: &str, updated_at: i64) -> WireOrder {
        WireOrder {
            id: "o1".into(), restaurant_id: "r1".into(),
            table_id: Some("t1".into()), user_id: "u1".into(),
            device_id: "d1".into(), status: "SENT_TO_KITCHEN".into(),
            notes: Some(notes.into()), apply_gst: true,
            subtotal_cents: 100, tax_cents: 5, total_cents: 105,
            discount_cents: 0, discount_reason: None, payment_method: None,
            tendered_cents: None, change_cents: None, invoice_number: None,
            refunded_cents: 0, refunded_at: None, refund_reason: None,
            parent_order_id: None,
            paid_at: None, created_at: 1, updated_at, deleted_at: None,
        }
    }

    fn item_row(quantity: i32, updated_at: i64) -> WireOrderItem {
        WireOrderItem {
            id: "i1".into(), restaurant_id: "r1".into(),
            order_id: "o1".into(), product_id: "p1".into(),
            device_id: "d1".into(), quantity,
            unit_price_cents: 100, product_name: "Tea".into(),
            tax_rate_pct: 5.0, notes: None,
            created_at: 1, updated_at, deleted_at: None,
        }
    }

    #[test]
    fn pull_never_overwrites_dirty_local_orders() {
        let conn = db();
        apply_orders(&conn, &[order_row("server old", 10)], "r1", 0).unwrap();
        conn.execute(
            "UPDATE orders
             SET notes = 'local edit', status = 'OPEN', updated_at = 20, _synced = 0
             WHERE id = 'o1'",
            [],
        ).unwrap();

        // A newer server row arrives while the local edit is still queued.
        apply_orders(&conn, &[order_row("server new", 30)], "r1", 0).unwrap();
        let (notes, status, dirty): (Option<String>, String, i64) = conn.query_row(
            "SELECT notes, status, _synced FROM orders WHERE id = 'o1'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(notes.as_deref(), Some("local edit"));
        assert_eq!(status, "OPEN");
        assert_eq!(dirty, 0);

        // Once pushed (marked clean), the server state applies normally.
        conn.execute("UPDATE orders SET _synced = 1 WHERE id = 'o1'", []).unwrap();
        apply_orders(&conn, &[order_row("server new", 30)], "r1", 0).unwrap();
        let (notes, status, dirty): (Option<String>, String, i64) = conn.query_row(
            "SELECT notes, status, _synced FROM orders WHERE id = 'o1'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!(notes.as_deref(), Some("server new"));
        assert_eq!(status, "SENT_TO_KITCHEN");
        assert_eq!(dirty, 1);
    }

    #[test]
    fn pull_never_overwrites_dirty_local_items_and_rejects_foreign_tenants() {
        let conn = db();
        apply_orders(&conn, &[order_row("server", 10)], "r1", 0).unwrap();
        apply_order_items(&conn, &[item_row(1, 10)], "r1", 0).unwrap();
        conn.execute(
            "UPDATE order_items SET quantity = 5, updated_at = 20, _synced = 0 WHERE id = 'i1'",
            [],
        ).unwrap();

        apply_order_items(&conn, &[item_row(2, 30)], "r1", 0).unwrap();
        let (quantity, dirty): (i64, i64) = conn.query_row(
            "SELECT quantity, _synced FROM order_items WHERE id = 'i1'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(quantity, 5);
        assert_eq!(dirty, 0);

        conn.execute("UPDATE order_items SET _synced = 1 WHERE id = 'i1'", []).unwrap();
        apply_order_items(&conn, &[item_row(2, 30)], "r1", 0).unwrap();
        let quantity: i64 = conn.query_row(
            "SELECT quantity FROM order_items WHERE id = 'i1'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(quantity, 2);

        let mut foreign = item_row(2, 30);
        foreign.restaurant_id = "other".into();
        assert!(apply_order_items(&conn, &[foreign], "r1", 0).is_err());
    }
}
