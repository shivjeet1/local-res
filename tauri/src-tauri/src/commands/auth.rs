// src-tauri/src/commands/auth.rs
//
// Local-first login with a first-run cloud bootstrap:
//   * local SQLite user + password is the offline source of truth;
//   * if no local user exists (fresh terminal), authenticate online, import
//     users/menu/tables/open orders, then log in locally;
//   * a cloud JWT is fetched best-effort on every successful local login so
//     the sync engine can run. Offline login remains possible.
//
// The per-installation device id and the session are persisted under app data
// so the sync ticker survives a restart.

use tauri::State;
use bcrypt::verify;
use crate::auth_state::{AuthState, SessionInfo};
use crate::config::AppConfig;
use crate::db::{users as db, DbPool};
use crate::error::{ApiResponse, PosError};
use crate::models::user::{AuthPayload, AuthResult, User};
use crate::sync;

type Res<T> = Result<ApiResponse<T>, String>;

/// invoke('auth_user', { payload: { email, password } })
#[tauri::command]
pub async fn auth_user(
    payload: AuthPayload,
    pool: State<'_, DbPool>,
    auth: State<'_, AuthState>,
    config: State<'_, AppConfig>,
) -> Res<AuthResult> {
    let email = payload.email.trim().to_lowercase();
    let password = payload.password.clone();
    if email.is_empty() || password.is_empty() {
        return Ok(ApiResponse::err("Email and password required"));
    }

    let device_id = config.device_id()?;
    let pool_inner = pool.inner().clone();
    let email_for_lookup = email.clone();

    let local = tauri::async_runtime::spawn_blocking(move || {
        let conn = pool_inner.get().map_err(|e| e.to_string())?;
        match db::get_user_with_hash(&*conn, &email_for_lookup) {
            Ok(pair) => Ok::<_, String>(Some(pair)),
            Err(PosError::NotFound(_)) => Ok(None),
            Err(err) => Err(err.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    let local_valid = if let Some((_user, hash)) = &local {
        let password = password.clone();
        let hash = hash.clone();
        tauri::async_runtime::spawn_blocking(move || {
            verify(&password, &hash).unwrap_or(false)
        })
        .await
        .map_err(|e| e.to_string())?
    } else {
        false
    };

    let (user, jwt) = if local_valid {
        let user = local.unwrap().0;
        // Best-effort: local login still works offline. A 401 here (password
        // changed in the cloud) simply leaves the device offline until the
        // operator re-authenticates online.
        let jwt = sync::fetch_cloud_jwt(&config.cloud_base, &email, &password).await;
        (user, jwt)
    } else {
        // Fresh terminal or local password out of date. The cloud is the
        // authority; bootstrap imports the account (with a fresh local hash)
        // plus the reference data needed to work offline immediately.
        match sync::login_and_bootstrap(
            pool.inner().clone(),
            &config.cloud_base,
            &email,
            &password,
        )
        .await
        {
            Ok(bootstrapped) => (bootstrapped.user, Some(bootstrapped.jwt)),
            Err(err) => {
                return Ok(ApiResponse::err(format!(
                    "Invalid credentials or server unreachable ({err})"
                )));
            }
        }
    };

    let session = SessionInfo {
        user: user.clone(),
        restaurant_id: user.restaurant_id.clone(),
        device_id: device_id.clone(),
        jwt: jwt.clone(),
        jwt_issued_at: jwt.as_ref().map(|_| crate::db::now_ms()),
    };
    auth.set(session);
    auth.save(&config.vault_path(), &config.vault_key_material());

    Ok(ApiResponse::ok(AuthResult {
        user,
        token: jwt,
        device_id,
    }))
}

/// invoke('get_current_user')
/// Reads the in-memory session set by auth_user or restored at startup.
#[tauri::command]
pub async fn get_current_user(auth: State<'_, AuthState>) -> Res<User> {
    match auth.get() {
        Some(session) => Ok(ApiResponse::ok(session.user)),
        None => Ok(ApiResponse::err("No active session")),
    }
}

/// invoke('refresh_session')
/// Extends the cloud JWT while it is still valid. The UI calls this on a timer
/// so a terminal that is opened regularly never hits the 7-day expiry.
#[tauri::command]
pub async fn refresh_session(
    auth: State<'_, AuthState>,
    config: State<'_, AppConfig>,
) -> Res<String> {
    let Some(session) = auth.get() else {
        return Ok(ApiResponse::err("Not logged in"));
    };
    let Some(jwt) = session.jwt else {
        return Ok(ApiResponse::err("Offline session: sign in online to enable sync"));
    };

    match sync::refresh_cloud_jwt(&config.cloud_base, &jwt).await {
        Some(token) => {
            auth.update_jwt(
                token.clone(),
                crate::db::now_ms(),
                &config.vault_path(),
                &config.vault_key_material(),
            );
            Ok(ApiResponse::ok(token))
        }
        None => Ok(ApiResponse::err(
            "Could not refresh the session; sign in online again",
        )),
    }
}

/// invoke('logout')
#[tauri::command]
pub async fn logout(
    auth: State<'_, AuthState>,
    config: State<'_, AppConfig>,
) -> Res<()> {
    auth.clear();
    AuthState::clear_persisted(&config.vault_path());
    AuthState::clear_persisted(&config.legacy_session_path());
    Ok(ApiResponse::ok(()))
}
