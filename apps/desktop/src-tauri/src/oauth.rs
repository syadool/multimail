//! OAuth 2.0 for installed apps: authorization code + PKCE with a loopback
//! redirect (RFC 8252). Used for Gmail and Microsoft Graph.
//!
//! Client ids are compiled in from `MULTIMAIL_GOOGLE_CLIENT_ID`,
//! `MULTIMAIL_GOOGLE_CLIENT_SECRET` (Google issues a non-confidential secret
//! to desktop clients) and `MULTIMAIL_MS_CLIENT_ID`; the same variables are
//! also read at runtime so developers can try it without rebuilding.

use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{distributions::Alphanumeric, Rng};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::error::{AppError, AppResult};
use crate::providers::{ProviderError, ProviderKind};

#[derive(Debug, Clone)]
pub struct OAuthClient {
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub scopes: Vec<&'static str>,
    /// Host used in the redirect URI. Microsoft requires `localhost`,
    /// Google recommends `127.0.0.1`.
    pub redirect_host: &'static str,
    pub extra_auth_params: Vec<(&'static str, &'static str)>,
}

fn setting(compiled: Option<&'static str>, name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .or_else(|| compiled.map(str::to_string))
        .filter(|s| !s.is_empty())
}

impl OAuthClient {
    pub fn for_provider(kind: ProviderKind) -> AppResult<Self> {
        match kind {
            ProviderKind::Gmail => Ok(OAuthClient {
                auth_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
                token_url: "https://oauth2.googleapis.com/token".into(),
                client_id: setting(
                    option_env!("MULTIMAIL_GOOGLE_CLIENT_ID"),
                    "MULTIMAIL_GOOGLE_CLIENT_ID",
                )
                .ok_or(AppError::OAuthNotConfigured("Gmail"))?,
                client_secret: setting(
                    option_env!("MULTIMAIL_GOOGLE_CLIENT_SECRET"),
                    "MULTIMAIL_GOOGLE_CLIENT_SECRET",
                ),
                scopes: vec![
                    "https://www.googleapis.com/auth/gmail.modify",
                    "https://www.googleapis.com/auth/gmail.send",
                ],
                redirect_host: "127.0.0.1",
                // Ask for a refresh token every time so re-adding an account works.
                extra_auth_params: vec![("access_type", "offline"), ("prompt", "consent")],
            }),
            ProviderKind::Outlook => Ok(OAuthClient {
                auth_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize".into(),
                token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token".into(),
                client_id: setting(
                    option_env!("MULTIMAIL_MS_CLIENT_ID"),
                    "MULTIMAIL_MS_CLIENT_ID",
                )
                .ok_or(AppError::OAuthNotConfigured("Outlook"))?,
                client_secret: None,
                scopes: vec!["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send"],
                redirect_host: "localhost",
                extra_auth_params: vec![("prompt", "select_account")],
            }),
            ProviderKind::Imap => Err(AppError::Invalid("IMAP accounts do not use OAuth".into())),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_in: Option<u64>,
}

#[derive(Deserialize)]
struct TokenError {
    error: String,
    #[serde(default)]
    error_description: Option<String>,
}

pub struct Pkce {
    pub verifier: String,
    pub challenge: String,
}

pub fn pkce() -> Pkce {
    let verifier: String = rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(64)
        .map(char::from)
        .collect();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    Pkce {
        verifier,
        challenge,
    }
}

fn random_state() -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect()
}

pub fn authorization_url(
    c: &OAuthClient,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
) -> String {
    let mut u = url::Url::parse(&c.auth_url).expect("valid auth url");
    {
        let mut q = u.query_pairs_mut();
        q.append_pair("client_id", &c.client_id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("scope", &c.scopes.join(" "))
            .append_pair("state", state)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        for (k, v) in &c.extra_auth_params {
            q.append_pair(k, v);
        }
    }
    u.into()
}

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>multimail</title>\
<body style=\"font-family:system-ui;text-align:center;padding-top:20vh\">\
<h1>✓</h1><p>認証が完了しました。アプリに戻ってください。</p>\
<p>Signed in. You can return to multimail.</p></body>";

/// Wait for the browser to hit the loopback redirect and return the `code`.
async fn wait_for_code(listener: TcpListener, expected_state: &str) -> AppResult<String> {
    loop {
        let (mut sock, _) = listener
            .accept()
            .await
            .map_err(|e| AppError::Other(e.to_string()))?;
        let mut buf = vec![0u8; 8192];
        let n = sock.read(&mut buf).await.unwrap_or(0);
        let req = String::from_utf8_lossy(&buf[..n]);
        let Some(target) = req.lines().next().and_then(|l| l.split_whitespace().nth(1)) else {
            continue;
        };
        let Ok(url) = url::Url::parse(&format!("http://localhost{target}")) else {
            continue;
        };
        if url.path() != "/callback" {
            let _ = sock
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                .await;
            continue;
        }
        let param = |k: &str| {
            url.query_pairs()
                .find(|(n, _)| n == k)
                .map(|(_, v)| v.into_owned())
        };
        let body = DONE_PAGE.as_bytes();
        let _ = sock
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .as_bytes(),
            )
            .await;
        let _ = sock.write_all(body).await;

        if param("state").as_deref() != Some(expected_state) {
            return Err(AppError::Invalid("OAuth state mismatch".into()));
        }
        if let Some(err) = param("error") {
            return Err(AppError::Other(format!("authorization denied: {err}")));
        }
        return param("code").ok_or_else(|| AppError::Invalid("missing authorization code".into()));
    }
}

async fn token_request(
    c: &OAuthClient,
    form: &[(&str, &str)],
) -> Result<TokenResponse, ProviderError> {
    let mut form: Vec<(&str, &str)> = form.to_vec();
    form.push(("client_id", &c.client_id));
    if let Some(s) = &c.client_secret {
        form.push(("client_secret", s));
    }
    let res = reqwest::Client::new()
        .post(&c.token_url)
        .form(&form)
        .send()
        .await?;
    if res.status().is_success() {
        return res.json().await.map_err(ProviderError::from);
    }
    let status = res.status();
    let err: Option<TokenError> = res.json().await.ok();
    match err {
        Some(e) if e.error == "invalid_grant" => Err(ProviderError::AuthRequired),
        Some(e) => Err(ProviderError::Protocol(format!(
            "token endpoint: {} {}",
            e.error,
            e.error_description.unwrap_or_default()
        ))),
        None => Err(ProviderError::Network(format!(
            "token endpoint returned {status}"
        ))),
    }
}

/// Run the full interactive flow. `open_browser` opens the system browser.
pub async fn authorize(
    c: &OAuthClient,
    open_browser: impl FnOnce(&str) -> AppResult<()>,
) -> AppResult<TokenResponse> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| AppError::Other(e.to_string()))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::Other(e.to_string()))?
        .port();
    let redirect_uri = format!("http://{}:{port}/callback", c.redirect_host);
    let p = pkce();
    let state = random_state();
    open_browser(&authorization_url(c, &redirect_uri, &state, &p.challenge))?;

    let code = tokio::time::timeout(Duration::from_secs(300), wait_for_code(listener, &state))
        .await
        .map_err(|_| AppError::Other("timed out waiting for sign-in".into()))??;

    let tokens = token_request(
        c,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("redirect_uri", &redirect_uri),
            ("code_verifier", &p.verifier),
        ],
    )
    .await?;
    if tokens.refresh_token.is_none() {
        return Err(AppError::Other(
            "provider did not return a refresh token".into(),
        ));
    }
    Ok(tokens)
}

/// Supplies bearer tokens to the HTTP providers.
#[async_trait]
pub trait AccessToken: Send + Sync {
    async fn get(&self) -> Result<String, ProviderError>;
    /// Forget the cached token after a 401 so the next `get` refreshes.
    async fn invalidate(&self);
}

type RotateHook = Box<dyn Fn(&str) + Send + Sync>;

/// Refresh-token backed source with an in-memory access-token cache.
pub struct RefreshingToken {
    client: OAuthClient,
    refresh_token: tokio::sync::Mutex<String>,
    cached: tokio::sync::Mutex<Option<(String, Instant)>>,
    /// Called when the provider rotates the refresh token (Microsoft does).
    on_rotate: RotateHook,
}

impl RefreshingToken {
    pub fn new(client: OAuthClient, refresh_token: String, on_rotate: RotateHook) -> Arc<Self> {
        Arc::new(Self {
            client,
            refresh_token: tokio::sync::Mutex::new(refresh_token),
            cached: tokio::sync::Mutex::new(None),
            on_rotate,
        })
    }

    pub fn seed(&self, access_token: String, expires_in: Option<u64>) {
        if let Ok(mut c) = self.cached.try_lock() {
            *c = Some((access_token, expiry(expires_in)));
        }
    }
}

fn expiry(expires_in: Option<u64>) -> Instant {
    // Refresh a minute early.
    Instant::now() + Duration::from_secs(expires_in.unwrap_or(3600).saturating_sub(60))
}

#[async_trait]
impl AccessToken for RefreshingToken {
    async fn get(&self) -> Result<String, ProviderError> {
        let mut cached = self.cached.lock().await;
        if let Some((t, exp)) = cached.as_ref() {
            if Instant::now() < *exp {
                return Ok(t.clone());
            }
        }
        let mut rt = self.refresh_token.lock().await;
        let res = token_request(
            &self.client,
            &[
                ("grant_type", "refresh_token"),
                ("refresh_token", rt.as_str()),
            ],
        )
        .await?;
        if let Some(new_rt) = res.refresh_token.filter(|n| n != &*rt) {
            (self.on_rotate)(&new_rt);
            *rt = new_rt;
        }
        *cached = Some((res.access_token.clone(), expiry(res.expires_in)));
        Ok(res.access_token)
    }

    async fn invalidate(&self) {
        *self.cached.lock().await = None;
    }
}

/// Fixed token, for tests.
pub struct StaticToken(pub String);

#[async_trait]
impl AccessToken for StaticToken {
    async fn get(&self) -> Result<String, ProviderError> {
        Ok(self.0.clone())
    }
    async fn invalidate(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_is_s256_of_verifier() {
        let p = pkce();
        assert_eq!(p.verifier.len(), 64);
        assert_eq!(
            p.challenge,
            URL_SAFE_NO_PAD.encode(Sha256::digest(p.verifier.as_bytes()))
        );
    }

    #[tokio::test]
    async fn loopback_flow_extracts_code_and_checks_state() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let waiter = tokio::spawn(async move { wait_for_code(listener, "st").await });
        let body = reqwest::get(format!(
            "http://127.0.0.1:{port}/callback?code=abc&state=st"
        ))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
        assert!(body.contains("認証が完了しました"));
        assert_eq!(waiter.await.unwrap().unwrap(), "abc");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let waiter = tokio::spawn(async move { wait_for_code(listener, "st").await });
        let _ = reqwest::get(format!(
            "http://127.0.0.1:{port}/callback?code=abc&state=evil"
        ))
        .await;
        assert!(waiter.await.unwrap().is_err());
    }

    #[test]
    fn authorization_url_has_pkce_and_scopes() {
        let c = OAuthClient {
            auth_url: "https://auth.example/authorize".into(),
            token_url: "https://auth.example/token".into(),
            client_id: "cid".into(),
            client_secret: None,
            scopes: vec!["a", "b"],
            redirect_host: "localhost",
            extra_auth_params: vec![("prompt", "consent")],
        };
        let u = url::Url::parse(&authorization_url(
            &c,
            "http://localhost:1/callback",
            "s",
            "ch",
        ))
        .unwrap();
        let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["code_challenge"], "ch");
        assert_eq!(q["scope"], "a b");
        assert_eq!(q["prompt"], "consent");
    }

    #[tokio::test]
    async fn refreshing_token_caches_and_rotates() {
        let mut server = mockito::Server::new_async().await;
        let m = server
            .mock("POST", "/token")
            .match_body(mockito::Matcher::UrlEncoded(
                "refresh_token".into(),
                "old".into(),
            ))
            .with_header("content-type", "application/json")
            .with_body(r#"{"access_token":"at1","refresh_token":"new","expires_in":3600}"#)
            .expect(1)
            .create_async()
            .await;
        let rotated = Arc::new(std::sync::Mutex::new(None::<String>));
        let r2 = rotated.clone();
        let client = OAuthClient {
            auth_url: format!("{}/auth", server.url()),
            token_url: format!("{}/token", server.url()),
            client_id: "cid".into(),
            client_secret: None,
            scopes: vec![],
            redirect_host: "localhost",
            extra_auth_params: vec![],
        };
        let t = RefreshingToken::new(
            client,
            "old".into(),
            Box::new(move |n| *r2.lock().unwrap() = Some(n.into())),
        );
        assert_eq!(t.get().await.unwrap(), "at1");
        assert_eq!(t.get().await.unwrap(), "at1"); // cached
        m.assert_async().await;
        assert_eq!(rotated.lock().unwrap().as_deref(), Some("new"));
    }
}
