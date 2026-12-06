// src/config.rs
//
// Runtime configuration that must survive restarts. The cloud URL used to be
// a hard-coded production host; a terminal now resolves it from (in order):
//   1. LOCAL_RES_CLOUD_BASE environment variable
//   2. <app-data>/cloud_base.txt
//   3. http://localhost:4000 (developer default, never a fake domain)
//
// The same directory holds the per-installation device id and the persisted
// session so the sync ticker survives an app restart.

use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub data_dir:   PathBuf,
    pub cloud_base: String,
}

impl AppConfig {
    pub fn load(data_dir: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&data_dir)
            .map_err(|e| format!("Cannot create app data dir: {e}"))?;

        let env_base = std::env::var("LOCAL_RES_CLOUD_BASE").ok();
        let file_base = std::fs::read_to_string(data_dir.join("cloud_base.txt"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let cloud_base = env_base
            .or(file_base)
            .unwrap_or_else(|| "http://localhost:4000".to_string())
            .trim()
            .trim_end_matches('/')
            .to_string();

        Ok(Self { data_dir, cloud_base })
    }

    pub fn vault_path(&self) -> PathBuf {
        self.data_dir.join("session.hold")
    }

    /// Pre-Stronghold plaintext session file, migrated and removed on startup.
    pub fn legacy_session_path(&self) -> PathBuf {
        self.data_dir.join("session.json")
    }

    /// Stable installation material used to derive the vault key. Device id
    /// persists across restarts and is never synced.
    pub fn vault_key_material(&self) -> String {
        let device = self.device_id().unwrap_or_else(|_| "fallback-device".to_string());
        format!("local-res|{device}|session-v1")
    }

    pub fn device_id(&self) -> Result<String, String> {
        let path = self.data_dir.join("device_id");
        if let Ok(existing) = std::fs::read_to_string(&path) {
            let trimmed = existing.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        let id = format!("dev_{}", cuid2::cuid());
        write_private(&path, id.as_bytes())?;
        Ok(id)
    }

    #[allow(dead_code)] // reserved for the terminal settings UI
    pub fn set_cloud_base(&self, base: &str) -> Result<String, String> {
        let clean = base.trim().trim_end_matches('/').to_string();
        if !(clean.starts_with("http://") || clean.starts_with("https://")) {
            return Err("Cloud URL must start with http:// or https://".into());
        }
        write_private(&self.data_dir.join("cloud_base.txt"), clean.as_bytes())?;
        Ok(clean)
    }
}

/// Write a file that only the current user can read. Session material and
/// device identity must not be world-readable.
pub fn write_private(path: &Path, contents: &[u8]) -> Result<(), String> {
    std::fs::write(path, contents).map_err(|e| format!("Write {}: {e}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(path, perms)
            .map_err(|e| format!("Chmod {}: {e}", path.display()))?;
    }

    Ok(())
}
