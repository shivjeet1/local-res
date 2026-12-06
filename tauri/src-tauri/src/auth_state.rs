// src/auth_state.rs
//
// Process-lifetime session holder plus encrypted persistence.
//
// The persisted copy lives in a Stronghold vault (<app-data>/session.hold),
// not plaintext. The vault key is derived with Argon2 from the installation's
// device id plus a fixed application pepper, so an unattended terminal can
// restore its session after a restart without prompting for a passphrase.
// The old 0600 `session.json` file is migrated on first launch and removed.

use std::path::Path;
use std::sync::Mutex;
use argon2::Argon2;
use serde::{Deserialize, Serialize};
use tauri_plugin_stronghold::stronghold::Stronghold;

use crate::models::user::User;

const VAULT_CLIENT: &[u8] = b"pos-terminal";
const SESSION_KEY:  &[u8] = b"session";
const VAULT_SALT:   &[u8] = b"local-res-session-vault-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub user:          User,
    pub restaurant_id: String,
    pub device_id:     String,
    pub jwt:           Option<String>,
    /// Epoch milliseconds when `jwt` was obtained/refreshed. Older session
    /// files predate this field, so a missing value is treated as stale.
    #[serde(default)]
    pub jwt_issued_at: Option<i64>,
}

#[derive(Default)]
pub struct AuthState(pub Mutex<Option<SessionInfo>>);

/// Derive the vault key from stable installation material. Argon2 makes the
/// on-disk vault expensive to brute-force even though the input is not a
/// user-chosen password.
fn derive_vault_key(material: &str) -> Vec<u8> {
    let mut output = vec![0u8; 32];
    Argon2::default()
        .hash_password_into(material.as_bytes(), VAULT_SALT, &mut output)
        .expect("Argon2 key derivation failed");
    output
}

fn open_vault(path: &Path, key_material: &str) -> Option<Stronghold> {
    Stronghold::new(path, derive_vault_key(key_material)).ok()
}

impl AuthState {
    pub fn set(&self, session: SessionInfo) {
        let mut guard = self.0.lock().expect("auth state mutex poisoned");
        *guard = Some(session);
    }

    pub fn clear(&self) {
        let mut guard = self.0.lock().expect("auth state mutex poisoned");
        *guard = None;
    }

    pub fn get(&self) -> Option<SessionInfo> {
        self.0.lock().expect("auth state mutex poisoned").clone()
    }

    /// Convenience for the sync ticker: only returns Some when there's both
    /// an active session AND a usable cloud JWT.
    pub fn cloud_credentials(&self) -> Option<(String, String, String)> {
        let session = self.get()?;
        let jwt = session.jwt?;
        Some((session.restaurant_id, session.device_id, jwt))
    }

    /// A terminal that stays online should never be logged out by the 7-day
    /// access-token TTL. Refresh daily, and refresh immediately when a session
    /// from an older app version has no issuance timestamp.
    pub fn jwt_needs_refresh(&self, max_age_ms: i64) -> bool {
        let Some(session) = self.get() else { return false; };
        if session.jwt.is_none() { return false; }
        match session.jwt_issued_at {
            Some(issued) => crate::db::now_ms().saturating_sub(issued) >= max_age_ms,
            None => true,
        }
    }

    pub fn update_jwt(&self, token: String, issued_at: i64, path: &Path, key_material: &str) {
        {
            let mut guard = self.0.lock().expect("auth state mutex poisoned");
            let Some(session) = guard.as_mut() else { return; };
            session.jwt = Some(token);
            session.jwt_issued_at = Some(issued_at);
        }
        self.save(path, key_material);
    }

    /// Load a session from the Stronghold vault. Returns None when the vault
    /// does not exist, the key is wrong, or the payload is corrupt.
    pub fn load(path: &Path, key_material: &str) -> Option<SessionInfo> {
        let vault = open_vault(path, key_material)?;
        let client = vault.load_client(VAULT_CLIENT).ok()?;
        let raw = client.store().get(SESSION_KEY).ok()??;
        serde_json::from_slice::<SessionInfo>(&raw).ok()
    }

    /// One-time migration from the pre-Stronghold plaintext file.
    pub fn load_legacy(path: &Path) -> Option<SessionInfo> {
        let raw = std::fs::read_to_string(path).ok()?;
        serde_json::from_str::<SessionInfo>(&raw).ok()
    }

    /// Best-effort encrypted persistence. A failure to write the vault must not
    /// make an otherwise valid login fail.
    pub fn save(&self, path: &Path, key_material: &str) {
        let Some(session) = self.get() else { return; };
        let Ok(raw) = serde_json::to_vec(&session) else { return; };
        let Some(vault) = open_vault(path, key_material) else { return; };

        let client = match vault.load_client(VAULT_CLIENT) {
            Ok(client) => client,
            Err(_) => match vault.create_client(VAULT_CLIENT) {
                Ok(client) => client,
                Err(_) => return,
            },
        };
        if client.store().insert(SESSION_KEY.to_vec(), raw, None).is_err() {
            return;
        }
        let _ = vault.save();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
    }

    pub fn clear_persisted(path: &Path) {
        let _ = std::fs::remove_file(path);
    }
}
