pub mod accounts;
pub mod ai;
pub mod cloud;
pub mod cloud_sync;
pub mod commands;
pub mod error;
pub mod loopback;
pub mod mail;
pub mod mime;
pub mod oauth;
pub mod providers;
pub mod secrets;
pub mod store;

use std::sync::Arc;
use std::time::Duration;

use tauri::{Emitter, Manager};

/// Background sync interval.
const SYNC_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// Delay between a local change and the cloud push.
const CLOUD_DEBOUNCE: Duration = Duration::from_secs(2);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = Arc::new(store::Store::open(&dir.join("mail.sqlite3"))?);
            let secrets: Arc<dyn secrets::SecretStore> = Arc::new(secrets::KeyringStore);
            let svc = Arc::new(mail::MailService::new(
                store.clone(),
                secrets.clone(),
                mail::default_factory(),
            ));
            app.manage(svc.clone());
            let cloud = Arc::new(cloud_sync::CloudSync::new(
                store.clone(),
                svc.clone(),
                Arc::new(cloud::CloudClient::new(&cloud::server_url(), secrets)?),
            ));
            app.manage(cloud.clone());
            let ai = Arc::new(ai::AiService::new(
                store.clone(),
                svc.clone(),
                cloud.clone(),
            ));
            app.manage(ai.clone());

            // Cloud sync: at startup, every interval, and shortly after local changes.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match cloud.run().await {
                        Ok(true) => {
                            let _ = handle.emit(commands::CHANGED_EVENT, ());
                        }
                        Ok(false) => {}
                        Err(e) => log::warn!("cloud sync failed: {e}"),
                    }
                    commands::notify_cloud(&handle);
                    tokio::select! {
                        _ = cloud.poked() => {
                            // Coalesce bursts of edits (e.g. draft autosave).
                            tokio::time::sleep(CLOUD_DEBOUNCE).await;
                        }
                        _ = tokio::time::sleep(SYNC_INTERVAL) => {}
                    }
                }
            });

            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut tick = tokio::time::interval(SYNC_INTERVAL);
                loop {
                    tick.tick().await;
                    let report = svc.sync_all().await;
                    for (account, err) in &report.errors {
                        log::warn!("sync failed for {account}: {err}");
                    }
                    let _ = handle.emit(commands::CHANGED_EVENT, ());
                    // Opt-in: does nothing unless auto-classify is on in settings.
                    commands::spawn_auto_classify(handle.clone(), ai.clone());
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::list_accounts,
            commands::add_imap_account,
            commands::add_oauth_account,
            commands::remove_account,
            commands::sync_now,
            commands::list_folders,
            commands::list_messages,
            commands::get_message,
            commands::set_flags,
            commands::move_message,
            commands::archive_message,
            commands::trash_message,
            commands::send_message,
            commands::reauth_account,
            commands::cloud_status,
            commands::cloud_sign_in,
            commands::cloud_sign_out,
            commands::cloud_sync_now,
            commands::cloud_update_profile,
            commands::cloud_delete_account,
            commands::list_devices,
            commands::revoke_device,
            commands::list_passkeys,
            commands::remove_passkey,
            commands::add_passkey,
            commands::get_settings,
            commands::update_settings,
            commands::list_drafts,
            commands::save_draft,
            commands::delete_draft,
            commands::ai_usage,
            commands::billing_status,
            commands::billing_checkout,
            commands::billing_portal,
            commands::ai_cached_summary,
            commands::ai_summarize,
            commands::ai_draft,
            commands::ai_classify,
        ])
        .run(tauri::generate_context!())
        .expect("error while running multimail");
}
