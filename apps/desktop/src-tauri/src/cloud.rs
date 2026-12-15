//! Client for the multimail server: passkey sign-in through the system
//! browser (loopback + PKCE), token refresh, account/device management and
//! the sync API.
//!
//! The refresh token lives in the OS keychain. The server rotates it on every
//! use and revokes the device if an old one is replayed, so refreshes are
//! serialized behind one lock.

use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::loopback::{pkce, random_state, wait_for_code};
use crate::secrets::{SecretStore, CLOUD_REFRESH_KEY};

/// Server base URL: `MULTIMAIL_SERVER_URL` at runtime or build time, else the
/// local `wrangler dev` address.
pub fn server_url() -> String {
    std::env::var("MULTIMAIL_SERVER_URL")
        .ok()
        .or_else(|| option_env!("MULTIMAIL_SERVER_URL").map(str::to_string))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://localhost:8787".into())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub id: String,
    pub display_name: String,
    pub locale: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_seen_at: i64,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Passkey {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PushItem {
    pub kind: String,
    pub item_id: String,
    pub payload: Option<serde_json::Value>,
    pub deleted: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncItem {
    pub kind: String,
    pub item_id: String,
    pub payload: Option<serde_json::Value>,
    pub deleted: bool,
    pub updated_at: i64,
    pub seq: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Accepted {
    pub kind: String,
    pub item_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PushResponse {
    pub accepted: Vec<Accepted>,
    pub rejected: Vec<SyncItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullResponse {
    pub items: Vec<SyncItem>,
    pub cursor: i64,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    access_token: String,
    expires_in: u64,
    refresh_token: String,
}

#[derive(Deserialize)]
struct ErrorBody {
    error: ErrorDetail,
}
#[derive(Deserialize)]
struct ErrorDetail {
    #[serde(default)]
    code: String,
    message: String,
}

/// Thread summary from `/v1/ai/summarize`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub summary: String,
    pub action_items: Vec<String>,
    pub deadline: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Classification {
    pub id: String,
    pub category: String,
    pub priority: u8,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiUsage {
    pub plan: String,
    pub used: u32,
    pub limit: u32,
    pub reset_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Price {
    pub amount: i64,
    pub currency: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Prices {
    pub month: Option<Price>,
    pub year: Option<Price>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlanLimits {
    pub free: u32,
    pub pro: u32,
}

/// The user's Pro subscription as the server knows it (times in epoch ms).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BillingStatus {
    pub available: bool,
    pub plan: String,
    pub status: String,
    pub interval: Option<String>,
    pub current_period_end: Option<i64>,
    pub cancel_at_period_end: bool,
    pub trial_end: Option<i64>,
    pub trial_available: bool,
    pub trial_days: u32,
    pub limits: PlanLimits,
    pub prices: Prices,
}

/// Hosts of the Stripe pages the app may open: Checkout and the Customer Portal.
const STRIPE_HOSTS: [&str; 2] = ["checkout.stripe.com", "billing.stripe.com"];

/// Accepts only https links to Stripe's hosted pages, so the server can't make the app
/// open anything else.
fn stripe_link(url: &str) -> AppResult<String> {
    let parsed = url::Url::parse(url).map_err(|e| AppError::Cloud(e.to_string()))?;
    let ok = parsed.scheme() == "https"
        && parsed.port().is_none()
        && parsed.host_str().is_some_and(|h| STRIPE_HOSTS.contains(&h));
    if !ok {
        return Err(AppError::Cloud("unexpected payment page".into()));
    }
    Ok(url.to_string())
}

pub struct CloudClient {
    http: reqwest::Client,
    base: url::Url,
    secrets: Arc<dyn SecretStore>,
    /// Cached access token; the lock also serializes refreshes.
    access: Mutex<Option<(String, Instant)>>,
}

fn net(e: reqwest::Error) -> AppError {
    AppError::Cloud(format!("could not reach the server: {e}"))
}

impl CloudClient {
    pub fn new(base: &str, secrets: Arc<dyn SecretStore>) -> AppResult<Self> {
        let base = url::Url::parse(base).map_err(|e| AppError::Invalid(e.to_string()))?;
        Ok(Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .map_err(net)?,
            base,
            secrets,
            access: Mutex::new(None),
        })
    }

    pub fn base(&self) -> &url::Url {
        &self.base
    }

    pub fn signed_in(&self) -> AppResult<bool> {
        Ok(self.secrets.get(CLOUD_REFRESH_KEY)?.is_some())
    }

    fn url(&self, path: &str) -> url::Url {
        self.base.join(path).expect("valid path")
    }

    /// Forgets the local session without telling the server.
    pub async fn forget(&self) -> AppResult<()> {
        *self.access.lock().await = None;
        self.secrets.delete(CLOUD_REFRESH_KEY)
    }

    async fn store_tokens(&self, t: Tokens) -> AppResult<String> {
        self.secrets.set(CLOUD_REFRESH_KEY, &t.refresh_token)?;
        let exp = Instant::now() + Duration::from_secs(t.expires_in.saturating_sub(60));
        *self.access.lock().await = Some((t.access_token.clone(), exp));
        Ok(t.access_token)
    }

    /// Interactive sign-in: opens the passkey page in the system browser and
    /// waits for it to redirect back with a one-time code.
    pub async fn sign_in(
        &self,
        device_name: &str,
        open_browser: impl FnOnce(&str) -> AppResult<()>,
    ) -> AppResult<Me> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| AppError::Other(e.to_string()))?;
        let port = listener
            .local_addr()
            .map_err(|e| AppError::Other(e.to_string()))?
            .port();
        let p = pkce();
        let state = random_state();
        let mut url = self.url("/auth/");
        url.query_pairs_mut()
            .append_pair("port", &port.to_string())
            .append_pair("state", &state)
            .append_pair("code_challenge", &p.challenge);
        open_browser(url.as_str())?;

        let code = tokio::time::timeout(Duration::from_secs(300), wait_for_code(listener, &state))
            .await
            .map_err(|_| AppError::Other("timed out waiting for sign-in".into()))??;
        self.exchange(&code, &p.verifier, device_name).await?;
        self.me().await
    }

    /// Trades the one-time code for tokens.
    pub async fn exchange(&self, code: &str, verifier: &str, device_name: &str) -> AppResult<()> {
        let res = self
            .http
            .post(self.url("/v1/auth/token"))
            .json(&serde_json::json!({
                "code": code, "codeVerifier": verifier, "deviceName": device_name
            }))
            .send()
            .await
            .map_err(net)?;
        let tokens: Tokens = Self::parse(res).await?;
        self.store_tokens(tokens).await?;
        Ok(())
    }

    async fn token(&self) -> AppResult<String> {
        let mut access = self.access.lock().await;
        if let Some((t, exp)) = access.as_ref() {
            if Instant::now() < *exp {
                return Ok(t.clone());
            }
        }
        let refresh = self
            .secrets
            .get(CLOUD_REFRESH_KEY)?
            .ok_or(AppError::NotSignedIn)?;
        let res = self
            .http
            .post(self.url("/v1/auth/refresh"))
            .json(&serde_json::json!({ "refreshToken": refresh }))
            .send()
            .await
            .map_err(net)?;
        if res.status() == StatusCode::UNAUTHORIZED {
            // Revoked from another device, or replay detected: signed out.
            *access = None;
            self.secrets.delete(CLOUD_REFRESH_KEY)?;
            return Err(AppError::NotSignedIn);
        }
        let t: Tokens = Self::parse(res).await?;
        self.secrets.set(CLOUD_REFRESH_KEY, &t.refresh_token)?;
        let exp = Instant::now() + Duration::from_secs(t.expires_in.saturating_sub(60));
        *access = Some((t.access_token.clone(), exp));
        Ok(t.access_token)
    }

    async fn parse<T: DeserializeOwned>(res: reqwest::Response) -> AppResult<T> {
        let status = res.status();
        if status.is_success() {
            return res.json().await.map_err(net);
        }
        let (code, message) = res
            .json::<ErrorBody>()
            .await
            .map(|b| (b.error.code, b.error.message))
            .unwrap_or_else(|_| (String::new(), status.to_string()));
        match code.as_str() {
            "quota_exceeded" => return Err(AppError::QuotaExceeded),
            "ai_refused" => return Err(AppError::AiRefused),
            "billing_unavailable" => return Err(AppError::BillingUnavailable),
            _ => {}
        }
        Err(match status {
            StatusCode::UNAUTHORIZED => AppError::NotSignedIn,
            StatusCode::NOT_FOUND => AppError::NotFound(message),
            StatusCode::BAD_REQUEST | StatusCode::CONFLICT | StatusCode::PAYLOAD_TOO_LARGE => {
                AppError::Invalid(message)
            }
            _ => AppError::Cloud(message),
        })
    }

    /// Authenticated request; on 401 refreshes once and retries.
    async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> AppResult<reqwest::Response> {
        for attempt in 0..2 {
            let token = self.token().await?;
            let mut req = self
                .http
                .request(method.clone(), self.url(path))
                .bearer_auth(token);
            if let Some(b) = body {
                req = req.json(b);
            }
            let res = req.send().await.map_err(net)?;
            if res.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                *self.access.lock().await = None;
                continue;
            }
            return Ok(res);
        }
        unreachable!()
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> AppResult<T> {
        Self::parse(self.call(Method::GET, path, None).await?).await
    }

    async fn no_content(
        &self,
        method: Method,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> AppResult<()> {
        let res = self.call(method, path, body).await?;
        if res.status().is_success() {
            Ok(())
        } else {
            Self::parse::<serde_json::Value>(res).await.map(|_| ())
        }
    }

    pub async fn me(&self) -> AppResult<Me> {
        self.get("/v1/me").await
    }

    pub async fn update_me(&self, display_name: &str) -> AppResult<()> {
        let body = serde_json::json!({ "displayName": display_name });
        self.no_content(Method::PATCH, "/v1/me", Some(&body)).await
    }

    pub async fn delete_me(&self) -> AppResult<()> {
        self.no_content(Method::DELETE, "/v1/me", None).await?;
        self.forget().await
    }

    pub async fn devices(&self) -> AppResult<Vec<Device>> {
        #[derive(Deserialize)]
        struct R {
            devices: Vec<Device>,
        }
        Ok(self.get::<R>("/v1/devices").await?.devices)
    }

    pub async fn revoke_device(&self, id: &str) -> AppResult<()> {
        let path = format!("/v1/devices/{}", urlencoding(id));
        self.no_content(Method::DELETE, &path, None).await
    }

    pub async fn passkeys(&self) -> AppResult<Vec<Passkey>> {
        #[derive(Deserialize)]
        struct R {
            passkeys: Vec<Passkey>,
        }
        Ok(self.get::<R>("/v1/passkeys").await?.passkeys)
    }

    pub async fn remove_passkey(&self, id: &str) -> AppResult<()> {
        let path = format!("/v1/passkeys/{}", urlencoding(id));
        self.no_content(Method::DELETE, &path, None).await
    }

    /// URL of the browser page that adds a passkey to this user.
    pub async fn passkey_link(&self) -> AppResult<String> {
        #[derive(Deserialize)]
        struct R {
            url: String,
        }
        let res = self.call(Method::POST, "/v1/passkeys/link", None).await?;
        let url = Self::parse::<R>(res).await?.url;
        // Only ever open pages on our own server.
        let parsed = url::Url::parse(&url).map_err(|e| AppError::Cloud(e.to_string()))?;
        if parsed.origin() != self.base.origin() {
            return Err(AppError::Cloud("unexpected link origin".into()));
        }
        Ok(url)
    }

    pub async fn push(&self, items: &[PushItem]) -> AppResult<PushResponse> {
        let body = serde_json::json!({ "items": items });
        Self::parse(
            self.call(Method::POST, "/v1/sync/push", Some(&body))
                .await?,
        )
        .await
    }

    pub async fn pull(&self, since: i64, limit: u32) -> AppResult<PullResponse> {
        self.get(&format!("/v1/sync/pull?since={since}&limit={limit}"))
            .await
    }

    async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> AppResult<T> {
        Self::parse(self.call(Method::POST, path, Some(body)).await?).await
    }

    pub async fn ai_summarize(&self, req: &serde_json::Value) -> AppResult<Summary> {
        self.post("/v1/ai/summarize", req).await
    }

    pub async fn ai_draft(&self, req: &serde_json::Value) -> AppResult<String> {
        #[derive(Deserialize)]
        struct R {
            body: String,
        }
        Ok(self.post::<R>("/v1/ai/draft", req).await?.body)
    }

    pub async fn ai_classify(&self, req: &serde_json::Value) -> AppResult<Vec<Classification>> {
        #[derive(Deserialize)]
        struct R {
            results: Vec<Classification>,
        }
        Ok(self.post::<R>("/v1/ai/classify", req).await?.results)
    }

    pub async fn ai_usage(&self) -> AppResult<AiUsage> {
        self.get("/v1/ai/usage").await
    }

    pub async fn billing(&self) -> AppResult<BillingStatus> {
        self.get("/v1/billing").await
    }

    /// Stripe Checkout page for Pro, billed every `interval` ("month" or "year").
    pub async fn checkout(&self, interval: &str) -> AppResult<String> {
        #[derive(Deserialize)]
        struct R {
            url: String,
        }
        let body = serde_json::json!({ "interval": interval });
        stripe_link(&self.post::<R>("/v1/billing/checkout", &body).await?.url)
    }

    /// Stripe Customer Portal: card, plan changes, cancellation and receipts.
    pub async fn billing_portal(&self) -> AppResult<String> {
        #[derive(Deserialize)]
        struct R {
            url: String,
        }
        let res = self.call(Method::POST, "/v1/billing/portal", None).await?;
        stripe_link(&Self::parse::<R>(res).await?.url)
    }

    /// Ends this device's session on the server and forgets it locally.
    pub async fn logout(&self) -> AppResult<()> {
        if self.signed_in()? {
            if let Err(e) = self.no_content(Method::POST, "/v1/auth/logout", None).await {
                log::warn!("server logout failed: {e}");
            }
        }
        self.forget().await
    }
}

fn urlencoding(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// A readable name for this install, shown in the device list.
pub fn device_name() -> String {
    let host = gethostname::gethostname().to_string_lossy().into_owned();
    let os = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    };
    if host.is_empty() {
        format!("multimail ({os})")
    } else {
        format!("{host} ({os})")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::MemoryStore;
    use mockito::Matcher;

    fn client(server: &mockito::Server) -> (CloudClient, Arc<MemoryStore>) {
        let secrets = Arc::new(MemoryStore::default());
        (
            CloudClient::new(&server.url(), secrets.clone()).unwrap(),
            secrets,
        )
    }

    fn tokens(at: &str, rt: &str) -> String {
        format!(r#"{{"accessToken":"{at}","expiresIn":900,"refreshToken":"{rt}","deviceId":"d1"}}"#)
    }

    #[tokio::test]
    async fn refreshes_and_stores_the_rotated_token() {
        let mut server = mockito::Server::new_async().await;
        let refresh = server
            .mock("POST", "/v1/auth/refresh")
            .match_body(Matcher::Json(serde_json::json!({ "refreshToken": "rt0" })))
            .with_body(tokens("at1", "rt1"))
            .expect(1)
            .create_async()
            .await;
        let me = server
            .mock("GET", "/v1/me")
            .match_header("authorization", "Bearer at1")
            .with_body(r#"{"id":"u","displayName":"Taro","locale":"ja","createdAt":1}"#)
            .expect(2)
            .create_async()
            .await;
        let (c, secrets) = client(&server);
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        assert_eq!(c.me().await.unwrap().display_name, "Taro");
        c.me().await.unwrap(); // access token cached
        refresh.assert_async().await;
        me.assert_async().await;
        assert_eq!(
            secrets.get(CLOUD_REFRESH_KEY).unwrap().as_deref(),
            Some("rt1")
        );
    }

    #[tokio::test]
    async fn retries_once_after_401_then_signs_out_when_refresh_fails() {
        let mut server = mockito::Server::new_async().await;
        let _r1 = server
            .mock("POST", "/v1/auth/refresh")
            .match_body(Matcher::Json(serde_json::json!({ "refreshToken": "rt0" })))
            .with_body(tokens("stale", "rt1"))
            .create_async()
            .await;
        let _r2 = server
            .mock("POST", "/v1/auth/refresh")
            .match_body(Matcher::Json(serde_json::json!({ "refreshToken": "rt1" })))
            .with_status(401)
            .with_body(r#"{"error":{"code":"unauthorized","message":"revoked"}}"#)
            .create_async()
            .await;
        let _me = server
            .mock("GET", "/v1/me")
            .with_status(401)
            .with_body(r#"{"error":{"code":"unauthorized","message":"Device signed out"}}"#)
            .create_async()
            .await;
        let (c, secrets) = client(&server);
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        assert!(matches!(c.me().await, Err(AppError::NotSignedIn)));
        assert!(!c.signed_in().unwrap());
    }

    #[tokio::test]
    async fn signed_out_without_a_refresh_token() {
        let server = mockito::Server::new_async().await;
        let (c, _) = client(&server);
        assert!(matches!(c.devices().await, Err(AppError::NotSignedIn)));
    }

    #[tokio::test]
    async fn maps_conflicts_and_checks_link_origin() {
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/v1/auth/refresh")
            .with_body(tokens("at", "rt"))
            .create_async()
            .await;
        server
            .mock("DELETE", "/v1/passkeys/k%2B1")
            .with_status(409)
            .with_body(
                r#"{"error":{"code":"conflict","message":"Cannot remove the last passkey"}}"#,
            )
            .create_async()
            .await;
        server
            .mock("POST", "/v1/passkeys/link")
            .with_body(r#"{"url":"https://evil.example/auth/"}"#)
            .create_async()
            .await;
        let (c, secrets) = client(&server);
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        match c.remove_passkey("k+1").await {
            Err(AppError::Invalid(m)) => assert!(m.contains("last passkey")),
            other => panic!("{other:?}"),
        }
        assert!(c.passkey_link().await.is_err());
    }

    #[tokio::test]
    async fn sign_in_runs_the_loopback_flow() {
        let mut server = mockito::Server::new_async().await;
        let token = server
            .mock("POST", "/v1/auth/token")
            .match_body(Matcher::PartialJson(
                serde_json::json!({ "code": "the-code", "deviceName": "test" }),
            ))
            .with_body(tokens("at", "rt"))
            .create_async()
            .await;
        server
            .mock("GET", "/v1/me")
            .match_header("authorization", "Bearer at")
            .with_body(r#"{"id":"u","displayName":"Taro","locale":"ja","createdAt":1}"#)
            .create_async()
            .await;
        let (c, secrets) = client(&server);
        let base = server.url();
        let me = c
            .sign_in("test", move |url| {
                // Play the browser: follow the page's redirect to the loopback.
                let u = url::Url::parse(url).unwrap();
                assert!(url.starts_with(&base));
                let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
                let cb = format!(
                    "http://127.0.0.1:{}/callback?code=the-code&state={}",
                    q["port"], q["state"]
                );
                tokio::spawn(async move { reqwest::get(cb).await.unwrap() });
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(me.display_name, "Taro");
        token.assert_async().await;
        assert_eq!(
            secrets.get(CLOUD_REFRESH_KEY).unwrap().as_deref(),
            Some("rt")
        );
    }

    #[test]
    fn only_opens_stripe_pages() {
        assert!(stripe_link("https://checkout.stripe.com/c/pay/cs_test_1#abc").is_ok());
        assert!(stripe_link("https://billing.stripe.com/p/session/test_1").is_ok());
        for bad in [
            "http://checkout.stripe.com/c/pay/cs_1",
            "https://checkout.stripe.com.evil.example/x",
            "https://evil.example/?checkout.stripe.com",
            "https://checkout.stripe.com:8443/x",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(stripe_link(bad).is_err(), "{bad}");
        }
    }

    async fn signed_in(server: &mockito::Server) -> CloudClient {
        let (c, secrets) = client(server);
        secrets.set(CLOUD_REFRESH_KEY, "rt0").unwrap();
        c
    }

    #[tokio::test]
    async fn billing_calls() {
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/v1/auth/refresh")
            .with_body(tokens("at", "rt1"))
            .create_async()
            .await;
        server
            .mock("GET", "/v1/billing")
            .with_body(
                r#"{"available":true,"plan":"pro","status":"trialing","interval":"month",
                "currentPeriodEnd":1800000000000,"cancelAtPeriodEnd":false,
                "trialEnd":1800000000000,"trialAvailable":false,"trialDays":14,
                "limits":{"free":30,"pro":300},
                "prices":{"month":{"amount":500,"currency":"jpy"},"year":null}}"#,
            )
            .create_async()
            .await;
        let checkout = server
            .mock("POST", "/v1/billing/checkout")
            .match_body(Matcher::Json(serde_json::json!({ "interval": "year" })))
            .with_body(r#"{"url":"https://checkout.stripe.com/c/pay/cs_1"}"#)
            .create_async()
            .await;
        server
            .mock("POST", "/v1/billing/portal")
            .with_body(r#"{"url":"https://evil.example/portal"}"#)
            .create_async()
            .await;
        let c = signed_in(&server).await;
        let b = c.billing().await.unwrap();
        assert_eq!(b.status, "trialing");
        assert_eq!(b.prices.month.unwrap().amount, 500);
        assert!(b.prices.year.is_none());
        assert_eq!(
            c.checkout("year").await.unwrap(),
            "https://checkout.stripe.com/c/pay/cs_1"
        );
        checkout.assert_async().await;
        assert!(matches!(c.billing_portal().await, Err(AppError::Cloud(_))));
    }

    #[tokio::test]
    async fn maps_billing_errors() {
        let mut server = mockito::Server::new_async().await;
        server
            .mock("POST", "/v1/auth/refresh")
            .with_body(tokens("at", "rt1"))
            .create_async()
            .await;
        server
            .mock("POST", "/v1/billing/checkout")
            .with_status(501)
            .with_body(r#"{"error":{"code":"billing_unavailable","message":"no"}}"#)
            .create_async()
            .await;
        server
            .mock("POST", "/v1/billing/portal")
            .with_status(409)
            .with_body(r#"{"error":{"code":"conflict","message":"No subscription"}}"#)
            .create_async()
            .await;
        let c = signed_in(&server).await;
        assert!(matches!(
            c.checkout("month").await,
            Err(AppError::BillingUnavailable)
        ));
        assert!(matches!(
            c.billing_portal().await,
            Err(AppError::Invalid(_))
        ));
    }
}
