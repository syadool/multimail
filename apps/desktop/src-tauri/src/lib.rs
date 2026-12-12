pub mod accounts;
pub mod commands;
pub mod error;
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = Arc::new(store::Store::open(&dir.join("mail.sqlite3"))?);
            let svc = Arc::new(mail::MailService::new(
                store,
                Arc::new(secrets::KeyringStore),
                mail::default_factory(),
            ));
            app.manage(svc.clone());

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
        ])
        .run(tauri::generate_context!())
        .expect("error while running multimail");
}
