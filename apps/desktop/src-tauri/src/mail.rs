//! Mail service: owns the local store, credentials and one provider per
//! account, and runs synchronization. Tauri commands are thin wrappers.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};

use crate::accounts::{Account, ImapSettings};
use crate::cloud_sync::KIND_ACCOUNT;
use crate::error::{AppError, AppResult};
use crate::mime::{self, ParsedMessage};
use crate::oauth::{self, OAuthClient, RefreshingToken};
use crate::providers::gmail::GmailProvider;
use crate::providers::graph::GraphProvider;
use crate::providers::imap::ImapProvider;
use crate::providers::{
    Folder, FolderRole, MailProvider, MessageSummary, OutgoingMessage, ProviderError, ProviderKind,
};
use crate::secrets::{password_key, refresh_token_key, SecretStore};
use crate::store::{now_ms, FolderView, MessageListItem, MessageQuery, Store};

pub type ProviderFactory =
    Box<dyn Fn(&Account, Arc<dyn SecretStore>) -> AppResult<Arc<dyn MailProvider>> + Send + Sync>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewImapAccount {
    pub email: String,
    pub display_name: Option<String>,
    pub settings: ImapSettings,
    pub password: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MessageDetail {
    pub account_id: String,
    pub summary: MessageSummary,
    pub parsed: ParsedMessage,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SyncReport {
    pub accounts: usize,
    pub new_messages: usize,
    /// (account id, error message) for accounts that failed.
    pub errors: Vec<(String, String)>,
}

pub struct MailService {
    pub store: Arc<Store>,
    secrets: Arc<dyn SecretStore>,
    providers: RwLock<HashMap<String, Arc<dyn MailProvider>>>,
    factory: ProviderFactory,
    /// One sync at a time per account.
    sync_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// Production factory: builds providers from stored credentials.
pub fn default_factory() -> ProviderFactory {
    Box::new(|account, secrets| {
        Ok(match account.kind {
            ProviderKind::Imap => {
                let settings = account
                    .imap
                    .clone()
                    .ok_or_else(|| AppError::Other("IMAP account without settings".into()))?;
                let password = secrets
                    .get(&password_key(&account.id))?
                    .ok_or(AppError::Provider(ProviderError::AuthRequired))?;
                Arc::new(ImapProvider::new(settings, password))
            }
            kind @ (ProviderKind::Gmail | ProviderKind::Outlook) => {
                let token = refreshing_token(kind, &account.id, secrets)?;
                match kind {
                    ProviderKind::Gmail => Arc::new(GmailProvider::new(token)),
                    _ => Arc::new(GraphProvider::new(token)),
                }
            }
        })
    })
}

fn refreshing_token(
    kind: ProviderKind,
    account_id: &str,
    secrets: Arc<dyn SecretStore>,
) -> AppResult<Arc<RefreshingToken>> {
    let client = OAuthClient::for_provider(kind)?;
    let key = refresh_token_key(account_id);
    let rt = secrets
        .get(&key)?
        .ok_or(AppError::Provider(ProviderError::AuthRequired))?;
    Ok(RefreshingToken::new(
        client,
        rt,
        Box::new(move |new_rt| {
            if let Err(e) = secrets.set(&key, new_rt) {
                log::error!("failed to persist rotated refresh token: {e}");
            }
        }),
    ))
}

/// Folders worth syncing automatically; spam/trash are synced on demand.
fn auto_sync(role: FolderRole) -> bool {
    !matches!(role, FolderRole::Spam | FolderRole::Trash)
}

impl MailService {
    pub fn new(store: Arc<Store>, secrets: Arc<dyn SecretStore>, factory: ProviderFactory) -> Self {
        Self {
            store,
            secrets,
            providers: RwLock::new(HashMap::new()),
            factory,
            sync_locks: Mutex::new(HashMap::new()),
        }
    }

    async fn provider(&self, account: &Account) -> AppResult<Arc<dyn MailProvider>> {
        if let Some(p) = self.providers.read().await.get(&account.id) {
            return Ok(p.clone());
        }
        let p = (self.factory)(account, self.secrets.clone())?;
        self.providers
            .write()
            .await
            .insert(account.id.clone(), p.clone());
        Ok(p)
    }

    fn ensure_unique(&self, kind: ProviderKind, email: &str) -> AppResult<()> {
        if self
            .store
            .list_accounts()?
            .iter()
            .any(|a| a.kind == kind && a.email.eq_ignore_ascii_case(email))
        {
            return Err(AppError::Invalid(format!("{email} is already added")));
        }
        Ok(())
    }

    pub fn accounts(&self) -> AppResult<Vec<Account>> {
        self.store.list_accounts()
    }

    /// Verify the IMAP credentials, then save the account.
    pub async fn add_imap_account(&self, input: NewImapAccount) -> AppResult<Account> {
        input.settings.validate().map_err(AppError::Invalid)?;
        let email = input.email.trim().to_string();
        if !email.contains('@') {
            return Err(AppError::Invalid("invalid email address".into()));
        }
        self.ensure_unique(ProviderKind::Imap, &email)?;
        let account = Account {
            id: uuid::Uuid::new_v4().to_string(),
            kind: ProviderKind::Imap,
            email,
            display_name: input.display_name.filter(|n| !n.trim().is_empty()),
            imap: Some(input.settings.clone()),
            needs_auth: false,
        };
        let provider: Arc<dyn MailProvider> =
            Arc::new(ImapProvider::new(input.settings, input.password.clone()));
        provider.list_folders().await?;
        self.secrets
            .set(&password_key(&account.id), &input.password)?;
        self.store.insert_account(&account)?;
        self.store.enqueue(KIND_ACCOUNT, &account.id, now_ms())?;
        self.providers
            .write()
            .await
            .insert(account.id.clone(), provider);
        Ok(account)
    }

    /// Runs the provider's OAuth flow and returns the mailbox address,
    /// display name and refresh token.
    async fn oauth_connect(
        kind: ProviderKind,
        open_browser: impl FnOnce(&str) -> AppResult<()>,
    ) -> AppResult<(String, Option<String>, String)> {
        let client = OAuthClient::for_provider(kind)?;
        let tokens = oauth::authorize(&client, open_browser).await?;
        let refresh = tokens.refresh_token.clone().expect("checked in authorize");
        let token = RefreshingToken::new(client, refresh.clone(), Box::new(|_| {}));
        token.seed(tokens.access_token, tokens.expires_in);
        let (email, display_name) = match kind {
            ProviderKind::Gmail => (GmailProvider::new(token).email_address().await?, None),
            _ => GraphProvider::new(token).me().await?,
        };
        Ok((email, display_name, refresh))
    }

    /// Interactive OAuth sign-in for Gmail / Outlook.
    pub async fn add_oauth_account(
        &self,
        kind: ProviderKind,
        open_browser: impl FnOnce(&str) -> AppResult<()>,
    ) -> AppResult<Account> {
        let (email, display_name, refresh) = Self::oauth_connect(kind, open_browser).await?;
        self.ensure_unique(kind, &email)?;
        let account = Account {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            email,
            display_name,
            imap: None,
            needs_auth: false,
        };
        self.secrets
            .set(&refresh_token_key(&account.id), &refresh)?;
        self.store.insert_account(&account)?;
        self.store.enqueue(KIND_ACCOUNT, &account.id, now_ms())?;
        Ok(account)
    }

    /// Supplies credentials for an account that needs them (synced from
    /// another device, or rejected by the provider). IMAP takes a password;
    /// Gmail/Outlook rerun OAuth and must sign in to the same mailbox.
    pub async fn reauth_account(
        &self,
        id: &str,
        password: Option<String>,
        open_browser: impl FnOnce(&str) -> AppResult<()>,
    ) -> AppResult<Account> {
        let account = self.store.get_account(id)?;
        match account.kind {
            ProviderKind::Imap => {
                let settings = account
                    .imap
                    .clone()
                    .ok_or_else(|| AppError::Invalid("account has no server settings".into()))?;
                let password = password
                    .filter(|p| !p.is_empty())
                    .ok_or_else(|| AppError::Invalid("password is required".into()))?;
                ImapProvider::new(settings, password.clone())
                    .list_folders()
                    .await?;
                self.secrets.set(&password_key(id), &password)?;
            }
            kind => {
                let (email, _, refresh) = Self::oauth_connect(kind, open_browser).await?;
                if !email.eq_ignore_ascii_case(&account.email) {
                    return Err(AppError::Invalid(format!(
                        "signed in as {email}, but this account is {}",
                        account.email
                    )));
                }
                self.secrets.set(&refresh_token_key(id), &refresh)?;
            }
        }
        self.providers.write().await.remove(id);
        self.store.set_needs_auth(id, false)?;
        self.store.get_account(id)
    }

    /// Removes the account here and, through sync, on the user's other devices.
    pub async fn remove_account(&self, id: &str) -> AppResult<()> {
        self.forget_account(id).await?;
        self.store.enqueue(KIND_ACCOUNT, id, now_ms())?;
        Ok(())
    }

    /// Removes the account's local data and credentials only.
    pub async fn forget_account(&self, id: &str) -> AppResult<()> {
        self.store.delete_account(id)?;
        self.providers.write().await.remove(id);
        self.secrets.delete(&password_key(id))?;
        self.secrets.delete(&refresh_token_key(id))?;
        Ok(())
    }

    async fn lock_for(&self, account_id: &str) -> Arc<Mutex<()>> {
        self.sync_locks
            .lock()
            .await
            .entry(account_id.to_string())
            .or_default()
            .clone()
    }

    /// Sync one account. Returns the number of newly downloaded messages.
    pub async fn sync_account(&self, account_id: &str) -> AppResult<usize> {
        let lock = self.lock_for(account_id).await;
        let _guard = lock.lock().await;
        let account = self.store.get_account(account_id)?;
        let provider = self.provider(&account).await?;
        let folders = provider.list_folders().await?;
        self.store.replace_folders(account_id, &folders)?;

        let mut new_messages = 0;
        for folder in folders.iter().filter(|f| auto_sync(f.role)) {
            match self.sync_folder(&account, provider.as_ref(), folder).await {
                Ok(n) => new_messages += n,
                Err(e @ AppError::Provider(ProviderError::AuthRequired)) => return Err(e),
                Err(e) => log::warn!("sync {} / {} failed: {e}", account.email, folder.name),
            }
        }
        Ok(new_messages)
    }

    async fn sync_folder(
        &self,
        account: &Account,
        provider: &dyn MailProvider,
        folder: &Folder,
    ) -> AppResult<usize> {
        let cursor = self.store.cursor(&account.id, &folder.id)?;
        let batch = match provider.sync(folder, &cursor).await {
            Err(ProviderError::CursorExpired) => {
                self.store.reset_cursor(&account.id, &folder.id)?;
                provider.sync(folder, &Default::default()).await?
            }
            other => other?,
        };
        let n = batch.upserted.len();
        self.store.apply_batch(&account.id, &folder.id, &batch)?;
        Ok(n)
    }

    pub async fn sync_all(&self) -> SyncReport {
        let mut report = SyncReport::default();
        let accounts = match self.store.list_accounts() {
            Ok(a) => a,
            Err(e) => {
                report.errors.push((String::new(), e.to_string()));
                return report;
            }
        };
        report.accounts = accounts.len();
        for a in accounts.into_iter().filter(|a| !a.needs_auth) {
            match self.sync_account(&a.id).await {
                Ok(n) => report.new_messages += n,
                Err(e) => {
                    if matches!(e, AppError::Provider(ProviderError::AuthRequired)) {
                        // Shown in the UI with a reconnect button.
                        if let Err(e) = self.store.set_needs_auth(&a.id, true) {
                            log::warn!("could not flag {}: {e}", a.id);
                        }
                    }
                    report.errors.push((a.id, e.to_string()));
                }
            }
        }
        report
    }

    pub fn folders(&self, account_id: &str) -> AppResult<Vec<FolderView>> {
        self.store.list_folders(account_id)
    }

    pub fn messages(&self, q: &MessageQuery) -> AppResult<Vec<MessageListItem>> {
        self.store.list_messages(q)
    }

    /// Full message, downloading and caching the raw body on first open.
    pub async fn message(&self, account_id: &str, id: &str) -> AppResult<MessageDetail> {
        let summary = self.store.get_summary(account_id, id)?;
        let raw = match self.store.raw(account_id, id)? {
            Some(r) => r,
            None => {
                let account = self.store.get_account(account_id)?;
                let raw = self.provider(&account).await?.fetch_raw(id).await?;
                let parsed = mime::parse(&raw)?;
                self.store
                    .set_raw(account_id, id, &raw, &mime::snippet(&parsed, 200))?;
                raw
            }
        };
        Ok(MessageDetail {
            account_id: account_id.to_string(),
            summary,
            parsed: mime::parse(&raw)?,
        })
    }

    pub async fn set_flags(
        &self,
        account_id: &str,
        id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> AppResult<()> {
        let account = self.store.get_account(account_id)?;
        self.provider(&account)
            .await?
            .set_flags(id, unread, flagged)
            .await?;
        self.store.set_flags(account_id, id, unread, flagged)
    }

    fn source_folder(&self, account_id: &str, id: &str, from: Option<&str>) -> AppResult<Folder> {
        match from {
            Some(f) => self.store.get_folder(account_id, f),
            None => self
                .store
                .folders_of_message(account_id, id)?
                .into_iter()
                .next()
                .ok_or_else(|| AppError::NotFound(format!("folder of message {id}"))),
        }
    }

    pub async fn move_message(
        &self,
        account_id: &str,
        id: &str,
        from: Option<&str>,
        to: &str,
    ) -> AppResult<()> {
        let account = self.store.get_account(account_id)?;
        let from = self.source_folder(account_id, id, from)?;
        let to = self.store.get_folder(account_id, to)?;
        self.provider(&account)
            .await?
            .move_message(id, &from, &to)
            .await?;
        self.store.move_local(account_id, id, &from.id, &to.id)
    }

    pub async fn archive(&self, account_id: &str, id: &str, from: Option<&str>) -> AppResult<()> {
        let account = self.store.get_account(account_id)?;
        let from = self.source_folder(account_id, id, from)?;
        self.provider(&account).await?.archive(id, &from).await?;
        match self.store.folder_by_role(account_id, FolderRole::Archive)? {
            Some(a) => self.store.move_local(account_id, id, &from.id, &a.id),
            // Gmail: the message just leaves the folder until the next sync.
            None => self.store.apply_batch(
                account_id,
                &from.id,
                &crate::providers::SyncBatch {
                    removed: vec![id.to_string()],
                    next: self.store.cursor(account_id, &from.id)?,
                    ..Default::default()
                },
            ),
        }
    }

    pub async fn trash(&self, account_id: &str, id: &str, from: Option<&str>) -> AppResult<()> {
        let trash = self
            .store
            .folder_by_role(account_id, FolderRole::Trash)?
            .ok_or_else(|| AppError::NotFound("trash folder".into()))?;
        self.move_message(account_id, id, from, &trash.id).await
    }

    pub async fn send(&self, account_id: &str, message: &OutgoingMessage) -> AppResult<()> {
        let account = self.store.get_account(account_id)?;
        self.provider(&account)
            .await?
            .send(&account.address(), message)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{Address, SyncBatch, SyncCursor};
    use crate::secrets::MemoryStore;
    use async_trait::async_trait;
    use std::sync::Mutex as StdMutex;

    #[derive(Default)]
    struct Fake {
        calls: StdMutex<Vec<String>>,
    }

    fn summary(id: &str) -> MessageSummary {
        MessageSummary {
            id: id.into(),
            thread_id: None,
            from: Address {
                name: None,
                email: "a@example.com".into(),
            },
            subject: format!("subject {id}"),
            snippet: String::new(),
            date: "2026-12-01T00:00:00Z".into(),
            unread: true,
            flagged: false,
        }
    }

    #[async_trait]
    impl MailProvider for Fake {
        fn kind(&self) -> ProviderKind {
            ProviderKind::Imap
        }
        async fn list_folders(&self) -> crate::providers::Result<Vec<Folder>> {
            Ok(vec![
                Folder {
                    id: "INBOX".into(),
                    name: "Inbox".into(),
                    role: FolderRole::Inbox,
                },
                Folder {
                    id: "Archive".into(),
                    name: "Archive".into(),
                    role: FolderRole::Archive,
                },
                Folder {
                    id: "Spam".into(),
                    name: "Spam".into(),
                    role: FolderRole::Spam,
                },
            ])
        }
        async fn sync(&self, f: &Folder, c: &SyncCursor) -> crate::providers::Result<SyncBatch> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("sync {} {:?}", f.id, c.0));
            if f.id == "Spam" {
                panic!("spam must not be auto-synced");
            }
            if f.id == "INBOX" && c.0.is_none() {
                return Ok(SyncBatch {
                    upserted: vec![summary("1")],
                    next: SyncCursor(Some("c1".into())),
                    ..Default::default()
                });
            }
            Ok(SyncBatch {
                next: c.clone(),
                ..Default::default()
            })
        }
        async fn fetch_raw(&self, id: &str) -> crate::providers::Result<Vec<u8>> {
            self.calls.lock().unwrap().push(format!("fetch {id}"));
            Ok(b"From: a@example.com\r\nSubject: subject 1\r\n\r\nHello body".to_vec())
        }
        async fn send(&self, _: &Address, m: &OutgoingMessage) -> crate::providers::Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("send {}", m.subject));
            Ok(())
        }
        async fn move_message(
            &self,
            id: &str,
            from: &Folder,
            to: &Folder,
        ) -> crate::providers::Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("move {id} {} {}", from.id, to.id));
            Ok(())
        }
        async fn archive(&self, id: &str, from: &Folder) -> crate::providers::Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("archive {id} {}", from.id));
            Ok(())
        }
        async fn set_flags(
            &self,
            id: &str,
            u: Option<bool>,
            f: Option<bool>,
        ) -> crate::providers::Result<()> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("flags {id} {u:?} {f:?}"));
            Ok(())
        }
    }

    fn service() -> (MailService, Arc<Fake>) {
        let fake = Arc::new(Fake::default());
        let f2 = fake.clone();
        let svc = MailService::new(
            Arc::new(Store::open_in_memory().unwrap()),
            Arc::new(MemoryStore::default()),
            Box::new(move |_, _| Ok(f2.clone() as Arc<dyn MailProvider>)),
        );
        svc.store
            .insert_account(&Account {
                id: "acc".into(),
                kind: ProviderKind::Imap,
                email: "me@example.com".into(),
                display_name: None,
                imap: None,
                needs_auth: false,
            })
            .unwrap();
        (svc, fake)
    }

    #[tokio::test]
    async fn sync_open_flag_and_archive() {
        let (svc, fake) = service();
        let report = svc.sync_all().await;
        assert_eq!((report.accounts, report.new_messages), (1, 1));
        assert!(report.errors.is_empty());

        // Second sync resumes from the stored cursor.
        svc.sync_account("acc").await.unwrap();
        assert!(fake
            .calls
            .lock()
            .unwrap()
            .contains(&"sync INBOX Some(\"c1\")".to_string()));

        let inbox = svc
            .messages(&MessageQuery {
                role: Some(FolderRole::Inbox),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(inbox.len(), 1);

        // Opening downloads once, then serves from cache.
        let d = svc.message("acc", "1").await.unwrap();
        assert_eq!(d.parsed.text.as_deref().map(str::trim), Some("Hello body"));
        svc.message("acc", "1").await.unwrap();
        let fetches = fake
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.starts_with("fetch"))
            .count();
        assert_eq!(fetches, 1);
        assert_eq!(
            svc.store.get_summary("acc", "1").unwrap().snippet,
            "Hello body"
        );

        svc.set_flags("acc", "1", Some(false), None).await.unwrap();
        assert!(!svc.store.get_summary("acc", "1").unwrap().unread);

        svc.archive("acc", "1", None).await.unwrap();
        assert!(fake
            .calls
            .lock()
            .unwrap()
            .contains(&"archive 1 INBOX".to_string()));
        let archived = svc
            .messages(&MessageQuery {
                role: Some(FolderRole::Archive),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(archived.len(), 1);
        let folders = svc.folders("acc").unwrap();
        assert_eq!(folders[0].unread, 0);
    }

    #[tokio::test]
    async fn remove_account_clears_secrets_and_data() {
        let (svc, _) = service();
        svc.secrets.set(&password_key("acc"), "pw").unwrap();
        svc.sync_all().await;
        svc.remove_account("acc").await.unwrap();
        assert!(svc.accounts().unwrap().is_empty());
        assert!(svc.secrets.get(&password_key("acc")).unwrap().is_none());
        assert!(svc.messages(&MessageQuery::default()).unwrap().is_empty());
    }
}
