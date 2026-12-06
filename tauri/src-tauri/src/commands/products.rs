// src-tauri/src/commands/products.rs
use tauri::State;
use crate::auth_state::AuthState;
use crate::db::{products as db, DbPool};
use crate::error::ApiResponse;
use crate::models::product::{CreateProductPayload, Product};
use crate::models::user::UserRole;

type Res<T> = Result<ApiResponse<T>, String>;

fn session(auth: &State<'_, AuthState>) -> Result<crate::auth_state::SessionInfo, String> {
    auth.get().ok_or_else(|| "Not logged in".to_string())
}

#[tauri::command]
pub async fn fetch_menu(
    restaurant_id: Option<String>,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<serde_json::Value> {
    // Tenant always comes from the authenticated session; the UI argument is
    // accepted only for backwards-compatible command payloads.
    let _ = restaurant_id;
    let restaurant_id = session(&auth)?.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        let categories = db::list_categories(&*conn, &restaurant_id).map_err(|e| e.to_string())?;
        let products   = db::list_products(&*conn, &restaurant_id).map_err(|e| e.to_string())?;
        Ok(ApiResponse::ok(serde_json::json!({
            "categories": categories,
            "products":   products,
        })))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_product(
    restaurant_id: Option<String>,
    payload: CreateProductPayload,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<Product> {
    let _ = restaurant_id;
    let session = session(&auth)?;
    if !matches!(session.user.role, UserRole::Admin) {
        return Ok(ApiResponse::err("Only an admin can manage the menu"));
    }
    let restaurant_id = session.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::create_product(&*conn, &restaurant_id, &payload)
            .map(ApiResponse::ok)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_product(
    id: String,
    auth: State<'_, AuthState>,
    pool: State<'_, DbPool>,
) -> Res<()> {
    let session = session(&auth)?;
    if !matches!(session.user.role, UserRole::Admin) {
        return Ok(ApiResponse::err("Only an admin can manage the menu"));
    }
    let restaurant_id = session.restaurant_id;
    let pool = pool.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get().map_err(|e| e.to_string())?;
        db::delete_product(&*conn, &restaurant_id, &id)
            .map(|_| ApiResponse::ok(()))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}
