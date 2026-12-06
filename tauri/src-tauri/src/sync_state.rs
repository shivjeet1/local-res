// src/sync_state.rs
//
// Observable sync status for the UI. The background ticker and the manual
// "sync now" command both write here; the POS shell polls it so staff can see
// whether the terminal is caught up, offline, or erroring.

use std::sync::Mutex;
use serde::Serialize;

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub syncing:        bool,
    pub last_attempt_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub last_error:      Option<String>,
    pub last_pushed:     usize,
    pub last_pulled:     usize,
    pub last_rejected:   usize,
}

#[derive(Default)]
pub struct SyncState(pub Mutex<SyncStatus>);

impl SyncState {
    pub fn snapshot(&self) -> SyncStatus {
        self.0.lock().expect("sync state mutex poisoned").clone()
    }

    pub fn begin(&self) {
        let mut s = self.0.lock().expect("sync state mutex poisoned");
        s.syncing = true;
        s.last_attempt_at = Some(crate::db::now_ms());
        s.last_error = None;
    }

    pub fn success(&self, pushed: usize, pulled: usize, rejected: usize) {
        let mut s = self.0.lock().expect("sync state mutex poisoned");
        s.syncing = false;
        s.last_success_at = Some(crate::db::now_ms());
        s.last_pushed = pushed;
        s.last_pulled = pulled;
        s.last_rejected = rejected;
        s.last_error = None;
    }

    pub fn failure(&self, error: impl Into<String>) {
        let mut s = self.0.lock().expect("sync state mutex poisoned");
        s.syncing = false;
        s.last_error = Some(error.into());
    }
}

#[tauri::command]
pub fn get_sync_status(
    state: tauri::State<'_, SyncState>,
) -> crate::error::ApiResponse<SyncStatus> {
    crate::error::ApiResponse::ok(state.snapshot())
}
