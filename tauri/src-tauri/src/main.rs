// src-tauri/src/main.rs
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth_state;
mod commands;
mod config;
mod db;
mod error;
mod models;
mod sync;
mod sync_state;
mod sync_trigger;

use std::time::Duration;
use tauri::Manager;
use auth_state::AuthState;
use config::AppConfig;
use sync_state::SyncState;
use sync_trigger::SyncTrigger;

fn main() {
    tauri::Builder::default()
        .plugin(
            tauri_plugin_stronghold::Builder::new(|password| {
                argon2_derive_key(password.as_bytes().to_vec())
            })
            .build(),
        )
        .setup(|app| {
            // ── Runtime config / data dir ────────────────────────────────
            let data_dir = app.path().app_data_dir()?;
            let config = AppConfig::load(data_dir)
                .map_err(|e| Box::<dyn std::error::Error>::from(e))?;
            app.manage(config.clone());

            // ── Database ─────────────────────────────────────────────────
            let pool = db::init_pool(&config.data_dir.join("pos.db"))
                .map_err(|e| Box::<dyn std::error::Error>::from(e))?;
            app.manage(pool.clone());

            // ── Auth state (restored from the encrypted vault) ───────────
            let auth = AuthState::default();
            let key_material = config.vault_key_material();
            if let Some(session) = AuthState::load(&config.vault_path(), &key_material) {
                auth.set(session);
            } else if let Some(legacy) = AuthState::load_legacy(&config.legacy_session_path()) {
                // Migrate the plaintext session exactly once, then delete it.
                auth.set(legacy);
                auth.save(&config.vault_path(), &key_material);
                AuthState::clear_persisted(&config.legacy_session_path());
            }
            app.manage(auth);

            // ── Sync status (observed by the UI) ─────────────────────────
            app.manage(SyncState::default());

            // ── Debounce channel (trigger-on-write) ──────────────────────
            // Commands that mutate local data call trigger.send(()) so a
            // sync cycle starts ~1 s after the write, not up to 30 s later.
            let (tx, mut rx) = tokio::sync::mpsc::channel::<()>(8);
            app.manage(SyncTrigger(tx));

            // ── Background sync task ─────────────────────────────────────
            let pool_tick = pool.clone();
            let auth_handle = app.handle().clone();
            let config_tick = config.clone();

            tauri::async_runtime::spawn(async move {
                // 30 s baseline ticker — fires even with no write activity,
                // so an idle terminal eventually catches up.
                let mut interval = tokio::time::interval(Duration::from_secs(30));
                // After a write arrives on `rx`, wait this long before
                // syncing. Coalesces rapid-fire writes (e.g. adding several
                // items to an order one by one) into a single sync round.
                const DEBOUNCE: Duration = Duration::from_millis(1_200);

                loop {
                    // Wait for either a write trigger or the periodic tick,
                    // whichever comes first.
                    let triggered = tokio::select! {
                        _ = rx.recv() => true,
                        _ = interval.tick() => false,
                    };

                    if triggered {
                        // Drain any extra messages that piled up during the
                        // debounce window, then wait out the window so we
                        // don't spam the cloud on every keystroke.
                        while rx.try_recv().is_ok() {}
                        tokio::time::sleep(DEBOUNCE).await;
                        // Drain again in case more arrived during sleep.
                        while rx.try_recv().is_ok() {}
                    }

                    // Extend the access token daily so a terminal that is used
                    // regularly never loses cloud sync to the 7-day TTL.
                    const JWT_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
                    let auth_state = auth_handle.state::<AuthState>();
                    if auth_state.jwt_needs_refresh(JWT_MAX_AGE_MS) {
                        if let Some((_, _, jwt)) = auth_state.cloud_credentials() {
                            match sync::refresh_cloud_jwt(&config_tick.cloud_base, &jwt).await {
                                Some(token) => auth_state.update_jwt(
                                    token,
                                    crate::db::now_ms(),
                                    &config_tick.vault_path(),
                                    &config_tick.vault_key_material(),
                                ),
                                None => eprintln!("[sync] token refresh failed; will retry"),
                            }
                        }
                    }

                    // Read current credentials — if offline or not logged in
                    // yet, skip this tick silently (correct offline behavior).
                    let Some((restaurant_id, device_id, jwt)) =
                        auth_state.cloud_credentials()
                    else {
                        continue;
                    };

                    let status = auth_handle.state::<SyncState>();
                    status.begin();

                    // Push then pull in one cycle. Push first so the cloud
                    // has our latest rows before we pull.
                    match sync::sync_once(
                        pool_tick.clone(),
                        config_tick.cloud_base.clone(),
                        restaurant_id,
                        device_id,
                        jwt,
                    ).await {
                        Ok((pushed, pulled, rejected)) => {
                            status.success(pushed, pulled, rejected);
                            if pushed > 0 || pulled > 0 {
                                println!("[sync] pushed {pushed}, pulled {pulled}, rejected {rejected}");
                            }
                        }
                        Err(err) => {
                            eprintln!("[sync] error: {err}");
                            status.failure(err);
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::auth::auth_user,
            commands::auth::get_current_user,
            commands::auth::refresh_session,
            commands::auth::logout,
            commands::products::fetch_menu,
            commands::products::create_product,
            commands::products::delete_product,
            commands::tables::fetch_tables,
            commands::orders::list_open_orders,
            commands::orders::list_recent_orders,
            commands::orders::get_order,
            commands::orders::save_order_locally,
            commands::orders::add_order_item,
            commands::orders::update_order_item,
            commands::orders::remove_order_item,
            commands::orders::update_order_status,
            commands::orders::toggle_order_gst,
            commands::orders::update_order_notes,
            commands::orders::pay_order,
            commands::orders::discount_order,
            commands::orders::split_order,
            commands::orders::refund_order,
            commands::orders::void_order,
            commands::sync_issues::list_sync_rejections,
            commands::sync_issues::retry_sync_rejection,
            commands::sync_issues::dismiss_sync_rejection,
            sync::trigger_sync,
            sync_state::get_sync_status,
            commands::printer::print_receipt,
            commands::export::export_orders_csv,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri app failed to start");
}

fn argon2_derive_key(password: Vec<u8>) -> Vec<u8> {
    use argon2::Argon2;
    let salt = b"pos_terminal_salt_v1";
    let mut output = vec![0u8; 32];
    Argon2::default()
        .hash_password_into(&password, salt, &mut output)
        .expect("Argon2 key derivation failed");
    output
}
