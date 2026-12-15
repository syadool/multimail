//! Authenticated JSON-over-HTTP helper shared by the Gmail and Graph providers.

use std::sync::Arc;

use reqwest::{Method, RequestBuilder, Response, StatusCode};

use super::{ProviderError, Result};
use crate::oauth::AccessToken;

pub struct ApiClient {
    pub http: reqwest::Client,
    pub base: String,
    pub token: Arc<dyn AccessToken>,
}

impl ApiClient {
    pub fn new(base: impl Into<String>, token: Arc<dyn AccessToken>) -> Self {
        Self {
            http: reqwest::Client::builder()
                .user_agent(concat!("multimail/", env!("CARGO_PKG_VERSION")))
                .build()
                .expect("http client"),
            base: base.into(),
            token,
        }
    }

    pub fn url(&self, path: &str) -> String {
        if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else {
            format!("{}{}", self.base, path)
        }
    }

    /// Send a request, refreshing the token and retrying once on 401.
    pub async fn send(
        &self,
        method: Method,
        path: &str,
        build: impl Fn(RequestBuilder) -> RequestBuilder,
    ) -> Result<Response> {
        let url = self.url(path);
        for attempt in 0..2 {
            let token = self.token.get().await?;
            let res = build(self.http.request(method.clone(), &url).bearer_auth(token))
                .send()
                .await?;
            match res.status() {
                StatusCode::UNAUTHORIZED if attempt == 0 => self.token.invalidate().await,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                    return Err(ProviderError::AuthRequired)
                }
                StatusCode::NOT_FOUND => return Err(ProviderError::NotFound),
                s if s.is_success() => return Ok(res),
                s => {
                    let body = res.text().await.unwrap_or_default();
                    return Err(status_error(s, body));
                }
            }
        }
        Err(ProviderError::AuthRequired)
    }

    pub async fn json<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        self.send(Method::GET, path, |r| r)
            .await?
            .json()
            .await
            .map_err(|e| ProviderError::Protocol(e.to_string()))
    }
}

fn status_error(s: StatusCode, body: String) -> ProviderError {
    let snippet: String = body.chars().take(300).collect();
    if s.is_server_error() || s == StatusCode::TOO_MANY_REQUESTS {
        ProviderError::Network(format!("HTTP {s}: {snippet}"))
    } else if s == StatusCode::GONE {
        ProviderError::CursorExpired
    } else {
        ProviderError::Protocol(format!("HTTP {s}: {snippet}"))
    }
}
