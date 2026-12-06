// src-tauri/src/commands/sync_issues.rs
//
// Operator-facing dead-letter queue for rejected sync rows.

use tauri::State;
use crate::auth_state::AuthState;
use crate::db::{sync_issues as db, DbPool};
use crate::error::ApiResponse;
use crate::models::order::SyncRejection;
use crate::sync_trigger::SyncTrigger;

type Res<T> = Result<ApiResponse<T>, String>;

#[tauri::command]
pub async fn list_sync_rejections(
    include_dismissed: Option<bool>,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Vec<SyncRejection>> {
    let restaurant_id = auth
        .get()
        .ok_or_else(|| "Not logged in".to_string())?
        .restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::list(&*conn, &restaurant_id, include_dismissed.unwrap_or(false))
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn retry_sync_rejection(
    rejection_id: i64,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
    trigger: State<'_, SyncTrigger>,
) -> Res<()> {
    let restaurant_id = auth
        .get()
        .ok_or_else(|| "Not logged in".to_string())?
        .restaurant_id;
    let pool = pool.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::retry(&*conn, &restaurant_id, rejection_id)
            .map(|_| ApiResponse::ok(()))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?;
    if result.is_ok() { trigger.0.try_send(()).ok(); }
    result
}

#[tauri::command]
pub async fn dismiss_sync_rejection(
    rejection_id: i64,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<()> {
    let restaurant_id = auth
        .get()
        .ok_or_else(|| "Not logged in".to_string())?
        .restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::dismiss(&*conn, &restaurant_id, rejection_id)
            .map(|_| ApiResponse::ok(()))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
