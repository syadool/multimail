//! End-to-end IMAP/SMTP test against a GreenMail server.
//! Run with `MULTIMAIL_GREENMAIL=1 cargo test --test imap_greenmail` after starting:
//!   java -Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap \
//!        -Dgreenmail.users=test:pw@localhost -jar greenmail-standalone.jar
//! (SMTP on 3025, IMAP on 3143.) CI starts it automatically.

use multimail_lib::accounts::{ImapSettings, Security, ServerSettings};
use multimail_lib::providers::imap::ImapProvider;
use multimail_lib::providers::{Address, FolderRole, MailProvider, OutgoingMessage, SyncCursor};

fn enabled() -> bool {
    std::env::var("MULTIMAIL_GREENMAIL").is_ok_and(|v| v == "1")
}

fn provider(password: &str) -> ImapProvider {
    let server = |port| ServerSettings {
        host: "127.0.0.1".into(),
        port,
        security: Security::None,
    };
    ImapProvider::new(
        ImapSettings {
            imap: server(3143),
            smtp: server(3025),
            username: "test".into(),
        },
        password.into(),
    )
}

fn me() -> Address {
    Address {
        name: Some("テスト".into()),
        email: "test@localhost".into(),
    }
}

fn message(subject: &str) -> OutgoingMessage {
    OutgoingMessage {
        to: vec![me()],
        subject: subject.into(),
        body_text: "本文です".into(),
        ..Default::default()
    }
}

#[tokio::test]
async fn send_sync_fetch_and_flag() {
    if !enabled() {
        eprintln!("skipped: set MULTIMAIL_GREENMAIL=1");
        return;
    }
    let p = provider("pw");
    // Unique subjects so the test also passes against a server reused across runs.
    let run = uuid::Uuid::new_v4().simple().to_string();
    let first_subject = format!("最初のメール {run}");
    let second_subject = format!("二通目 {run}");

    let folders = p.list_folders().await.unwrap();
    let inbox = folders
        .iter()
        .find(|f| f.role == FolderRole::Inbox)
        .expect("inbox")
        .clone();

    p.send(&me(), &message(&first_subject)).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    // Initial sync.
    let b1 = p.sync(&inbox, &SyncCursor::default()).await.unwrap();
    let first = b1
        .upserted
        .iter()
        .find(|m| m.subject == first_subject)
        .expect("synced")
        .clone();
    assert!(first.unread);
    assert_eq!(first.from.email, "test@localhost");
    assert_eq!(first.from.name.as_deref(), Some("テスト"));

    // Full body.
    let raw = p.fetch_raw(&first.id).await.unwrap();
    let parsed = multimail_lib::mime::parse(&raw).unwrap();
    assert_eq!(parsed.text.unwrap().trim(), "本文です");

    // Flags + incremental sync picks up both the flag change and a new message.
    p.set_flags(&first.id, Some(false), Some(true))
        .await
        .unwrap();
    p.send(&me(), &message(&second_subject)).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    let b2 = p.sync(&inbox, &b1.next).await.unwrap();
    assert_eq!(b2.upserted.len(), 1, "only the new message is downloaded");
    assert_eq!(b2.upserted[0].subject, second_subject);
    let (_, f) = b2
        .flag_updates
        .iter()
        .find(|(id, _)| *id == first.id)
        .expect("flag update");
    assert!(!f.unread && f.flagged);
    let present = b2.present.unwrap();
    assert!(present.contains(&first.id) && present.contains(&b2.upserted[0].id));
}

#[tokio::test]
async fn wrong_password_is_auth_required() {
    if !enabled() {
        return;
    }
    let err = provider("wrong").list_folders().await.unwrap_err();
    assert!(
        matches!(err, multimail_lib::providers::ProviderError::AuthRequired),
        "{err:?}"
    );
}
