// src/auth_state.rs
//
// Process-lifetime session holder plus a small persisted copy.
//
// The long-term plan is to encrypt the token in Stronghold. Until that lands,
// the session is written to <app-data>/session.json with 0600 permissions so
// the background sync ticker keeps working after an app restart instead of
// silently going offline until the next manual login.

use std::path::Path;
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use crate::models::user::User;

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

    pub fn update_jwt(&self, token: String, issued_at: i64, path: &Path) {
        {
            let mut guard = self.0.lock().expect("auth state mutex poisoned");
            let Some(session) = guard.as_mut() else { return; };
            session.jwt = Some(token);
            session.jwt_issued_at = Some(issued_at);
        }
        self.save(path);
    }

    pub fn load(path: &Path) -> Option<SessionInfo> {
        let raw = std::fs::read_to_string(path).ok()?;
        serde_json::from_str::<SessionInfo>(&raw).ok()
    }

    /// Best-effort persistence. A failure to write the session must not make
    /// an otherwise valid login fail.
    pub fn save(&self, path: &Path) {
        let Some(session) = self.get() else { return; };
        if let Ok(raw) = serde_json::to_vec(&session) {
            let _ = crate::config::write_private(path, &raw);
        }
    }

    pub fn clear_persisted(path: &Path) {
        let _ = std::fs::remove_file(path);
    }
}
