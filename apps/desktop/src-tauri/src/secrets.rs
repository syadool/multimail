//! Credential storage. Production uses the OS keychain (macOS Keychain,
//! Windows Credential Manager, Secret Service on Linux); tests use memory.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::error::{AppError, AppResult};

const SERVICE: &str = "app.multimail.desktop";

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> AppResult<Option<String>>;
    fn set(&self, key: &str, value: &str) -> AppResult<()>;
    fn delete(&self, key: &str) -> AppResult<()>;
}

/// Secret key naming: one entry per account and purpose.
pub fn password_key(account_id: &str) -> String {
    format!("{account_id}:password")
}
pub fn refresh_token_key(account_id: &str) -> String {
    format!("{account_id}:refresh_token")
}

pub struct KeyringStore;

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> AppResult<Option<String>> {
        let entry =
            keyring::Entry::new(SERVICE, key).map_err(|e| AppError::Secret(e.to_string()))?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(AppError::Secret(e.to_string())),
        }
    }

    fn set(&self, key: &str, value: &str) -> AppResult<()> {
        keyring::Entry::new(SERVICE, key)
            .and_then(|e| e.set_password(value))
            .map_err(|e| AppError::Secret(e.to_string()))
    }

    fn delete(&self, key: &str) -> AppResult<()> {
        let entry =
            keyring::Entry::new(SERVICE, key).map_err(|e| AppError::Secret(e.to_string()))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(AppError::Secret(e.to_string())),
        }
    }
}

#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

impl SecretStore for MemoryStore {
    fn get(&self, key: &str) -> AppResult<Option<String>> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> AppResult<()> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn delete(&self, key: &str) -> AppResult<()> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

/// Refresh token for the multimail service (passkey sign-in).
pub const CLOUD_REFRESH_KEY: &str = "cloud:refresh_token";
