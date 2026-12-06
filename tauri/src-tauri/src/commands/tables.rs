// src-tauri/src/commands/tables.rs
use tauri::State;
use crate::auth_state::AuthState;
use crate::db::{tables as db, DbPool};
use crate::error::ApiResponse;
use crate::models::product::RestaurantTable;

type Res<T> = Result<ApiResponse<T>, String>;

#[tauri::command]
pub async fn fetch_tables(
    restaurant_id: Option<String>,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Vec<RestaurantTable>> {
    let _ = restaurant_id;
    let restaurant_id = auth
        .get()
        .ok_or_else(|| "Not logged in".to_string())?
        .restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::list_tables(&*conn, &restaurant_id)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
