//! Gmail via the Gmail REST API (labels act as folders).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use base64::{
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
    Engine,
};
use futures::{stream, StreamExt, TryStreamExt};
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use super::http::ApiClient;
use super::{
    Address, Folder, FolderRole, MailProvider, MessageSummary, OutgoingMessage, ProviderError,
    ProviderKind, Result, SyncBatch, SyncCursor,
};
use crate::oauth::AccessToken;

pub const BASE: &str = "https://gmail.googleapis.com/gmail/v1/users/me";
const INITIAL_WINDOW: u32 = 200;
const CONCURRENCY: usize = 8;

pub struct GmailProvider {
    api: ApiClient,
}

#[derive(Deserialize)]
struct Labels {
    #[serde(default)]
    labels: Vec<Label>,
}

#[derive(Deserialize)]
struct Label {
    id: String,
    name: String,
    #[serde(rename = "type", default)]
    kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    email_address: String,
    history_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageList {
    #[serde(default)]
    messages: Vec<MessageRef>,
}

#[derive(Deserialize)]
struct MessageRef {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    id: String,
    thread_id: Option<String>,
    #[serde(default)]
    label_ids: Vec<String>,
    #[serde(default)]
    snippet: String,
    internal_date: Option<String>,
    payload: Option<Payload>,
}

#[derive(Deserialize)]
struct Payload {
    #[serde(default)]
    headers: Vec<Header>,
}

#[derive(Deserialize)]
struct Header {
    name: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryPage {
    #[serde(default)]
    history: Vec<History>,
    next_page_token: Option<String>,
    history_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct History {
    #[serde(default)]
    messages_added: Vec<HistoryMessage>,
    #[serde(default)]
    messages_deleted: Vec<HistoryMessage>,
    #[serde(default)]
    labels_added: Vec<HistoryMessage>,
    #[serde(default)]
    labels_removed: Vec<HistoryMessage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryMessage {
    message: HistoryMessageRef,
    /// For labelsAdded/labelsRemoved: the labels that changed.
    #[serde(default)]
    label_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryMessageRef {
    id: String,
    #[serde(default)]
    label_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Raw {
    raw: String,
}

fn role_of(label_id: &str) -> Option<FolderRole> {
    Some(match label_id {
        "INBOX" => FolderRole::Inbox,
        "SENT" => FolderRole::Sent,
        "DRAFT" => FolderRole::Drafts,
        "TRASH" => FolderRole::Trash,
        "SPAM" => FolderRole::Spam,
        _ => return None,
    })
}

/// Gmail snippets are HTML-escaped.
fn unescape(s: &str) -> String {
    s.replace("&#39;", "'")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn parse_from(v: &str) -> Address {
    let raw = format!("From: {v}\r\n\r\n");
    mail_parser::MessageParser::default()
        .parse_headers(raw.as_bytes())
        .and_then(|m| {
            m.from().and_then(|a| a.first()).and_then(|a| {
                a.address().map(|e| Address {
                    name: a.name().map(str::to_string).filter(|n| !n.is_empty()),
                    email: e.to_string(),
                })
            })
        })
        .unwrap_or(Address {
            name: None,
            email: v.to_string(),
        })
}

fn summary(m: Metadata) -> MessageSummary {
    let header = |n: &str| {
        m.payload
            .as_ref()
            .and_then(|p| p.headers.iter().find(|h| h.name.eq_ignore_ascii_case(n)))
            .map(|h| h.value.clone())
    };
    let date = m
        .internal_date
        .as_deref()
        .and_then(|ms| ms.parse::<i64>().ok())
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|d| d.to_rfc3339())
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    MessageSummary {
        from: header("From").map(|f| parse_from(&f)).unwrap_or(Address {
            name: None,
            email: "unknown@invalid".into(),
        }),
        subject: header("Subject").unwrap_or_default(),
        snippet: unescape(&m.snippet),
        date,
        unread: m.label_ids.iter().any(|l| l == "UNREAD"),
        flagged: m.label_ids.iter().any(|l| l == "STARRED"),
        thread_id: m.thread_id,
        id: m.id,
    }
}

pub fn decode_raw(s: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(s.trim_end_matches('='))
        .or_else(|_| URL_SAFE.decode(s))
        .map_err(|e| ProviderError::Protocol(format!("bad base64: {e}")))
}

impl GmailProvider {
    pub fn new(token: Arc<dyn AccessToken>) -> Self {
        Self::with_base(BASE, token)
    }

    pub fn with_base(base: &str, token: Arc<dyn AccessToken>) -> Self {
        Self {
            api: ApiClient::new(base, token),
        }
    }

    pub async fn email_address(&self) -> Result<String> {
        Ok(self.api.json::<Profile>("/profile").await?.email_address)
    }

    async fn metadata(&self, id: &str) -> Result<Metadata> {
        self.api
            .json(&format!(
                "/messages/{id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject"
            ))
            .await
    }

    /// Fetch metadata for many ids; ids that vanished meanwhile are skipped.
    async fn metadata_many(&self, ids: Vec<String>) -> Result<Vec<Metadata>> {
        let results: Vec<Option<Metadata>> = stream::iter(ids)
            .map(|id| async move {
                match self.metadata(&id).await {
                    Ok(m) => Ok(Some(m)),
                    Err(ProviderError::NotFound) => Ok(None),
                    Err(e) => Err(e),
                }
            })
            .buffered(CONCURRENCY)
            .try_collect()
            .await?;
        Ok(results.into_iter().flatten().collect())
    }

    async fn modify(&self, id: &str, add: &[&str], remove: &[&str]) -> Result<()> {
        let body = json!({ "addLabelIds": add, "removeLabelIds": remove });
        self.api
            .send(Method::POST, &format!("/messages/{id}/modify"), |r| {
                r.json(&body)
            })
            .await?;
        Ok(())
    }

    async fn full_sync(&self, folder: &Folder) -> Result<SyncBatch> {
        // Take the history id first so changes during listing are not lost.
        let history_id = self.api.json::<Profile>("/profile").await?.history_id;
        let list: MessageList = self
            .api
            .json(&format!(
                "/messages?labelIds={}&maxResults={INITIAL_WINDOW}",
                urlencode(&folder.id)
            ))
            .await?;
        let ids: Vec<String> = list.messages.into_iter().map(|m| m.id).collect();
        let upserted: Vec<MessageSummary> = self
            .metadata_many(ids.clone())
            .await?
            .into_iter()
            .map(summary)
            .collect();
        Ok(SyncBatch {
            present: Some(upserted.iter().map(|m| m.id.clone()).collect()),
            upserted,
            next: SyncCursor(Some(history_id)),
            ..Default::default()
        })
    }

    async fn incremental_sync(&self, folder: &Folder, start: &str) -> Result<SyncBatch> {
        let mut changed: HashSet<String> = HashSet::new();
        let mut deleted: HashSet<String> = HashSet::new();
        let mut page_token: Option<String> = None;
        let mut latest = start.to_string();
        loop {
            let mut path = format!(
                "/history?startHistoryId={}&maxResults=500",
                urlencode(start)
            );
            if let Some(t) = &page_token {
                path += &format!("&pageToken={}", urlencode(t));
            }
            let page: HistoryPage = match self.api.json(&path).await {
                Err(ProviderError::NotFound) => return Err(ProviderError::CursorExpired),
                other => other?,
            };
            for h in page.history {
                for m in h.messages_added {
                    if m.message.label_ids.contains(&folder.id) {
                        changed.insert(m.message.id);
                    }
                }
                for m in h.labels_added.into_iter().chain(h.labels_removed) {
                    // Any label change can flip UNREAD/STARRED or membership.
                    if m.label_ids.contains(&folder.id)
                        || m.message.label_ids.contains(&folder.id)
                        || m.label_ids.iter().any(|l| l == "UNREAD" || l == "STARRED")
                    {
                        changed.insert(m.message.id);
                    }
                }
                for m in h.messages_deleted {
                    deleted.insert(m.message.id);
                }
            }
            if let Some(h) = page.history_id {
                latest = h;
            }
            match page.next_page_token {
                Some(t) => page_token = Some(t),
                None => break,
            }
        }

        let mut batch = SyncBatch {
            next: SyncCursor(Some(latest)),
            ..Default::default()
        };
        let to_fetch: Vec<String> = changed.difference(&deleted).cloned().collect();
        let fetched: HashMap<String, Metadata> = self
            .metadata_many(to_fetch.clone())
            .await?
            .into_iter()
            .map(|m| (m.id.clone(), m))
            .collect();
        for id in to_fetch {
            match fetched.get(&id) {
                Some(m) if m.label_ids.contains(&folder.id) => {}
                _ => batch.removed.push(id),
            }
        }
        for (_, m) in fetched {
            if m.label_ids.contains(&folder.id) {
                batch.upserted.push(summary(m));
            }
        }
        batch.removed.extend(deleted);
        Ok(batch)
    }
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

#[async_trait]
impl MailProvider for GmailProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Gmail
    }

    async fn list_folders(&self) -> Result<Vec<Folder>> {
        let labels: Labels = self.api.json("/labels").await?;
        Ok(labels
            .labels
            .into_iter()
            .filter_map(|l| match role_of(&l.id) {
                Some(role) => Some(Folder {
                    id: l.id,
                    name: l.name,
                    role,
                }),
                None if l.kind == "user" => Some(Folder {
                    id: l.id,
                    name: l.name,
                    role: FolderRole::Other,
                }),
                None => None, // UNREAD, STARRED, CATEGORY_*, CHAT, ...
            })
            .collect())
    }

    async fn sync(&self, folder: &Folder, cursor: &SyncCursor) -> Result<SyncBatch> {
        match &cursor.0 {
            None => self.full_sync(folder).await,
            Some(h) => match self.incremental_sync(folder, h).await {
                Err(ProviderError::CursorExpired) => self.full_sync(folder).await,
                other => other,
            },
        }
    }

    async fn fetch_raw(&self, message_id: &str) -> Result<Vec<u8>> {
        let r: Raw = self
            .api
            .json(&format!("/messages/{message_id}?format=raw"))
            .await?;
        decode_raw(&r.raw)
    }

    async fn send(&self, from: &Address, message: &OutgoingMessage) -> Result<()> {
        let raw = crate::mime::build(from, message, true)?;
        let body = json!({ "raw": URL_SAFE_NO_PAD.encode(raw) });
        self.api
            .send(Method::POST, "/messages/send", |r| r.json(&body))
            .await?;
        Ok(())
    }

    async fn move_message(&self, message_id: &str, from: &Folder, to: &Folder) -> Result<()> {
        self.modify(message_id, &[&to.id], &[&from.id]).await
    }

    async fn archive(&self, message_id: &str, from: &Folder) -> Result<()> {
        self.modify(message_id, &[], &[&from.id]).await
    }

    async fn set_flags(
        &self,
        message_id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> Result<()> {
        let mut add = vec![];
        let mut remove = vec![];
        match unread {
            Some(true) => add.push("UNREAD"),
            Some(false) => remove.push("UNREAD"),
            None => {}
        }
        match flagged {
            Some(true) => add.push("STARRED"),
            Some(false) => remove.push("STARRED"),
            None => {}
        }
        if add.is_empty() && remove.is_empty() {
            return Ok(());
        }
        self.modify(message_id, &add, &remove).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oauth::StaticToken;
    use mockito::Matcher;

    fn provider(server: &mockito::Server) -> GmailProvider {
        GmailProvider::with_base(&server.url(), Arc::new(StaticToken("tok".into())))
    }

    fn inbox() -> Folder {
        Folder {
            id: "INBOX".into(),
            name: "INBOX".into(),
            role: FolderRole::Inbox,
        }
    }

    fn meta_body(id: &str, labels: &[&str]) -> String {
        json!({
            "id": id, "threadId": "t1", "labelIds": labels,
            "snippet": "It&#39;s here", "internalDate": "1764547200000",
            "payload": { "headers": [
                { "name": "From", "value": "=?UTF-8?B?5bGx55Sw?= <y@example.jp>" },
                { "name": "Subject", "value": "見積もり" }
            ]}
        })
        .to_string()
    }

    #[tokio::test]
    async fn lists_system_and_user_labels_only() {
        let mut s = mockito::Server::new_async().await;
        s.mock("GET", "/labels")
            .match_header("authorization", "Bearer tok")
            .with_body(
                json!({"labels": [
                    {"id": "INBOX", "name": "INBOX", "type": "system"},
                    {"id": "UNREAD", "name": "UNREAD", "type": "system"},
                    {"id": "CATEGORY_SOCIAL", "name": "CATEGORY_SOCIAL", "type": "system"},
                    {"id": "SENT", "name": "SENT", "type": "system"},
                    {"id": "Label_1", "name": "仕事", "type": "user"}
                ]})
                .to_string(),
            )
            .create_async()
            .await;
        let f = provider(&s).list_folders().await.unwrap();
        let ids: Vec<_> = f.iter().map(|f| (f.id.as_str(), f.role)).collect();
        assert_eq!(
            ids,
            [
                ("INBOX", FolderRole::Inbox),
                ("SENT", FolderRole::Sent),
                ("Label_1", FolderRole::Other)
            ]
        );
    }

    #[tokio::test]
    async fn full_then_incremental_sync() {
        let mut s = mockito::Server::new_async().await;
        s.mock("GET", "/profile")
            .with_body(r#"{"emailAddress":"me@gmail.com","historyId":"100"}"#)
            .create_async()
            .await;
        s.mock("GET", "/messages")
            .match_query(Matcher::AllOf(vec![
                Matcher::UrlEncoded("labelIds".into(), "INBOX".into()),
                Matcher::UrlEncoded("maxResults".into(), "200".into()),
            ]))
            .with_body(r#"{"messages":[{"id":"m1"}]}"#)
            .create_async()
            .await;
        s.mock("GET", "/messages/m1")
            .match_query(Matcher::UrlEncoded("format".into(), "metadata".into()))
            .with_body(meta_body("m1", &["INBOX", "UNREAD"]))
            .create_async()
            .await;

        let p = provider(&s);
        let b = p.sync(&inbox(), &SyncCursor::default()).await.unwrap();
        assert_eq!(b.next, SyncCursor(Some("100".into())));
        let m = &b.upserted[0];
        assert_eq!(m.subject, "見積もり");
        assert_eq!(m.from.name.as_deref(), Some("山田"));
        assert_eq!(m.snippet, "It's here");
        assert!(m.unread && !m.flagged);
        assert!(m.date.starts_with("2025-12-01"));

        // m1 gets read+starred, m2 arrives, m3 is archived (INBOX removed), m4 deleted.
        s.mock("GET", "/history")
            .match_query(Matcher::UrlEncoded("startHistoryId".into(), "100".into()))
            .with_body(
                json!({
                    "historyId": "120",
                    "history": [
                        {"labelsRemoved": [{"message": {"id": "m1", "labelIds": ["INBOX", "STARRED"]}, "labelIds": ["UNREAD"]}]},
                        {"messagesAdded": [{"message": {"id": "m2", "labelIds": ["INBOX"]}}]},
                        {"labelsRemoved": [{"message": {"id": "m3", "labelIds": []}, "labelIds": ["INBOX"]}]},
                        {"messagesDeleted": [{"message": {"id": "m4"}}]}
                    ]
                })
                .to_string(),
            )
            .create_async()
            .await;
        s.mock("GET", "/messages/m1")
            .match_query(Matcher::UrlEncoded("format".into(), "metadata".into()))
            .with_body(meta_body("m1", &["INBOX", "STARRED"]))
            .create_async()
            .await;
        s.mock("GET", "/messages/m2")
            .match_query(Matcher::UrlEncoded("format".into(), "metadata".into()))
            .with_body(meta_body("m2", &["INBOX", "UNREAD"]))
            .create_async()
            .await;
        s.mock("GET", "/messages/m3")
            .match_query(Matcher::UrlEncoded("format".into(), "metadata".into()))
            .with_body(meta_body("m3", &[]))
            .create_async()
            .await;

        let b = p.sync(&inbox(), &b.next).await.unwrap();
        assert_eq!(b.next, SyncCursor(Some("120".into())));
        let mut up: Vec<_> = b
            .upserted
            .iter()
            .map(|m| (m.id.as_str(), m.unread, m.flagged))
            .collect();
        up.sort();
        assert_eq!(up, [("m1", false, true), ("m2", true, false)]);
        let mut removed = b.removed.clone();
        removed.sort();
        assert_eq!(removed, ["m3", "m4"]);
    }

    #[tokio::test]
    async fn expired_history_falls_back_to_full_sync() {
        let mut s = mockito::Server::new_async().await;
        s.mock("GET", "/history")
            .match_query(Matcher::Any)
            .with_status(404)
            .create_async()
            .await;
        s.mock("GET", "/profile")
            .with_body(r#"{"emailAddress":"me@gmail.com","historyId":"500"}"#)
            .create_async()
            .await;
        s.mock("GET", "/messages")
            .match_query(Matcher::Any)
            .with_body(r#"{}"#)
            .create_async()
            .await;
        let b = provider(&s)
            .sync(&inbox(), &SyncCursor(Some("1".into())))
            .await
            .unwrap();
        assert_eq!(b.next, SyncCursor(Some("500".into())));
        assert_eq!(b.present, Some(vec![]));
    }

    #[tokio::test]
    async fn send_flags_archive_and_raw() {
        let mut s = mockito::Server::new_async().await;
        let send = s
            .mock("POST", "/messages/send")
            .match_body(Matcher::Regex(r#""raw":"[A-Za-z0-9_-]+""#.into()))
            .with_body("{}")
            .create_async()
            .await;
        let flags = s
            .mock("POST", "/messages/m1/modify")
            .match_body(Matcher::Json(
                json!({"addLabelIds": ["STARRED"], "removeLabelIds": ["UNREAD"]}),
            ))
            .with_body("{}")
            .create_async()
            .await;
        let archive = s
            .mock("POST", "/messages/m2/modify")
            .match_body(Matcher::Json(
                json!({"addLabelIds": [], "removeLabelIds": ["INBOX"]}),
            ))
            .with_body("{}")
            .create_async()
            .await;
        s.mock("GET", "/messages/m1")
            .match_query(Matcher::UrlEncoded("format".into(), "raw".into()))
            .with_body(
                json!({ "raw": URL_SAFE_NO_PAD.encode(b"Subject: hi\r\n\r\nbody") }).to_string(),
            )
            .create_async()
            .await;

        let p = provider(&s);
        let me = Address {
            name: None,
            email: "me@gmail.com".into(),
        };
        let msg = OutgoingMessage {
            to: vec![Address {
                name: None,
                email: "you@example.com".into(),
            }],
            subject: "s".into(),
            body_text: "b".into(),
            ..Default::default()
        };
        p.send(&me, &msg).await.unwrap();
        p.set_flags("m1", Some(false), Some(true)).await.unwrap();
        p.archive("m2", &inbox()).await.unwrap();
        assert_eq!(p.fetch_raw("m1").await.unwrap(), b"Subject: hi\r\n\r\nbody");
        send.assert_async().await;
        flags.assert_async().await;
        archive.assert_async().await;
    }

    #[tokio::test]
    async fn unauthorized_maps_to_auth_required() {
        let mut s = mockito::Server::new_async().await;
        s.mock("GET", "/labels")
            .with_status(401)
            .expect(2)
            .create_async()
            .await;
        let err = provider(&s).list_folders().await.unwrap_err();
        assert!(matches!(err, ProviderError::AuthRequired));
    }
}
