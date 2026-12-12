//! Mail provider abstraction. Gmail (Gmail API), Outlook (Microsoft Graph) and
//! generic IMAP/SMTP each implement [`MailProvider`]; the sync engine and UI only
//! talk to this trait.

pub mod gmail;
pub mod graph;
pub mod http;
pub mod imap;
pub mod tls;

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

    pub fn as_str(self) -> &'static str {
        match self {
            ProviderKind::Gmail => "gmail",
            ProviderKind::Outlook => "outlook",
            ProviderKind::Imap => "imap",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "gmail" => Some(ProviderKind::Gmail),
            "outlook" => Some(ProviderKind::Outlook),
            "imap" => Some(ProviderKind::Imap),
            _ => None,
        }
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

impl FolderRole {
    pub fn as_str(self) -> &'static str {
        match self {
            FolderRole::Inbox => "inbox",
            FolderRole::Sent => "sent",
            FolderRole::Drafts => "drafts",
            FolderRole::Archive => "archive",
            FolderRole::Trash => "trash",
            FolderRole::Spam => "spam",
            FolderRole::Other => "other",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "inbox" => FolderRole::Inbox,
            "sent" => FolderRole::Sent,
            "drafts" => FolderRole::Drafts,
            "archive" => FolderRole::Archive,
            "trash" => FolderRole::Trash,
            "spam" => FolderRole::Spam,
            _ => FolderRole::Other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Folder {
    /// Provider-specific id (Gmail label id, Graph folder id, IMAP mailbox name).
    pub id: String,
    pub name: String,
    pub role: FolderRole,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageSummary {
    /// Provider-specific id; stable for the lifetime of the message in that provider.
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OutgoingMessage {
    pub to: Vec<Address>,
    #[serde(default)]
    pub cc: Vec<Address>,
    #[serde(default)]
    pub bcc: Vec<Address>,
    pub subject: String,
    pub body_text: String,
    #[serde(default)]
    pub body_html: Option<String>,
    /// Message-ID of the message being replied to, including angle brackets.
    #[serde(default)]
    pub in_reply_to: Option<String>,
    #[serde(default)]
    pub references: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlagUpdate {
    pub unread: bool,
    pub flagged: bool,
}

/// Opaque per-provider cursor for incremental sync
/// (Gmail historyId, Graph deltaLink, IMAP UIDVALIDITY/UID).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncCursor(pub Option<String>);

#[derive(Debug, Default)]
pub struct SyncBatch {
    /// New or changed messages in this folder.
    pub upserted: Vec<MessageSummary>,
    /// Flag-only changes for messages already known.
    pub flag_updates: Vec<(String, FlagUpdate)>,
    /// Messages that left this folder.
    pub removed: Vec<String>,
    /// When `Some`, the complete set of message ids currently in the window
    /// the provider tracks; anything else stored for this folder is stale.
    pub present: Option<Vec<String>>,
    pub next: SyncCursor,
}

#[derive(Debug, thiserror::Error)]
pub enum ProviderError {
    #[error("authentication required")]
    AuthRequired,
    #[error("sync cursor expired; a full resync is needed")]
    CursorExpired,
    #[error("network error: {0}")]
    Network(String),
    #[error("protocol error: {0}")]
    Protocol(String),
    #[error("not found")]
    NotFound,
}

impl From<reqwest::Error> for ProviderError {
    fn from(e: reqwest::Error) -> Self {
        ProviderError::Network(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, ProviderError>;

#[async_trait]
pub trait MailProvider: Send + Sync {
    fn kind(&self) -> ProviderKind;
    async fn list_folders(&self) -> Result<Vec<Folder>>;
    async fn sync(&self, folder: &Folder, cursor: &SyncCursor) -> Result<SyncBatch>;
    /// Raw RFC 822 bytes; parsed locally.
    async fn fetch_raw(&self, message_id: &str) -> Result<Vec<u8>>;
    async fn send(&self, from: &Address, message: &OutgoingMessage) -> Result<()>;
    async fn move_message(&self, message_id: &str, from: &Folder, to: &Folder) -> Result<()>;
    /// Archive: Gmail removes the folder's label, Graph moves to its well-known
    /// archive folder, IMAP moves to the SPECIAL-USE archive mailbox.
    async fn archive(&self, message_id: &str, from: &Folder) -> Result<()>;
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
        for k in ProviderKind::all() {
            assert_eq!(ProviderKind::parse(k.as_str()), Some(*k));
        }
    }

    /// Ensures the trait stays object-safe so accounts can be stored as `Box<dyn MailProvider>`.
    #[test]
    fn trait_is_object_safe() {
        fn _assert(_: &dyn MailProvider) {}
    }
}
