// src-tauri/src/commands/orders.rs
use tauri::State;
use crate::auth_state::{AuthState, SessionInfo};
use crate::db::{orders as db, DbPool};
use crate::error::ApiResponse;
use crate::models::order::{
    AddItemPayload, CreateOrderPayload, DiscountOrderPayload, Order, PayOrderPayload,
    RefundOrderPayload, SplitOrderPayload, UpdateOrderItemPayload,
    UpdateOrderNotesPayload, UpdateOrderStatusPayload,
};
use crate::sync_trigger::SyncTrigger;

type Res<T> = Result<ApiResponse<T>, String>;

fn session(auth: &State<'_, AuthState>) -> Result<SessionInfo, String> {
    auth.get().ok_or_else(|| "Not logged in".to_string())
}

#[tauri::command]
pub async fn list_open_orders(
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Vec<Order>> {
    let restaurant_id = session(&auth)?.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::list_open_orders(&*conn, &restaurant_id)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_recent_orders(
    limit: Option<i64>,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Vec<Order>> {
    let restaurant_id = session(&auth)?.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::list_recent_orders(&*conn, &restaurant_id, limit.unwrap_or(50).clamp(1, 200))
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_order(
    id: String,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Order> {
    let restaurant_id = session(&auth)?.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::get_order_for_restaurant(&*conn, &restaurant_id, &id)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_order_locally(
    payload: CreateOrderPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::create_order(
            &*conn,
            &session.restaurant_id,
            &session.user.id,
            &session.device_id,
            &payload,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn add_order_item(
    payload: AddItemPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::add_item(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &session.device_id,
            &payload,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn update_order_item(
    payload: UpdateOrderItemPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::update_item(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &payload.order_id,
            &payload.item_id,
            payload.quantity,
            payload.notes,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn remove_order_item(
    order_id: String,
    item_id: String,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::remove_item(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &order_id,
            &item_id,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn toggle_order_gst(
    payload: serde_json::Value,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let order_id = payload.get("orderId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let apply_gst = payload.get("applyGst").and_then(|v| v.as_bool()).unwrap_or(true);
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::toggle_order_gst(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &order_id,
            apply_gst,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn update_order_notes(
    payload: UpdateOrderNotesPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::update_order_notes(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &payload.order_id,
            payload.notes,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn update_order_status(
    payload: UpdateOrderStatusPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::update_order_status(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            &payload,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn pay_order(
    payload: PayOrderPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::pay_order(&*conn, &session.restaurant_id, &session.user.role, &payload)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn discount_order(
    payload: DiscountOrderPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::discount_order(&*conn, &session.restaurant_id, &session.user.role, &payload)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn split_order(
    payload: SplitOrderPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::split_order(
            &*conn,
            &session.restaurant_id,
            &session.user.role,
            payload.device_id.as_deref().unwrap_or(&session.device_id),
            &session.user.id,
            &payload,
        )
        .map(ApiResponse::ok)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn refund_order(
    payload: RefundOrderPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<Order> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::refund_order(&*conn, &session.restaurant_id, &session.user.role, &payload)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn void_order(
    order_id: String,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<()> {
    let session = session(&auth)?;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::void_order(&*conn, &session.restaurant_id, &session.user.role, &order_id)
            .map(|_| ApiResponse::ok(()))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}
