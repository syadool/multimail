//! Loopback redirect helpers shared by provider OAuth and the multimail
//! passkey sign-in: PKCE, a random `state`, and a one-shot HTTP listener on
//! 127.0.0.1 that captures `?code=…&state=…` from the browser (RFC 8252).

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{distributions::Alphanumeric, Rng};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::error::{AppError, AppResult};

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

pub fn random_state() -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(32)
        .map(char::from)
        .collect()
}

const DONE_PAGE: &str = "<!doctype html><meta charset=utf-8><title>multimail</title>\
<body style=\"font-family:system-ui;text-align:center;padding-top:20vh\">\
<h1>✓</h1><p>認証が完了しました。アプリに戻ってください。</p>\
<p>Signed in. You can return to multimail.</p></body>";

/// Wait for the browser to hit `/callback` and return the `code`.
pub async fn wait_for_code(listener: TcpListener, expected_state: &str) -> AppResult<String> {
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
}
