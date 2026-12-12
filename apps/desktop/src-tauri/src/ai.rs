//! AI assist: thread summaries, reply drafts and inbox classification through
//! the multimail server. Results are cached on this device (never synced).
//!
//! Only what the user asks for is sent: summaries and drafts on a button
//! press, classification when the user turns on auto-classify in settings
//! (it is off by default) or classifies messages by hand.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::cloud::{AiUsage, Summary};
use crate::cloud_sync::CloudSync;
use crate::error::{AppError, AppResult};
use crate::mail::MailService;
use crate::mime;
use crate::store::{now_ms, AiCandidate, AiLabel, Store};

/// Setting that turns on classification of new inbox mail.
pub const SETTING_AUTO_CLASSIFY: &str = "aiAutoClassify";
/// Auto-classify stops while fewer than this many calls are left today, so
/// summaries and drafts stay available.
pub const AUTO_CLASSIFY_RESERVE: u32 = 10;
/// Only mail this recent is auto-classified.
const AUTO_CLASSIFY_DAYS: i64 = 3;
/// The server accepts at most this many messages per classify call.
pub const CLASSIFY_BATCH: usize = 50;
/// Messages of a thread sent for summaries and drafts.
const THREAD_LIMIT: u32 = 20;
/// Body characters per message for summaries and drafts (the server trims further).
const BODY_CHARS: usize = 20_000;
/// Body characters per message for classification.
const CLASSIFY_BODY_CHARS: usize = 2_000;
const KV_PAUSED_UNTIL: &str = "ai_classify_paused_until";

/// What the user wants the reply to do.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftOptions {
    pub intent: String,
    pub formality: String,
    pub instructions: Option<String>,
}

pub struct AiService {
    store: Arc<Store>,
    mail: Arc<MailService>,
    cloud: Arc<CloudSync>,
    /// One auto-classify run at a time.
    auto_lock: Mutex<()>,
}

fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// RFC 3339 with offset, as the server expects; unparseable dates become "now".
fn normalize_date(date: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(date)
        .or_else(|_| chrono::DateTime::parse_from_rfc2822(date))
        .map(|d| d.to_rfc3339())
        .unwrap_or_else(|_| chrono::Utc::now().to_rfc3339())
}

fn address_json(name: Option<&str>, email: &str) -> Value {
    let mut a = json!({ "email": clip(email, 500) });
    if let Some(name) = name.filter(|n| !n.is_empty()) {
        a["name"] = json!(clip(name, 500));
    }
    a
}

/// A message in the server's `MessageForAi` shape, using the cached body when
/// there is one and the list snippet otherwise.
pub fn message_for_ai(c: &AiCandidate, body_chars: usize) -> Value {
    let parsed = c.raw.as_deref().and_then(|r| mime::parse(r).ok());
    let body = parsed
        .as_ref()
        .and_then(|p| p.text.clone())
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| c.snippet.clone());
    let to: Vec<Value> = parsed
        .as_ref()
        .map(|p| {
            p.to.iter()
                .take(100)
                .map(|a| address_json(a.name.as_deref(), &a.email))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "from": address_json(c.from.name.as_deref(), &c.from.email),
        "to": to,
        "date": normalize_date(&c.date),
        "subject": clip(&c.subject, 1000),
        "bodyText": clip(body.trim(), body_chars),
    })
}

fn locale_of(settings: &Value) -> &'static str {
    match settings.get("locale").and_then(Value::as_str) {
        Some("ja") => "ja",
        _ => "en",
    }
}

fn check_locale(locale: &str) -> AppResult<&str> {
    match locale {
        "ja" | "en" => Ok(locale),
        _ => Err(AppError::Invalid(format!("unsupported locale {locale}"))),
    }
}

impl AiService {
    pub fn new(store: Arc<Store>, mail: Arc<MailService>, cloud: Arc<CloudSync>) -> Self {
        Self {
            store,
            mail,
            cloud,
            auto_lock: Mutex::new(()),
        }
    }

    pub async fn usage(&self) -> AppResult<AiUsage> {
        self.cloud.cloud.ai_usage().await
    }

    /// The thread of a message, oldest first, with its body downloaded if needed.
    async fn thread(&self, account_id: &str, id: &str) -> AppResult<Vec<AiCandidate>> {
        // Makes sure the selected message's body is cached.
        self.mail.message(account_id, id).await?;
        let mut thread = self.store.thread_messages(account_id, id, THREAD_LIMIT)?;
        // Replies are to the selected message: drop anything newer.
        if let Some(pos) = thread.iter().position(|m| m.id == id) {
            thread.truncate(pos + 1);
        }
        Ok(thread)
    }

    pub fn cached_summary(
        &self,
        account_id: &str,
        id: &str,
        locale: &str,
    ) -> AppResult<Option<Summary>> {
        Ok(self
            .store
            .summary_cache(account_id, id, check_locale(locale)?)?
            .and_then(|v| serde_json::from_value(v).ok()))
    }

    /// Summary of the message's thread; cached unless `refresh`.
    pub async fn summarize(
        &self,
        account_id: &str,
        id: &str,
        locale: &str,
        refresh: bool,
    ) -> AppResult<Summary> {
        let locale = check_locale(locale)?;
        if !refresh {
            if let Some(s) = self.cached_summary(account_id, id, locale)? {
                return Ok(s);
            }
        }
        let thread = self.thread(account_id, id).await?;
        let req = json!({
            "locale": locale,
            "thread": thread.iter().map(|m| message_for_ai(m, BODY_CHARS)).collect::<Vec<_>>(),
        });
        let summary = self.cloud.cloud.ai_summarize(&req).await?;
        self.store.set_summary_cache(
            account_id,
            id,
            locale,
            &serde_json::to_value(&summary).map_err(|e| AppError::Other(e.to_string()))?,
        )?;
        Ok(summary)
    }

    /// A reply body for the message, written as the account's owner.
    pub async fn draft(
        &self,
        account_id: &str,
        id: &str,
        locale: &str,
        options: &DraftOptions,
    ) -> AppResult<String> {
        let locale = check_locale(locale)?;
        let account = self.store.get_account(account_id)?;
        let thread = self.thread(account_id, id).await?;
        let me = address_json(account.display_name.as_deref(), &account.email);
        let mut req = json!({
            "locale": locale,
            "thread": thread.iter().map(|m| message_for_ai(m, BODY_CHARS)).collect::<Vec<_>>(),
            "intent": options.intent,
            "formality": options.formality,
            "me": me,
        });
        if let Some(i) = options
            .instructions
            .as_deref()
            .map(str::trim)
            .filter(|i| !i.is_empty())
        {
            req["instructions"] = json!(clip(i, 2000));
        }
        self.cloud.cloud.ai_draft(&req).await
    }

    /// Classifies the given messages (account id, message id). Returns how many were labeled.
    pub async fn classify(&self, ids: &[(String, String)], locale: &str) -> AppResult<usize> {
        let locale = check_locale(locale)?;
        let candidates = self.store.candidates(ids)?;
        self.classify_candidates(&candidates, locale).await
    }

    async fn classify_candidates(&self, all: &[AiCandidate], locale: &str) -> AppResult<usize> {
        let mut labeled = 0;
        for batch in all.chunks(CLASSIFY_BATCH) {
            // Short positional ids keep the request small and avoid id length limits.
            let req = json!({
                "locale": locale,
                "messages": batch.iter().enumerate().map(|(i, m)| json!({
                    "id": i.to_string(),
                    "message": message_for_ai(m, CLASSIFY_BODY_CHARS),
                })).collect::<Vec<_>>(),
            });
            for r in self.cloud.cloud.ai_classify(&req).await? {
                let Some(m) = r.id.parse::<usize>().ok().and_then(|i| batch.get(i)) else {
                    continue;
                };
                let label = AiLabel {
                    category: r.category,
                    priority: r.priority.clamp(1, 5),
                    reason: r.reason,
                };
                self.store.set_label(&m.account_id, &m.id, &label)?;
                labeled += 1;
            }
        }
        Ok(labeled)
    }

    /// Classifies new inbox mail when the user has turned it on. One server call
    /// per run at most; pauses until the quota resets when few calls are left.
    pub async fn auto_classify(&self) -> AppResult<usize> {
        let Ok(_guard) = self.auto_lock.try_lock() else {
            return Ok(0);
        };
        let settings = self.cloud.settings()?;
        if settings.get(SETTING_AUTO_CLASSIFY).and_then(Value::as_bool) != Some(true)
            || !self.cloud.cloud.signed_in()?
        {
            return Ok(0);
        }
        let paused_until: i64 = self
            .store
            .kv_get(KV_PAUSED_UNTIL)?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        if now_ms() < paused_until {
            return Ok(0);
        }
        let since = (chrono::Utc::now() - chrono::Duration::days(AUTO_CLASSIFY_DAYS)).to_rfc3339();
        let pending = self
            .store
            .unclassified_inbox(&since, CLASSIFY_BATCH as u32)?;
        if pending.is_empty() {
            return Ok(0);
        }
        let usage = self.usage().await?;
        if usage.used + AUTO_CLASSIFY_RESERVE >= usage.limit {
            self.store
                .kv_set(KV_PAUSED_UNTIL, &usage.reset_at.to_string())?;
            return Ok(0);
        }
        match self
            .classify_candidates(&pending, locale_of(&settings))
            .await
        {
            Err(AppError::QuotaExceeded) => {
                self.store
                    .kv_set(KV_PAUSED_UNTIL, &usage.reset_at.to_string())?;
                Ok(0)
            }
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::Account;
    use crate::cloud::CloudClient;
    use crate::providers::{Address, Folder, FolderRole, MessageSummary, ProviderKind, SyncBatch};
    use crate::secrets::{MemoryStore, SecretStore, CLOUD_REFRESH_KEY};
    use mockito::Matcher;

    struct Env {
        ai: AiService,
        store: Arc<Store>,
        cloud: Arc<CloudSync>,
    }

    async fn server() -> mockito::ServerGuard {
        let mut s = mockito::Server::new_async().await;
        s.mock("POST", "/v1/auth/refresh")
            .with_body(r#"{"accessToken":"at","expiresIn":900,"refreshToken":"rt","deviceId":"d"}"#)
            .create_async()
            .await;
        s
    }

    fn summary(id: &str, thread: Option<&str>, date: &str, subject: &str) -> MessageSummary {
        MessageSummary {
            id: id.into(),
            thread_id: thread.map(str::to_string),
            from: Address {
                name: Some("Sato".into()),
                email: "sato@example.com".into(),
            },
            subject: subject.into(),
            snippet: format!("snippet {id}"),
            date: date.into(),
            unread: true,
            flagged: false,
        }
    }

    fn env(server: &mockito::ServerGuard) -> Env {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let secrets: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        let mail = Arc::new(MailService::new(
            store.clone(),
            secrets.clone(),
            Box::new(|_, _| Err(AppError::Other("no providers in this test".into()))),
        ));
        let cloud = Arc::new(CloudSync::new(
            store.clone(),
            mail.clone(),
            Arc::new(CloudClient::new(&server.url(), secrets).unwrap()),
        ));
        store
            .insert_account(&Account {
                id: "a".into(),
                kind: ProviderKind::Imap,
                email: "me@example.com".into(),
                display_name: Some("Taro".into()),
                imap: None,
                needs_auth: false,
            })
            .unwrap();
        store
            .replace_folders(
                "a",
                &[Folder {
                    id: "INBOX".into(),
                    name: "Inbox".into(),
                    role: FolderRole::Inbox,
                }],
            )
            .unwrap();
        let now = chrono::Utc::now();
        let recent = |h: i64| (now - chrono::Duration::hours(h)).to_rfc3339();
        let batch = SyncBatch {
            upserted: vec![
                summary("1", Some("t"), &recent(30), "見積もり"),
                summary("2", Some("t"), &recent(20), "Re: 見積もり"),
                summary("3", Some("t"), &recent(10), "Re: Re: 見積もり"),
                summary("old", None, &recent(24 * 10), "古い"),
            ],
            ..Default::default()
        };
        store.apply_batch("a", "INBOX", &batch).unwrap();
        let raw = b"From: Sato <sato@example.com>\r\nTo: Taro <me@example.com>\r\nSubject: Re: x\r\n\r\nPlease reply by Friday.\r\n";
        store.set_raw("a", "2", raw, "Please reply").unwrap();
        Env {
            ai: AiService::new(store.clone(), mail, cloud.clone()),
            store,
            cloud,
        }
    }

    #[tokio::test]
    async fn summarizes_the_thread_up_to_the_message_and_caches() {
        let mut s = server().await;
        let m = s
            .mock("POST", "/v1/ai/summarize")
            .match_body(Matcher::PartialJson(json!({
                "locale": "ja",
                "thread": [
                    { "subject": "見積もり", "bodyText": "snippet 1" },
                    { "subject": "Re: 見積もり", "bodyText": "Please reply by Friday." },
                ],
            })))
            .with_body(r#"{"summary":"S","actionItems":["返信"],"deadline":"2026-12-05"}"#)
            .expect(2)
            .create_async()
            .await;
        let e = env(&s);
        assert_eq!(e.ai.cached_summary("a", "2", "ja").unwrap(), None);
        let first = e.ai.summarize("a", "2", "ja", false).await.unwrap();
        assert_eq!(first.action_items, ["返信"]);
        // Cached: no second request.
        assert_eq!(e.ai.summarize("a", "2", "ja", false).await.unwrap(), first);
        assert_eq!(e.ai.cached_summary("a", "2", "ja").unwrap(), Some(first));
        // Refresh asks again.
        e.ai.summarize("a", "2", "ja", true).await.unwrap();
        m.assert_async().await;
        assert!(matches!(
            e.ai.summarize("a", "2", "fr", false).await,
            Err(AppError::Invalid(_))
        ));
    }

    #[tokio::test]
    async fn drafts_as_the_account_owner() {
        let mut s = server().await;
        let m = s
            .mock("POST", "/v1/ai/draft")
            .match_body(Matcher::PartialJson(json!({
                "intent": "accept",
                "formality": "formal",
                "instructions": "金曜に送ります",
                "me": { "name": "Taro", "email": "me@example.com" },
            })))
            .with_body(r#"{"body":"承知いたしました。"}"#)
            .create_async()
            .await;
        let e = env(&s);
        let options = DraftOptions {
            intent: "accept".into(),
            formality: "formal".into(),
            instructions: Some("  金曜に送ります ".into()),
        };
        assert_eq!(
            e.ai.draft("a", "2", "ja", &options).await.unwrap(),
            "承知いたしました。"
        );
        m.assert_async().await;
    }

    #[tokio::test]
    async fn surfaces_quota_and_refusals() {
        let mut s = server().await;
        s.mock("POST", "/v1/ai/summarize")
            .with_status(429)
            .with_body(r#"{"error":{"code":"quota_exceeded","message":"Daily AI limit reached"}}"#)
            .create_async()
            .await;
        s.mock("POST", "/v1/ai/draft")
            .with_status(422)
            .with_body(r#"{"error":{"code":"ai_refused","message":"declined"}}"#)
            .create_async()
            .await;
        let e = env(&s);
        assert!(matches!(
            e.ai.summarize("a", "2", "en", false).await,
            Err(AppError::QuotaExceeded)
        ));
        let options = DraftOptions {
            intent: "thank".into(),
            formality: "neutral".into(),
            instructions: None,
        };
        assert!(matches!(
            e.ai.draft("a", "2", "en", &options).await,
            Err(AppError::AiRefused)
        ));
    }

    fn usage_mock(used: u32) -> String {
        format!(r#"{{"plan":"free","used":{used},"limit":30,"resetAt":4102444800000}}"#)
    }

    #[tokio::test]
    async fn auto_classify_is_opt_in_and_labels_recent_inbox_mail() {
        let mut s = server().await;
        s.mock("GET", "/v1/ai/usage")
            .with_body(usage_mock(3))
            .create_async()
            .await;
        let classify = s
            .mock("POST", "/v1/ai/classify")
            .match_body(Matcher::PartialJson(json!({ "locale": "ja" })))
            .with_body(
                r#"{"results":[
                  {"id":"0","category":"action","priority":4,"reason":"依頼"},
                  {"id":"1","category":"important","priority":3,"reason":"取引先"},
                  {"id":"9","category":"other","priority":1,"reason":"unknown"}
                ]}"#,
            )
            .expect(1)
            .create_async()
            .await;
        let e = env(&s);
        // Off by default.
        assert_eq!(e.ai.auto_classify().await.unwrap(), 0);

        e.cloud
            .update_settings(json!({ SETTING_AUTO_CLASSIFY: true, "locale": "ja" }))
            .unwrap();
        assert_eq!(e.ai.auto_classify().await.unwrap(), 2);
        classify.assert_async().await;

        let labeled = e
            .store
            .list_messages(&crate::store::MessageQuery::default())
            .unwrap();
        let label = |id: &str| {
            labeled
                .iter()
                .find(|m| m.id == id)
                .and_then(|m| m.ai.as_ref())
                .map(|l| l.category.clone())
        };
        // Newest first: "3" was id 0, "2" was id 1. "1" is left for the next run; "old" is too old.
        assert_eq!(label("3").as_deref(), Some("action"));
        assert_eq!(label("2").as_deref(), Some("important"));
        assert_eq!(label("1"), None);
        assert_eq!(label("old"), None);
    }

    #[tokio::test]
    async fn auto_classify_leaves_calls_for_the_user() {
        let mut s = server().await;
        s.mock("GET", "/v1/ai/usage")
            .with_body(usage_mock(30 - AUTO_CLASSIFY_RESERVE))
            .expect(1)
            .create_async()
            .await;
        let classify = s
            .mock("POST", "/v1/ai/classify")
            .expect(0)
            .create_async()
            .await;
        let e = env(&s);
        e.cloud
            .update_settings(json!({ SETTING_AUTO_CLASSIFY: true }))
            .unwrap();
        assert_eq!(e.ai.auto_classify().await.unwrap(), 0);
        // Paused until the reset: no further usage checks either.
        assert_eq!(e.ai.auto_classify().await.unwrap(), 0);
        classify.assert_async().await;
        assert_eq!(
            e.store.kv_get(KV_PAUSED_UNTIL).unwrap().as_deref(),
            Some("4102444800000")
        );
    }

    fn candidate(raw: Option<&[u8]>, snippet: &str) -> AiCandidate {
        AiCandidate {
            account_id: "a".into(),
            id: "1".into(),
            from: Address {
                name: Some("Sato".into()),
                email: "sato@example.com".into(),
            },
            subject: "見積もり".into(),
            snippet: snippet.into(),
            date: "2026-12-01T09:00:00+09:00".into(),
            raw: raw.map(<[u8]>::to_vec),
        }
    }

    #[test]
    fn uses_cached_body_or_snippet() {
        let raw = b"From: Sato <sato@example.com>\r\nTo: Me <me@example.com>\r\nSubject: x\r\n\r\nFull body text\r\n";
        let v = message_for_ai(&candidate(Some(raw), "snip"), 100);
        assert_eq!(v["bodyText"], "Full body text");
        assert_eq!(v["to"][0]["email"], "me@example.com");
        assert_eq!(v["from"]["name"], "Sato");

        let v = message_for_ai(&candidate(None, "only the snippet"), 4);
        assert_eq!(v["bodyText"], "only");
        assert_eq!(v["to"], json!([]));
        assert_eq!(v["date"], "2026-12-01T09:00:00+09:00");
    }

    #[test]
    fn normalizes_dates() {
        assert_eq!(
            normalize_date("Mon, 01 Dec 2025 09:00:00 +0900"),
            "2025-12-01T09:00:00+09:00"
        );
        assert!(chrono::DateTime::parse_from_rfc3339(&normalize_date("garbage")).is_ok());
    }
}
