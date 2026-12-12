//! Runs the desktop sync engine against a real multimail server
//! (`pnpm --filter @multimail/server dev`). Skipped unless
//! MULTIMAIL_CLOUD_TEST_URL and two refresh tokens for the same user
//! (MULTIMAIL_CLOUD_TEST_RT_A / _B, e.g. from `apps/server/e2e/passkey.cjs`)
//! are set. Refresh tokens rotate, so each pair works for one run.

use std::sync::Arc;

use multimail_lib::accounts::{Account, ImapSettings, Security, ServerSettings};
use multimail_lib::cloud::CloudClient;
use multimail_lib::cloud_sync::{CloudSync, KIND_ACCOUNT};
use multimail_lib::error::AppError;
use multimail_lib::mail::MailService;
use multimail_lib::providers::ProviderKind;
use multimail_lib::secrets::{MemoryStore, SecretStore, CLOUD_REFRESH_KEY};
use multimail_lib::store::{now_ms, Store};
use serde_json::json;

fn env() -> Option<(String, String, String)> {
    Some((
        std::env::var("MULTIMAIL_CLOUD_TEST_URL").ok()?,
        std::env::var("MULTIMAIL_CLOUD_TEST_RT_A").ok()?,
        std::env::var("MULTIMAIL_CLOUD_TEST_RT_B").ok()?,
    ))
}

async fn device(url: &str, rt: &str) -> (CloudSync, Arc<Store>) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let secrets: Arc<dyn SecretStore> = Arc::new(MemoryStore::default());
    secrets.set(CLOUD_REFRESH_KEY, rt).unwrap();
    let mail = Arc::new(MailService::new(
        store.clone(),
        secrets.clone(),
        Box::new(|_, _| Err(AppError::Other("no providers".into()))),
    ));
    let sync = CloudSync::new(
        store.clone(),
        mail,
        Arc::new(CloudClient::new(url, secrets).unwrap()),
    );
    let me = sync.refresh_user().await.unwrap();
    sync.signed_in_as(&me).unwrap();
    (sync, store)
}

#[tokio::test]
async fn two_devices_sync_through_the_real_server() {
    let Some((url, rt_a, rt_b)) = env() else {
        eprintln!("skipped: MULTIMAIL_CLOUD_TEST_URL / _RT_A / _RT_B not set");
        return;
    };
    let (a, store_a) = device(&url, &rt_a).await;
    let (b, store_b) = device(&url, &rt_b).await;

    let srv = ServerSettings {
        host: "imap.example.com".into(),
        port: 993,
        security: Security::Tls,
    };
    let id = format!("acc-{}", uuid::Uuid::new_v4());
    store_a
        .insert_account(&Account {
            id: id.clone(),
            kind: ProviderKind::Imap,
            email: format!("{id}@example.com"),
            display_name: Some("仕事".into()),
            imap: Some(ImapSettings {
                imap: srv.clone(),
                smtp: ServerSettings { port: 465, ..srv },
                username: "me".into(),
            }),
            needs_auth: false,
        })
        .unwrap();
    store_a.enqueue(KIND_ACCOUNT, &id, now_ms()).unwrap();
    a.update_settings(json!({ "locale": "en" })).unwrap();
    a.save_draft("draft-1", json!({ "subject": "件名", "body": "本文" }))
        .unwrap();
    a.run().await.unwrap();

    b.run().await.unwrap();
    let acc = store_b.get_account(&id).unwrap();
    assert!(acc.needs_auth);
    assert_eq!(acc.display_name.as_deref(), Some("仕事"));
    assert_eq!(b.settings().unwrap()["locale"], "en");
    let drafts = b.drafts().unwrap();
    assert_eq!(
        drafts.iter().find(|d| d.id == "draft-1").unwrap().data["subject"],
        "件名"
    );

    // Devices and passkeys list through the same client.
    let devices = a.cloud.devices().await.unwrap();
    assert!(devices.iter().any(|d| d.current));
    assert!(!a.cloud.passkeys().await.unwrap().is_empty());

    // Delete on B, see it gone on A.
    b.delete_draft("draft-1").unwrap();
    b.run().await.unwrap();
    a.run().await.unwrap();
    assert!(a.drafts().unwrap().iter().all(|d| d.id != "draft-1"));

    // Sign B out: its session stops working on the server.
    b.sign_out().await.unwrap();
    assert!(!b.status().unwrap().signed_in);
}
