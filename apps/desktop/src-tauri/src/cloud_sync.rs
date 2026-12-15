//! Cross-device sync of settings, accounts (without credentials) and drafts
//! through the multimail server.
//!
//! Local changes are recorded in the store's outbox; [`CloudSync::run`]
//! pushes them, then pulls everything newer than the saved cursor. Conflicts
//! resolve by newest write (`updated_at`, client milliseconds). Accounts that
//! arrive from another device are created as `needs_auth`: their passwords and
//! tokens never leave the device they were entered on.

use std::sync::{Arc, Mutex as StdMutex};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::{Mutex, Notify};

use crate::accounts::{Account, ImapSettings};
use crate::cloud::{CloudClient, Me, PushItem, SyncItem};
use crate::error::{AppError, AppResult};
use crate::mail::MailService;
use crate::providers::ProviderKind;
use crate::store::{now_ms, DraftRecord, OutboxEntry, Store};

pub const KIND_SETTINGS: &str = "settings";
pub const KIND_ACCOUNT: &str = "account";
pub const KIND_DRAFT: &str = "draft";
const SETTINGS_ID: &str = "app";

const KV_SETTINGS: &str = "settings";
const KV_SETTINGS_AT: &str = "settings_updated_at";
const KV_CURSOR: &str = "cloud_cursor";
const KV_USER: &str = "cloud_user";
const KV_LAST_SYNC: &str = "cloud_last_sync";

const PUSH_BATCH: u32 = 100;
const PULL_PAGE: u32 = 200;

/// The synced, credential-free part of an account.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncedAccount {
    kind: ProviderKind,
    email: String,
    display_name: Option<String>,
    imap: Option<ImapSettings>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub signed_in: bool,
    pub user: Option<Me>,
    pub last_sync_at: Option<i64>,
    pub last_error: Option<String>,
    pub server_url: String,
}

pub struct CloudSync {
    store: Arc<Store>,
    pub(crate) mail: Arc<MailService>,
    pub cloud: Arc<CloudClient>,
    run_lock: Mutex<()>,
    poke: Notify,
    last_error: StdMutex<Option<String>>,
}

impl CloudSync {
    pub fn new(store: Arc<Store>, mail: Arc<MailService>, cloud: Arc<CloudClient>) -> Self {
        Self {
            store,
            mail,
            cloud,
            run_lock: Mutex::new(()),
            poke: Notify::new(),
            last_error: StdMutex::new(None),
        }
    }

    /// Ask the background loop to sync soon.
    pub fn poke(&self) {
        self.poke.notify_one();
    }

    pub async fn poked(&self) {
        self.poke.notified().await;
    }

    pub fn status(&self) -> AppResult<CloudStatus> {
        let signed_in = self.cloud.signed_in()?;
        let user = if signed_in {
            self.store
                .kv_get(KV_USER)?
                .and_then(|j| serde_json::from_str(&j).ok())
        } else {
            None
        };
        Ok(CloudStatus {
            signed_in,
            user,
            last_sync_at: self
                .store
                .kv_get(KV_LAST_SYNC)?
                .and_then(|v| v.parse().ok()),
            last_error: self.last_error.lock().unwrap().clone(),
            server_url: self.cloud.base().to_string(),
        })
    }

    // ---- sign-in -------------------------------------------------------

    pub async fn sign_in(
        &self,
        device_name: &str,
        open_browser: impl FnOnce(&str) -> AppResult<()>,
    ) -> AppResult<Me> {
        let me = self.cloud.sign_in(device_name, open_browser).await?;
        self.signed_in_as(&me)?;
        Ok(me)
    }

    /// Records the signed-in user. A different user than last time starts
    /// sync from scratch and uploads everything local.
    pub fn signed_in_as(&self, me: &Me) -> AppResult<()> {
        let previous: Option<Me> = self
            .store
            .kv_get(KV_USER)?
            .and_then(|j| serde_json::from_str(&j).ok());
        if previous.as_ref().map(|p| &p.id) != Some(&me.id) {
            self.store.kv_delete(KV_CURSOR)?;
            self.enqueue_all()?;
        }
        self.store
            .kv_set(KV_USER, &serde_json::to_string(me).expect("serializable"))?;
        *self.last_error.lock().unwrap() = None;
        self.poke();
        Ok(())
    }

    pub async fn refresh_user(&self) -> AppResult<Me> {
        let me = self.cloud.me().await?;
        self.store
            .kv_set(KV_USER, &serde_json::to_string(&me).expect("serializable"))?;
        Ok(me)
    }

    /// Signs out on the server and locally. Local mail data is kept.
    pub async fn sign_out(&self) -> AppResult<()> {
        let _g = self.run_lock.lock().await;
        self.cloud.logout().await?;
        self.forget_session()
    }

    fn forget_session(&self) -> AppResult<()> {
        self.store.kv_delete(KV_USER)?;
        self.store.kv_delete(KV_CURSOR)?;
        self.store.kv_delete(KV_LAST_SYNC)?;
        self.store.clear_outbox()?;
        Ok(())
    }

    fn enqueue_all(&self) -> AppResult<()> {
        let t = now_ms();
        for a in self.store.list_accounts()? {
            self.store.enqueue(KIND_ACCOUNT, &a.id, t)?;
        }
        if self.store.kv_get(KV_SETTINGS)?.is_some() {
            self.store
                .enqueue(KIND_SETTINGS, SETTINGS_ID, self.settings_updated_at()?)?;
        }
        for d in self.store.list_drafts()? {
            self.store.enqueue(KIND_DRAFT, &d.id, d.updated_at)?;
        }
        Ok(())
    }

    // ---- settings ------------------------------------------------------

    pub fn settings(&self) -> AppResult<Value> {
        Ok(self
            .store
            .kv_get(KV_SETTINGS)?
            .and_then(|j| serde_json::from_str(&j).ok())
            .unwrap_or_else(|| Value::Object(Map::new())))
    }

    fn settings_updated_at(&self) -> AppResult<i64> {
        Ok(self
            .store
            .kv_get(KV_SETTINGS_AT)?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0))
    }

    /// Merges `patch` into the settings object; `null` removes a key.
    pub fn update_settings(&self, patch: Value) -> AppResult<Value> {
        let Value::Object(patch) = patch else {
            return Err(AppError::Invalid("settings must be an object".into()));
        };
        let mut settings = match self.settings()? {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        for (k, v) in patch {
            if v.is_null() {
                settings.remove(&k);
            } else {
                settings.insert(k, v);
            }
        }
        let value = Value::Object(settings);
        let t = now_ms().max(self.settings_updated_at()? + 1);
        self.store.kv_set(KV_SETTINGS, &value.to_string())?;
        self.store.kv_set(KV_SETTINGS_AT, &t.to_string())?;
        self.store.enqueue(KIND_SETTINGS, SETTINGS_ID, t)?;
        self.poke();
        Ok(value)
    }

    // ---- drafts --------------------------------------------------------

    pub fn drafts(&self) -> AppResult<Vec<DraftRecord>> {
        self.store.list_drafts()
    }

    pub fn save_draft(&self, id: &str, data: Value) -> AppResult<DraftRecord> {
        if id.is_empty() || id.len() > 100 {
            return Err(AppError::Invalid("invalid draft id".into()));
        }
        let prev = self.store.get_draft(id)?.map(|d| d.updated_at).unwrap_or(0);
        let d = DraftRecord {
            id: id.into(),
            updated_at: now_ms().max(prev + 1),
            data,
        };
        self.store.put_draft(&d)?;
        self.store.enqueue(KIND_DRAFT, id, d.updated_at)?;
        self.poke();
        Ok(d)
    }

    pub fn delete_draft(&self, id: &str) -> AppResult<()> {
        let prev = self.store.get_draft(id)?.map(|d| d.updated_at).unwrap_or(0);
        self.store.delete_draft(id)?;
        self.store.enqueue(KIND_DRAFT, id, now_ms().max(prev + 1))?;
        self.poke();
        Ok(())
    }

    // ---- sync ----------------------------------------------------------

    /// One push + pull round. Returns whether local data changed.
    /// Does nothing when signed out.
    pub async fn run(&self) -> AppResult<bool> {
        let _g = self.run_lock.lock().await;
        if !self.cloud.signed_in()? {
            return Ok(false);
        }
        let result = self.run_inner().await;
        match &result {
            Ok(_) => {
                self.store.kv_set(KV_LAST_SYNC, &now_ms().to_string())?;
                *self.last_error.lock().unwrap() = None;
            }
            Err(AppError::NotSignedIn) => {
                // Revoked from another device.
                self.forget_session()?;
                *self.last_error.lock().unwrap() = None;
            }
            Err(e) => *self.last_error.lock().unwrap() = Some(e.to_string()),
        }
        result
    }

    async fn run_inner(&self) -> AppResult<bool> {
        let mut changed = false;

        // Push. Bounded so a stream of local edits cannot keep us here.
        for _ in 0..20 {
            let entries = self.store.outbox(PUSH_BATCH)?;
            if entries.is_empty() {
                break;
            }
            let items = entries
                .iter()
                .map(|e| self.load_item(e))
                .collect::<AppResult<Vec<_>>>()?;
            let res = self.cloud.push(&items).await?;
            let entry = |kind: &str, id: &str| {
                entries
                    .iter()
                    .find(|e| e.kind == kind && e.item_id == id)
                    .cloned()
            };
            for a in res.accepted {
                if let Some(e) = entry(&a.kind, &a.item_id) {
                    self.store.dequeue(&e.kind, &e.item_id, e.updated_at)?;
                }
            }
            for r in res.rejected {
                // The server has a newer copy: take it.
                if let Some(e) = entry(&r.kind, &r.item_id) {
                    self.store.dequeue(&e.kind, &e.item_id, e.updated_at)?;
                }
                changed |= self.apply(&r).await?;
            }
            if (entries.len() as u32) < PUSH_BATCH {
                break;
            }
        }

        // Pull.
        let mut cursor: i64 = self
            .store
            .kv_get(KV_CURSOR)?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        loop {
            let page = self.cloud.pull(cursor, PULL_PAGE).await?;
            for item in &page.items {
                changed |= self.apply(item).await?;
            }
            cursor = page.cursor;
            self.store.kv_set(KV_CURSOR, &cursor.to_string())?;
            if !page.has_more {
                break;
            }
        }
        Ok(changed)
    }

    /// Reads the current local state of an outbox entry.
    fn load_item(&self, e: &OutboxEntry) -> AppResult<PushItem> {
        let tombstone = || PushItem {
            kind: e.kind.clone(),
            item_id: e.item_id.clone(),
            payload: None,
            deleted: true,
            updated_at: e.updated_at,
        };
        let live = |payload: Value, updated_at: i64| PushItem {
            kind: e.kind.clone(),
            item_id: e.item_id.clone(),
            payload: Some(payload),
            deleted: false,
            updated_at,
        };
        Ok(match e.kind.as_str() {
            KIND_SETTINGS => live(self.settings()?, self.settings_updated_at()?),
            KIND_ACCOUNT => match self.store.get_account(&e.item_id) {
                Ok(a) => live(
                    serde_json::to_value(SyncedAccount {
                        kind: a.kind,
                        email: a.email,
                        display_name: a.display_name,
                        imap: a.imap,
                    })
                    .expect("serializable"),
                    e.updated_at,
                ),
                Err(AppError::NotFound(_)) => tombstone(),
                Err(err) => return Err(err),
            },
            KIND_DRAFT => match self.store.get_draft(&e.item_id)? {
                Some(d) => live(d.data, d.updated_at),
                None => tombstone(),
            },
            other => return Err(AppError::Other(format!("unknown sync kind {other}"))),
        })
    }

    /// Applies a server item locally. Returns whether anything changed.
    async fn apply(&self, item: &SyncItem) -> AppResult<bool> {
        // A newer local change is still waiting to be pushed: it wins.
        if let Some(pending) = self.store.pending_since(&item.kind, &item.item_id)? {
            if pending > item.updated_at {
                return Ok(false);
            }
        }
        match item.kind.as_str() {
            KIND_SETTINGS => {
                let Some(payload) = item.payload.as_ref().filter(|_| !item.deleted) else {
                    return Ok(false);
                };
                if item.updated_at < self.settings_updated_at()? || *payload == self.settings()? {
                    return Ok(false);
                }
                self.store.kv_set(KV_SETTINGS, &payload.to_string())?;
                self.store
                    .kv_set(KV_SETTINGS_AT, &item.updated_at.to_string())?;
                Ok(true)
            }
            KIND_DRAFT => {
                let local = self.store.get_draft(&item.item_id)?;
                if item.deleted {
                    match local {
                        Some(d) if d.updated_at <= item.updated_at => {
                            self.store.delete_draft(&item.item_id)?;
                            Ok(true)
                        }
                        _ => Ok(false),
                    }
                } else {
                    let d = DraftRecord {
                        id: item.item_id.clone(),
                        updated_at: item.updated_at,
                        data: item.payload.clone().unwrap_or(Value::Null),
                    };
                    if local.as_ref() == Some(&d) {
                        return Ok(false);
                    }
                    self.store.put_draft(&d)
                }
            }
            KIND_ACCOUNT => self.apply_account(item).await,
            _ => Ok(false), // from a newer app version
        }
    }

    async fn apply_account(&self, item: &SyncItem) -> AppResult<bool> {
        let local = match self.store.get_account(&item.item_id) {
            Ok(a) => Some(a),
            Err(AppError::NotFound(_)) => None,
            Err(e) => return Err(e),
        };
        if item.deleted {
            return match local {
                Some(_) => {
                    self.mail.forget_account(&item.item_id).await?;
                    Ok(true)
                }
                None => Ok(false),
            };
        }
        let Some(synced) = item
            .payload
            .clone()
            .and_then(|p| serde_json::from_value::<SyncedAccount>(p).ok())
        else {
            return Ok(false);
        };
        if let Some(a) = local {
            if a.display_name == synced.display_name && a.imap == synced.imap {
                return Ok(false);
            }
            self.store.update_account_info(
                &a.id,
                synced.display_name.as_deref(),
                synced.imap.as_ref(),
            )?;
            return Ok(true);
        }
        // The same mailbox added separately on this device: keep ours.
        let duplicate = self
            .store
            .list_accounts()?
            .iter()
            .any(|a| a.kind == synced.kind && a.email.eq_ignore_ascii_case(&synced.email));
        if duplicate {
            return Ok(false);
        }
        self.store.insert_account(&Account {
            id: item.item_id.clone(),
            kind: synced.kind,
            email: synced.email,
            display_name: synced.display_name,
            imap: synced.imap,
            needs_auth: true,
        })?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{Security, ServerSettings};
    use crate::secrets::{MemoryStore, SecretStore, CLOUD_REFRESH_KEY};
    use serde_json::json;
    use std::sync::Mutex as StdMutex;

    /// In-memory stand-in for the server's push/pull: newest write wins,
    /// one seq per accepted write.
    #[derive(Default)]
    struct FakeServer {
        items: Vec<SyncItem>,
        seq: i64,
    }

    async fn server() -> mockito::ServerGuard {
        let mut s = mockito::Server::new_async().await;
        let state = Arc::new(StdMutex::new(FakeServer::default()));
        s.mock("POST", "/v1/auth/refresh")
            .with_body(r#"{"accessToken":"at","expiresIn":900,"refreshToken":"rt","deviceId":"d"}"#)
            .create_async()
            .await;
        let st = state.clone();
        s.mock("POST", "/v1/sync/push")
            .with_body_from_request(move |req| {
                let body: Value = serde_json::from_slice(req.body().unwrap()).unwrap();
                let items: Vec<PushItem> = serde_json::from_value(body["items"].clone()).unwrap();
                let mut st = st.lock().unwrap();
                let (mut accepted, mut rejected) = (vec![], vec![]);
                for it in items {
                    let pos = st
                        .items
                        .iter()
                        .position(|s| s.kind == it.kind && s.item_id == it.item_id);
                    if let Some(p) = pos {
                        if st.items[p].updated_at > it.updated_at {
                            rejected.push(st.items[p].clone());
                            continue;
                        }
                        st.items.remove(p);
                    }
                    st.seq += 1;
                    let seq = st.seq;
                    accepted.push(json!({"kind": it.kind, "itemId": it.item_id, "seq": seq}));
                    st.items.push(SyncItem {
                        kind: it.kind,
                        item_id: it.item_id,
                        payload: it.payload,
                        deleted: it.deleted,
                        updated_at: it.updated_at,
                        seq,
                    });
                }
                serde_json::to_vec(&json!({"accepted": accepted, "rejected": rejected})).unwrap()
            })
            .create_async()
            .await;
        let st = state.clone();
        s.mock("GET", mockito::Matcher::Regex("^/v1/sync/pull".into()))
            .with_body_from_request(move |req| {
                let u = url::Url::parse(&format!("http://x{}", req.path_and_query())).unwrap();
                let since: i64 = u
                    .query_pairs()
                    .find(|(k, _)| k == "since")
                    .map(|(_, v)| v.parse().unwrap())
                    .unwrap_or(0);
                let st = st.lock().unwrap();
                let mut items: Vec<_> =
                    st.items.iter().filter(|i| i.seq > since).cloned().collect();
                items.sort_by_key(|i| i.seq);
                let cursor = items.last().map(|i| i.seq).unwrap_or(since);
                serde_json::to_vec(&json!({"items": items, "cursor": cursor, "hasMore": false}))
                    .unwrap()
            })
            .create_async()
            .await;
        s
    }

    struct Device {
        sync: CloudSync,
        store: Arc<Store>,
    }

    fn me() -> Me {
        Me {
            id: "user-1".into(),
            display_name: "Taro".into(),
            locale: "ja".into(),
            created_at: 0,
        }
    }

    fn device(server: &mockito::ServerGuard) -> Device {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let secrets: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        let mail = Arc::new(MailService::new(
            store.clone(),
            secrets.clone(),
            Box::new(|_, _| Err(AppError::Other("no providers in this test".into()))),
        ));
        let cloud = Arc::new(CloudClient::new(&server.url(), secrets).unwrap());
        let sync = CloudSync::new(store.clone(), mail, cloud);
        sync.signed_in_as(&me()).unwrap();
        Device { sync, store }
    }

    fn imap_account(id: &str, email: &str) -> Account {
        let srv = ServerSettings {
            host: "mail.example.com".into(),
            port: 993,
            security: Security::Tls,
        };
        Account {
            id: id.into(),
            kind: ProviderKind::Imap,
            email: email.into(),
            display_name: Some("Work".into()),
            imap: Some(ImapSettings {
                imap: srv.clone(),
                smtp: ServerSettings { port: 465, ..srv },
                username: email.into(),
            }),
            needs_auth: false,
        }
    }

    #[tokio::test]
    async fn accounts_settings_and_drafts_reach_the_other_device() {
        let s = server().await;
        let a = device(&s);
        let b = device(&s);

        a.store
            .insert_account(&imap_account("acc-1", "me@example.com"))
            .unwrap();
        a.store.enqueue(KIND_ACCOUNT, "acc-1", now_ms()).unwrap();
        a.sync.update_settings(json!({"locale": "en"})).unwrap();
        a.sync
            .save_draft("d1", json!({"subject": "下書き", "body": "本文"}))
            .unwrap();
        a.sync.run().await.unwrap();
        assert!(a.store.outbox(10).unwrap().is_empty());

        assert!(b.sync.run().await.unwrap());
        let accounts = b.store.list_accounts().unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email, "me@example.com");
        assert!(accounts[0].needs_auth, "credentials never sync");
        assert_eq!(accounts[0].imap, imap_account("x", "me@example.com").imap);
        assert_eq!(b.sync.settings().unwrap()["locale"], "en");
        assert_eq!(b.sync.drafts().unwrap()[0].data["subject"], "下書き");

        // Nothing new: a second run changes nothing.
        assert!(!b.sync.run().await.unwrap());

        // Deleting on B removes it on A.
        b.sync.delete_draft("d1").unwrap();
        b.sync.run().await.unwrap();
        a.sync.run().await.unwrap();
        assert!(a.sync.drafts().unwrap().is_empty());
    }

    #[tokio::test]
    async fn removing_an_account_propagates_and_clears_credentials() {
        let s = server().await;
        let a = device(&s);
        let b = device(&s);
        a.store
            .insert_account(&imap_account("acc-1", "me@example.com"))
            .unwrap();
        a.store.enqueue(KIND_ACCOUNT, "acc-1", now_ms()).unwrap();
        a.sync.run().await.unwrap();
        b.sync.run().await.unwrap();
        assert_eq!(b.store.list_accounts().unwrap().len(), 1);

        a.sync.mail.remove_account("acc-1").await.unwrap();
        a.sync.run().await.unwrap();
        b.sync.run().await.unwrap();
        assert!(b.store.list_accounts().unwrap().is_empty());
    }

    #[tokio::test]
    async fn newest_draft_edit_wins_on_both_devices() {
        let s = server().await;
        let a = device(&s);
        let b = device(&s);
        a.sync.save_draft("d", json!({"v": "a1"})).unwrap();
        a.sync.run().await.unwrap();
        b.sync.run().await.unwrap();

        // Both edit offline; B edits later.
        a.sync.save_draft("d", json!({"v": "a2"})).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        b.sync.save_draft("d", json!({"v": "b2"})).unwrap();

        b.sync.run().await.unwrap(); // accepted
        a.sync.run().await.unwrap(); // rejected: takes B's copy
        b.sync.run().await.unwrap();
        assert_eq!(a.sync.drafts().unwrap()[0].data["v"], "b2");
        assert_eq!(b.sync.drafts().unwrap()[0].data["v"], "b2");
        assert!(a.store.outbox(10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_same_mailbox_added_on_both_devices_is_not_duplicated() {
        let s = server().await;
        let a = device(&s);
        let b = device(&s);
        a.store
            .insert_account(&imap_account("from-a", "me@example.com"))
            .unwrap();
        a.store.enqueue(KIND_ACCOUNT, "from-a", now_ms()).unwrap();
        b.store
            .insert_account(&imap_account("from-b", "ME@example.com"))
            .unwrap();
        b.store.enqueue(KIND_ACCOUNT, "from-b", now_ms()).unwrap();
        a.sync.run().await.unwrap();
        b.sync.run().await.unwrap();
        a.sync.run().await.unwrap();
        assert_eq!(a.store.list_accounts().unwrap().len(), 1);
        assert_eq!(b.store.list_accounts().unwrap()[0].id, "from-b");
    }

    #[tokio::test]
    async fn signing_in_uploads_existing_local_data() {
        let s = server().await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .insert_account(&imap_account("old", "old@example.com"))
            .unwrap();
        let secrets: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        let mail = Arc::new(MailService::new(
            store.clone(),
            secrets.clone(),
            Box::new(|_, _| Err(AppError::Other("unused".into()))),
        ));
        let sync = CloudSync::new(
            store.clone(),
            mail,
            Arc::new(CloudClient::new(&s.url(), secrets).unwrap()),
        );
        assert!(store.outbox(10).unwrap().is_empty());
        sync.signed_in_as(&me()).unwrap();
        assert_eq!(store.outbox(10).unwrap().len(), 1);
        // Same user again: nothing re-queued.
        sync.run().await.unwrap();
        sync.signed_in_as(&me()).unwrap();
        assert!(store.outbox(10).unwrap().is_empty());

        let b = device(&s);
        b.sync.run().await.unwrap();
        assert_eq!(b.store.list_accounts().unwrap()[0].email, "old@example.com");
    }

    #[tokio::test]
    async fn revoked_session_signs_out_without_losing_local_data() {
        let mut s = mockito::Server::new_async().await;
        s.mock("POST", "/v1/auth/refresh")
            .with_status(401)
            .with_body(r#"{"error":{"code":"unauthorized","message":"revoked"}}"#)
            .create_async()
            .await;
        let d = device(&s);
        d.sync.save_draft("keep", json!({})).unwrap();
        assert!(matches!(d.sync.run().await, Err(AppError::NotSignedIn)));
        let st = d.sync.status().unwrap();
        assert!(!st.signed_in);
        assert!(st.user.is_none());
        assert_eq!(d.sync.drafts().unwrap().len(), 1);
        // Signed out: later runs are no-ops.
        assert!(!d.sync.run().await.unwrap());
    }

    #[test]
    fn settings_patch_merges_and_removes() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let secrets: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
        let mail = Arc::new(MailService::new(
            store.clone(),
            secrets.clone(),
            Box::new(|_, _| Err(AppError::Other("unused".into()))),
        ));
        let sync = CloudSync::new(
            store,
            mail,
            Arc::new(CloudClient::new("http://localhost:1", secrets).unwrap()),
        );
        sync.update_settings(json!({"locale": "en", "x": 1}))
            .unwrap();
        let v = sync.update_settings(json!({"x": null})).unwrap();
        assert_eq!(v, json!({"locale": "en"}));
        assert!(sync.update_settings(json!([1])).is_err());
    }
}
