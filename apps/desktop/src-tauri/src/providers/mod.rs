//! Mail provider abstraction. Gmail (Gmail API), Outlook (Microsoft Graph) and
//! generic IMAP/SMTP each implement [`MailProvider`]; the sync engine and UI only
//! talk to this trait. Concrete implementations arrive in milestone 2.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    Gmail,
    Outlook,
    Imap,
}

impl ProviderKind {
    pub const fn all() -> &'static [ProviderKind] {
        &[
            ProviderKind::Gmail,
            ProviderKind::Outlook,
            ProviderKind::Imap,
        ]
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Address {
    pub name: Option<String>,
    pub email: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FolderRole {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Trash,
    Spam,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Folder {
    /// Provider-specific id (Gmail label id, Graph folder id, IMAP mailbox name).
    pub id: String,
    pub name: String,
    pub role: FolderRole,
    pub unread: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageSummary {
    pub id: String,
    pub thread_id: Option<String>,
    pub from: Address,
    pub subject: String,
    pub snippet: String,
    /// RFC 3339 timestamp.
    pub date: String,
    pub unread: bool,
    pub flagged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutgoingMessage {
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub subject: String,
    pub body_text: String,
    pub body_html: Option<String>,
    pub in_reply_to: Option<String>,
}

/// Opaque per-provider cursor for incremental sync
/// (Gmail historyId, Graph deltaLink, IMAP UIDVALIDITY/MODSEQ).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncCursor(pub Option<String>);

#[derive(Debug, Default)]
pub struct SyncBatch {
    pub upserted: Vec<MessageSummary>,
    pub removed: Vec<String>,
    pub next: SyncCursor,
}

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("authentication required")]
    AuthRequired,
    #[error("network error: {0}")]
    Network(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("not supported by this provider")]
    Unsupported,
}

pub type Result<T> = std::result::Result<T, ProviderError>;

#[async_trait]
pub trait MailProvider: Send + Sync {
    fn kind(&self) -> ProviderKind;
    async fn list_folders(&self) -> Result<Vec<Folder>>;
    async fn sync(&self, folder_id: &str, cursor: &SyncCursor) -> Result<SyncBatch>;
    /// Raw RFC 822 bytes; parsed locally.
    async fn fetch_raw(&self, message_id: &str) -> Result<Vec<u8>>;
    async fn send(&self, message: &OutgoingMessage) -> Result<()>;
    async fn move_to(&self, message_id: &str, folder_id: &str) -> Result<()>;
    async fn set_flags(
        &self,
        message_id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> Result<()>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_kind_serializes_lowercase() {
        let json = serde_json::to_string(ProviderKind::all()).unwrap();
        assert_eq!(json, r#"["gmail","outlook","imap"]"#);
    }

    /// Ensures the trait stays object-safe so accounts can be stored as `Box<dyn MailProvider>`.
    #[test]
    fn trait_is_object_safe() {
        fn _assert(_: &dyn MailProvider) {}
    }
}
