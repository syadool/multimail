//! Outlook / Microsoft 365 via Microsoft Graph.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Method;
use serde::Deserialize;
use serde_json::json;

use super::http::ApiClient;
use super::{
    Address, Folder, FolderRole, MailProvider, MessageSummary, OutgoingMessage, ProviderError,
    ProviderKind, Result, SyncBatch, SyncCursor,
};
use crate::oauth::AccessToken;

pub const BASE: &str = "https://graph.microsoft.com/v1.0";
const SELECT: &str = "subject,from,receivedDateTime,isRead,flag,bodyPreview,conversationId";
/// Safety cap on pages followed in one sync call.
const MAX_PAGES: usize = 50;

const WELL_KNOWN: &[(&str, FolderRole)] = &[
    ("inbox", FolderRole::Inbox),
    ("sentitems", FolderRole::Sent),
    ("drafts", FolderRole::Drafts),
    ("archive", FolderRole::Archive),
    ("deleteditems", FolderRole::Trash),
    ("junkemail", FolderRole::Spam),
];

pub struct GraphProvider {
    api: ApiClient,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Me {
    mail: Option<String>,
    user_principal_name: String,
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphFolder {
    id: String,
    display_name: String,
}

#[derive(Deserialize)]
struct FolderPage {
    value: Vec<GraphFolder>,
}

#[derive(Deserialize)]
struct DeltaPage {
    #[serde(default)]
    value: Vec<DeltaItem>,
    #[serde(rename = "@odata.nextLink")]
    next_link: Option<String>,
    #[serde(rename = "@odata.deltaLink")]
    delta_link: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeltaItem {
    id: String,
    #[serde(rename = "@removed")]
    removed: Option<serde_json::Value>,
    subject: Option<String>,
    from: Option<EmailAddressWrapper>,
    received_date_time: Option<String>,
    is_read: Option<bool>,
    flag: Option<FlagStatus>,
    body_preview: Option<String>,
    conversation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmailAddressWrapper {
    email_address: EmailAddress,
}

#[derive(Deserialize)]
struct EmailAddress {
    name: Option<String>,
    address: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FlagStatus {
    flag_status: String,
}

fn summary(i: DeltaItem) -> MessageSummary {
    let from = i
        .from
        .map(|f| f.email_address)
        .and_then(|e| {
            e.address.map(|a| Address {
                name: e.name.filter(|n| !n.is_empty() && n != &a),
                email: a,
            })
        })
        .unwrap_or(Address {
            name: None,
            email: "unknown@invalid".into(),
        });
    MessageSummary {
        id: i.id,
        thread_id: i.conversation_id,
        from,
        subject: i.subject.unwrap_or_default(),
        snippet: i.body_preview.unwrap_or_default(),
        date: i
            .received_date_time
            .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
        unread: !i.is_read.unwrap_or(true),
        flagged: i.flag.is_some_and(|f| f.flag_status == "flagged"),
    }
}

impl GraphProvider {
    pub fn new(token: Arc<dyn AccessToken>) -> Self {
        Self::with_base(BASE, token)
    }

    pub fn with_base(base: &str, token: Arc<dyn AccessToken>) -> Self {
        Self {
            api: ApiClient::new(base, token),
        }
    }

    /// (email, display name) of the signed-in user.
    pub async fn me(&self) -> Result<(String, Option<String>)> {
        let me: Me = self
            .api
            .json("/me?$select=mail,userPrincipalName,displayName")
            .await?;
        Ok((me.mail.unwrap_or(me.user_principal_name), me.display_name))
    }

    async fn well_known_ids(&self) -> Result<HashMap<String, FolderRole>> {
        let mut out = HashMap::new();
        for (name, role) in WELL_KNOWN {
            match self
                .api
                .json::<GraphFolder>(&format!("/me/mailFolders/{name}?$select=id"))
                .await
            {
                Ok(f) => {
                    out.insert(f.id, *role);
                }
                // `archive` doesn't exist on every mailbox.
                Err(ProviderError::NotFound) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl MailProvider for GraphProvider {
    fn kind(&self) -> ProviderKind {
        ProviderKind::Outlook
    }

    async fn list_folders(&self) -> Result<Vec<Folder>> {
        let roles = self.well_known_ids().await?;
        let page: FolderPage = self
            .api
            .json("/me/mailFolders?$top=200&$select=id,displayName")
            .await?;
        Ok(page
            .value
            .into_iter()
            .map(|f| Folder {
                role: roles.get(&f.id).copied().unwrap_or(FolderRole::Other),
                id: f.id,
                name: f.display_name,
            })
            .collect())
    }

    async fn sync(&self, folder: &Folder, cursor: &SyncCursor) -> Result<SyncBatch> {
        let initial = cursor.0.is_none();
        let mut url = cursor.0.clone().unwrap_or_else(|| {
            format!(
                "/me/mailFolders/{}/messages/delta?$select={SELECT}",
                folder.id
            )
        });
        let mut batch = SyncBatch::default();
        for _ in 0..MAX_PAGES {
            let res = self
                .api
                .send(Method::GET, &url, |r| {
                    r.header("Prefer", "odata.maxpagesize=100")
                })
                .await;
            let page: DeltaPage = match res {
                Ok(r) => r
                    .json()
                    .await
                    .map_err(|e| ProviderError::Protocol(e.to_string()))?,
                Err(ProviderError::CursorExpired) if !initial => {
                    return self.sync(folder, &SyncCursor::default()).await
                }
                Err(e) => return Err(e),
            };
            for item in page.value {
                if item.removed.is_some() {
                    batch.removed.push(item.id);
                } else {
                    batch.upserted.push(summary(item));
                }
            }
            if let Some(d) = page.delta_link {
                batch.next = SyncCursor(Some(d));
                if initial {
                    batch.present = Some(batch.upserted.iter().map(|m| m.id.clone()).collect());
                }
                return Ok(batch);
            }
            match page.next_link {
                Some(n) => url = n,
                None => return Err(ProviderError::Protocol("delta page without links".into())),
            }
        }
        // Resume from where we stopped on the next sync call.
        batch.next = SyncCursor(Some(url));
        Ok(batch)
    }

    async fn fetch_raw(&self, message_id: &str) -> Result<Vec<u8>> {
        let res = self
            .api
            .send(
                Method::GET,
                &format!("/me/messages/{message_id}/$value"),
                |r| r,
            )
            .await?;
        Ok(res.bytes().await?.to_vec())
    }

    async fn send(&self, from: &Address, message: &OutgoingMessage) -> Result<()> {
        let raw = crate::mime::build(from, message, true)?;
        let body = STANDARD.encode(raw);
        self.api
            .send(Method::POST, "/me/sendMail", |r| {
                r.header("Content-Type", "text/plain").body(body.clone())
            })
            .await?;
        Ok(())
    }

    async fn move_message(&self, message_id: &str, _from: &Folder, to: &Folder) -> Result<()> {
        let body = json!({ "destinationId": to.id });
        self.api
            .send(
                Method::POST,
                &format!("/me/messages/{message_id}/move"),
                |r| r.json(&body),
            )
            .await?;
        Ok(())
    }

    async fn archive(&self, message_id: &str, _from: &Folder) -> Result<()> {
        let body = json!({ "destinationId": "archive" });
        self.api
            .send(
                Method::POST,
                &format!("/me/messages/{message_id}/move"),
                |r| r.json(&body),
            )
            .await?;
        Ok(())
    }

    async fn set_flags(
        &self,
        message_id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> Result<()> {
        let mut body = serde_json::Map::new();
        if let Some(u) = unread {
            body.insert("isRead".into(), json!(!u));
        }
        if let Some(f) = flagged {
            body.insert(
                "flag".into(),
                json!({ "flagStatus": if f { "flagged" } else { "notFlagged" } }),
            );
        }
        if body.is_empty() {
            return Ok(());
        }
        let body = serde_json::Value::Object(body);
        self.api
            .send(Method::PATCH, &format!("/me/messages/{message_id}"), |r| {
                r.json(&body)
            })
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oauth::StaticToken;
    use mockito::Matcher;

    fn provider(s: &mockito::Server) -> GraphProvider {
        GraphProvider::with_base(&s.url(), Arc::new(StaticToken("tok".into())))
    }

    #[tokio::test]
    async fn folders_get_roles_from_well_known_names() {
        let mut s = mockito::Server::new_async().await;
        for (name, id) in [
            ("inbox", "F-IN"),
            ("sentitems", "F-SENT"),
            ("drafts", "F-DR"),
            ("deleteditems", "F-DEL"),
            ("junkemail", "F-JUNK"),
        ] {
            s.mock("GET", format!("/me/mailFolders/{name}").as_str())
                .match_query(Matcher::Any)
                .with_body(json!({"id": id, "displayName": name}).to_string())
                .create_async()
                .await;
        }
        s.mock("GET", "/me/mailFolders/archive")
            .match_query(Matcher::Any)
            .with_status(404)
            .create_async()
            .await;
        s.mock("GET", "/me/mailFolders")
            .match_query(Matcher::Any)
            .with_body(
                json!({"value": [
                    {"id": "F-IN", "displayName": "受信トレイ"},
                    {"id": "F-SENT", "displayName": "送信済みアイテム"},
                    {"id": "F-X", "displayName": "プロジェクト"}
                ]})
                .to_string(),
            )
            .create_async()
            .await;
        let f = provider(&s).list_folders().await.unwrap();
        let roles: Vec<_> = f.iter().map(|f| (f.name.as_str(), f.role)).collect();
        assert_eq!(
            roles,
            [
                ("受信トレイ", FolderRole::Inbox),
                ("送信済みアイテム", FolderRole::Sent),
                ("プロジェクト", FolderRole::Other)
            ]
        );
    }

    #[tokio::test]
    async fn delta_sync_follows_pages_and_handles_removals() {
        let mut s = mockito::Server::new_async().await;
        let base = s.url();
        s.mock("GET", "/me/mailFolders/F-IN/messages/delta")
            .match_query(Matcher::Any)
            .match_header("prefer", "odata.maxpagesize=100")
            .with_body(
                json!({
                    "value": [{
                        "id": "a", "subject": "Hello", "isRead": false,
                        "from": {"emailAddress": {"name": "Alice", "address": "alice@example.com"}},
                        "receivedDateTime": "2026-12-01T00:00:00Z",
                        "flag": {"flagStatus": "flagged"}, "bodyPreview": "hi", "conversationId": "c1"
                    }],
                    "@odata.nextLink": format!("{base}/page2")
                })
                .to_string(),
            )
            .create_async()
            .await;
        s.mock("GET", "/page2")
            .with_body(
                json!({
                    "value": [{"id": "b", "subject": "Second", "isRead": true}],
                    "@odata.deltaLink": format!("{base}/delta-token-1")
                })
                .to_string(),
            )
            .create_async()
            .await;

        let p = provider(&s);
        let inbox = Folder {
            id: "F-IN".into(),
            name: "Inbox".into(),
            role: FolderRole::Inbox,
        };
        let b = p.sync(&inbox, &SyncCursor::default()).await.unwrap();
        assert_eq!(b.upserted.len(), 2);
        let a = &b.upserted[0];
        assert!(a.unread && a.flagged);
        assert_eq!(a.from.name.as_deref(), Some("Alice"));
        assert_eq!(b.present.as_ref().unwrap().len(), 2);
        assert_eq!(
            b.next.0.as_deref(),
            Some(format!("{base}/delta-token-1").as_str())
        );

        s.mock("GET", "/delta-token-1")
            .with_body(
                json!({
                    "value": [{"id": "a", "@removed": {"reason": "deleted"}}],
                    "@odata.deltaLink": format!("{base}/delta-token-2")
                })
                .to_string(),
            )
            .create_async()
            .await;
        let b = p.sync(&inbox, &b.next).await.unwrap();
        assert_eq!(b.removed, ["a"]);
        assert!(b.present.is_none());
    }

    #[tokio::test]
    async fn send_patch_and_archive() {
        let mut s = mockito::Server::new_async().await;
        let send = s
            .mock("POST", "/me/sendMail")
            .match_header("content-type", "text/plain")
            .match_body(Matcher::Regex("^[A-Za-z0-9+/=]+$".into()))
            .with_status(202)
            .create_async()
            .await;
        let patch = s
            .mock("PATCH", "/me/messages/a")
            .match_body(Matcher::Json(
                json!({"isRead": true, "flag": {"flagStatus": "notFlagged"}}),
            ))
            .with_body("{}")
            .create_async()
            .await;
        let archive = s
            .mock("POST", "/me/messages/a/move")
            .match_body(Matcher::Json(json!({"destinationId": "archive"})))
            .with_body("{}")
            .create_async()
            .await;
        let p = provider(&s);
        let me = Address {
            name: None,
            email: "me@outlook.com".into(),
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
        p.set_flags("a", Some(false), Some(false)).await.unwrap();
        let inbox = Folder {
            id: "F-IN".into(),
            name: "Inbox".into(),
            role: FolderRole::Inbox,
        };
        p.archive("a", &inbox).await.unwrap();
        send.assert_async().await;
        patch.assert_async().await;
        archive.assert_async().await;
    }
}
