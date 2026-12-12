//! Tauri command handlers. Each is a thin wrapper over [`MailService`].

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

use crate::accounts::Account;
use crate::error::{AppError, AppResult};
use crate::mail::{MailService, MessageDetail, NewImapAccount, SyncReport};
use crate::providers::{OutgoingMessage, ProviderKind};
use crate::store::{FolderView, MessageListItem, MessageQuery};

pub type Svc<'a> = State<'a, Arc<MailService>>;

/// Event emitted after local data changes (sync, flags, moves).
pub const CHANGED_EVENT: &str = "mail://changed";

fn notify(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

#[derive(Serialize)]
pub struct AppInfo {
    version: &'static str,
    providers: Vec<ProviderKind>,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION"),
        providers: ProviderKind::all().to_vec(),
    }
}

#[tauri::command]
pub fn list_accounts(svc: Svc<'_>) -> AppResult<Vec<Account>> {
    svc.accounts()
}

fn spawn_initial_sync(app: AppHandle, svc: Arc<MailService>, account_id: String) {
    tauri::async_runtime::spawn(async move {
        if let Err(e) = svc.sync_account(&account_id).await {
            log::warn!("initial sync failed: {e}");
        }
        notify(&app);
    });
}

#[tauri::command]
pub async fn add_imap_account(
    app: AppHandle,
    svc: Svc<'_>,
    input: NewImapAccount,
) -> AppResult<Account> {
    let account = svc.add_imap_account(input).await?;
    spawn_initial_sync(app.clone(), svc.inner().clone(), account.id.clone());
    notify(&app);
    Ok(account)
}

#[tauri::command]
pub async fn add_oauth_account(
    app: AppHandle,
    svc: Svc<'_>,
    kind: ProviderKind,
) -> AppResult<Account> {
    let opener = app.clone();
    let account = svc
        .add_oauth_account(kind, move |url| {
            opener
                .opener()
                .open_url(url, None::<&str>)
                .map_err(|e| AppError::Other(e.to_string()))
        })
        .await?;
    spawn_initial_sync(app.clone(), svc.inner().clone(), account.id.clone());
    notify(&app);
    Ok(account)
}

#[tauri::command]
pub async fn remove_account(app: AppHandle, svc: Svc<'_>, account_id: String) -> AppResult<()> {
    svc.remove_account(&account_id).await?;
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn sync_now(app: AppHandle, svc: Svc<'_>) -> AppResult<SyncReport> {
    let report = svc.sync_all().await;
    notify(&app);
    Ok(report)
}

#[tauri::command]
pub fn list_folders(svc: Svc<'_>, account_id: String) -> AppResult<Vec<FolderView>> {
    svc.folders(&account_id)
}

#[tauri::command]
pub fn list_messages(svc: Svc<'_>, query: MessageQuery) -> AppResult<Vec<MessageListItem>> {
    svc.messages(&query)
}

#[tauri::command]
pub async fn get_message(svc: Svc<'_>, account_id: String, id: String) -> AppResult<MessageDetail> {
    svc.message(&account_id, &id).await
}

#[tauri::command]
pub async fn set_flags(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    id: String,
    unread: Option<bool>,
    flagged: Option<bool>,
) -> AppResult<()> {
    svc.set_flags(&account_id, &id, unread, flagged).await?;
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn move_message(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    id: String,
    from_folder: Option<String>,
    to_folder: String,
) -> AppResult<()> {
    svc.move_message(&account_id, &id, from_folder.as_deref(), &to_folder)
        .await?;
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn archive_message(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    id: String,
    from_folder: Option<String>,
) -> AppResult<()> {
    svc.archive(&account_id, &id, from_folder.as_deref())
        .await?;
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn trash_message(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    id: String,
    from_folder: Option<String>,
) -> AppResult<()> {
    svc.trash(&account_id, &id, from_folder.as_deref()).await?;
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn send_message(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    message: OutgoingMessage,
) -> AppResult<()> {
    svc.send(&account_id, &message).await?;
    // Pick up the copy in Sent.
    spawn_initial_sync(app, svc.inner().clone(), account_id);
    Ok(())
}
