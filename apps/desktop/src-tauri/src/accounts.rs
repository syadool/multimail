//! Mail account configuration. Passwords and OAuth refresh tokens are NOT part
//! of this struct; they live in the OS keychain (see [`crate::secrets`]).

use serde::{Deserialize, Serialize};

use crate::providers::{Address, ProviderKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Security {
    /// Implicit TLS (IMAPS 993, SMTPS 465).
    Tls,
    /// Plain connection upgraded with STARTTLS (IMAP 143, SMTP 587).
    StartTls,
    /// No encryption. Only allowed for localhost (testing).
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerSettings {
    pub host: String,
    pub port: u16,
    pub security: Security,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImapSettings {
    pub imap: ServerSettings,
    pub smtp: ServerSettings,
    pub username: String,
}

impl ImapSettings {
    pub fn validate(&self) -> Result<(), String> {
        for s in [&self.imap, &self.smtp] {
            if s.host.trim().is_empty() {
                return Err("host is required".into());
            }
            if s.port == 0 {
                return Err("port is required".into());
            }
            if s.security == Security::None && !is_loopback(&s.host) {
                return Err("unencrypted connections are only allowed to localhost".into());
            }
        }
        if self.username.trim().is_empty() {
            return Err("username is required".into());
        }
        Ok(())
    }
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub kind: ProviderKind,
    pub email: String,
    pub display_name: Option<String>,
    /// Only set for `ProviderKind::Imap`.
    pub imap: Option<ImapSettings>,
    /// Credentials are missing or rejected: the account came from another
    /// device through sync, or the provider revoked access. Not synced.
    #[serde(default)]
    pub needs_auth: bool,
}

impl Account {
    pub fn address(&self) -> Address {
        Address {
            name: self.display_name.clone(),
            email: self.email.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(security: Security, host: &str) -> ImapSettings {
        ImapSettings {
            imap: ServerSettings {
                host: host.into(),
                port: 993,
                security,
            },
            smtp: ServerSettings {
                host: host.into(),
                port: 465,
                security,
            },
            username: "me".into(),
        }
    }

    #[test]
    fn plaintext_only_for_localhost() {
        assert!(settings(Security::None, "localhost").validate().is_ok());
        assert!(settings(Security::None, "mail.example.com")
            .validate()
            .is_err());
        assert!(settings(Security::Tls, "mail.example.com")
            .validate()
            .is_ok());
    }
}
