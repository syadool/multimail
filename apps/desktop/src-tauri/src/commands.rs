//! Tauri command handlers. Each is a thin wrapper over [`MailService`].

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;

use crate::accounts::Account;
use crate::ai::{AiService, DraftOptions};
use crate::cloud::{self, AiUsage, BillingStatus, Device, Me, Passkey, Summary};
use crate::cloud_sync::{CloudStatus, CloudSync};
use crate::error::{AppError, AppResult};
use crate::mail::{MailService, MessageDetail, NewImapAccount, SyncReport};
use crate::providers::{OutgoingMessage, ProviderKind};
use crate::store::DraftRecord;
use crate::store::{FolderView, MessageListItem, MessageQuery};

pub type Svc<'a> = State<'a, Arc<MailService>>;
pub type Cloud<'a> = State<'a, Arc<CloudSync>>;
pub type Ai<'a> = State<'a, Arc<AiService>>;

/// Event emitted after local data changes (sync, flags, moves).
pub const CHANGED_EVENT: &str = "mail://changed";
/// Event emitted when sign-in state, settings or drafts change.
pub const CLOUD_EVENT: &str = "cloud://changed";

pub fn notify_cloud(app: &AppHandle) {
    let _ = app.emit(CLOUD_EVENT, ());
}

fn browser(app: &AppHandle) -> impl FnOnce(&str) -> AppResult<()> {
    let app = app.clone();
    move |url| {
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|e| AppError::Other(e.to_string()))
    }
}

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
    cloud: Cloud<'_>,
    input: NewImapAccount,
) -> AppResult<Account> {
    let account = svc.add_imap_account(input).await?;
    spawn_initial_sync(app.clone(), svc.inner().clone(), account.id.clone());
    cloud.poke();
    notify(&app);
    Ok(account)
}

#[tauri::command]
pub async fn add_oauth_account(
    app: AppHandle,
    svc: Svc<'_>,
    cloud: Cloud<'_>,
    kind: ProviderKind,
) -> AppResult<Account> {
    let account = svc.add_oauth_account(kind, browser(&app)).await?;
    spawn_initial_sync(app.clone(), svc.inner().clone(), account.id.clone());
    cloud.poke();
    notify(&app);
    Ok(account)
}

#[tauri::command]
pub async fn remove_account(
    app: AppHandle,
    svc: Svc<'_>,
    cloud: Cloud<'_>,
    account_id: String,
) -> AppResult<()> {
    svc.remove_account(&account_id).await?;
    cloud.poke();
    notify(&app);
    Ok(())
}

#[tauri::command]
pub async fn sync_now(app: AppHandle, svc: Svc<'_>, ai: Ai<'_>) -> AppResult<SyncReport> {
    let report = svc.sync_all().await;
    notify(&app);
    spawn_auto_classify(app, ai.inner().clone());
    Ok(report)
}

/// Runs auto-classify in the background (a no-op unless it is turned on).
pub fn spawn_auto_classify(app: AppHandle, ai: Arc<AiService>) {
    tauri::async_runtime::spawn(async move {
        match ai.auto_classify().await {
            Ok(0) => {}
            Ok(_) => notify(&app),
            Err(e) => log::warn!("auto-classify failed: {e}"),
        }
    });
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

#[tauri::command]
pub async fn reauth_account(
    app: AppHandle,
    svc: Svc<'_>,
    account_id: String,
    password: Option<String>,
) -> AppResult<Account> {
    let account = svc
        .reauth_account(&account_id, password, browser(&app))
        .await?;
    spawn_initial_sync(app.clone(), svc.inner().clone(), account.id.clone());
    notify(&app);
    Ok(account)
}

// ---- multimail account and sync -------------------------------------------

/// Runs one cloud sync in the background and tells the UI what changed.
pub fn spawn_cloud_sync(app: AppHandle, cloud: Arc<CloudSync>) {
    tauri::async_runtime::spawn(async move {
        match cloud.run().await {
            Ok(true) => notify(&app),
            Ok(false) => {}
            Err(e) => log::warn!("cloud sync failed: {e}"),
        }
        notify_cloud(&app);
    });
}

#[tauri::command]
pub fn cloud_status(cloud: Cloud<'_>) -> AppResult<CloudStatus> {
    cloud.status()
}

#[tauri::command]
pub async fn cloud_sign_in(app: AppHandle, cloud: Cloud<'_>) -> AppResult<Me> {
    let me = cloud.sign_in(&cloud::device_name(), browser(&app)).await?;
    spawn_cloud_sync(app.clone(), cloud.inner().clone());
    notify_cloud(&app);
    Ok(me)
}

#[tauri::command]
pub async fn cloud_sign_out(app: AppHandle, cloud: Cloud<'_>) -> AppResult<()> {
    cloud.sign_out().await?;
    notify_cloud(&app);
    Ok(())
}

#[tauri::command]
pub async fn cloud_sync_now(app: AppHandle, cloud: Cloud<'_>) -> AppResult<CloudStatus> {
    let changed = cloud.run().await;
    if let Ok(true) = changed {
        notify(&app);
    }
    notify_cloud(&app);
    changed?;
    cloud.status()
}

#[tauri::command]
pub async fn cloud_update_profile(
    app: AppHandle,
    cloud: Cloud<'_>,
    display_name: String,
) -> AppResult<Me> {
    let name = display_name.trim();
    if name.is_empty() || name.chars().count() > 100 {
        return Err(AppError::Invalid(
            "display name must be 1-100 characters".into(),
        ));
    }
    cloud.cloud.update_me(name).await?;
    let me = cloud.refresh_user().await?;
    notify_cloud(&app);
    Ok(me)
}

#[tauri::command]
pub async fn cloud_delete_account(app: AppHandle, cloud: Cloud<'_>) -> AppResult<()> {
    cloud.cloud.delete_me().await?;
    cloud.sign_out().await?;
    notify_cloud(&app);
    Ok(())
}

#[tauri::command]
pub async fn list_devices(cloud: Cloud<'_>) -> AppResult<Vec<Device>> {
    cloud.cloud.devices().await
}

#[tauri::command]
pub async fn revoke_device(cloud: Cloud<'_>, device_id: String) -> AppResult<()> {
    cloud.cloud.revoke_device(&device_id).await
}

#[tauri::command]
pub async fn list_passkeys(cloud: Cloud<'_>) -> AppResult<Vec<Passkey>> {
    cloud.cloud.passkeys().await
}

#[tauri::command]
pub async fn remove_passkey(cloud: Cloud<'_>, passkey_id: String) -> AppResult<()> {
    cloud.cloud.remove_passkey(&passkey_id).await
}

/// Opens the browser page that adds a passkey to the signed-in user.
#[tauri::command]
pub async fn add_passkey(app: AppHandle, cloud: Cloud<'_>) -> AppResult<()> {
    let url = cloud.cloud.passkey_link().await?;
    browser(&app)(&url)
}

#[tauri::command]
pub fn get_settings(cloud: Cloud<'_>) -> AppResult<serde_json::Value> {
    cloud.settings()
}

#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    cloud: Cloud<'_>,
    ai: Ai<'_>,
    patch: serde_json::Value,
) -> AppResult<serde_json::Value> {
    let turned_on =
        patch.get(crate::ai::SETTING_AUTO_CLASSIFY) == Some(&serde_json::Value::Bool(true));
    let v = cloud.update_settings(patch)?;
    notify_cloud(&app);
    if turned_on {
        spawn_auto_classify(app, ai.inner().clone());
    }
    Ok(v)
}

#[tauri::command]
pub fn list_drafts(cloud: Cloud<'_>) -> AppResult<Vec<DraftRecord>> {
    cloud.drafts()
}

#[tauri::command]
pub fn save_draft(
    app: AppHandle,
    cloud: Cloud<'_>,
    id: String,
    data: serde_json::Value,
) -> AppResult<DraftRecord> {
    let d = cloud.save_draft(&id, data)?;
    notify_cloud(&app);
    Ok(d)
}

#[tauri::command]
pub fn delete_draft(app: AppHandle, cloud: Cloud<'_>, id: String) -> AppResult<()> {
    cloud.delete_draft(&id)?;
    notify_cloud(&app);
    Ok(())
}

// ---- Billing -------------------------------------------------------------

#[tauri::command]
pub async fn billing_status(cloud: Cloud<'_>) -> AppResult<BillingStatus> {
    cloud.cloud.billing().await
}

/// Opens Stripe Checkout for Pro in the browser. `interval` is "month" or "year".
#[tauri::command]
pub async fn billing_checkout(app: AppHandle, cloud: Cloud<'_>, interval: String) -> AppResult<()> {
    if interval != "month" && interval != "year" {
        return Err(AppError::Invalid(format!(
            "unknown billing interval: {interval}"
        )));
    }
    let url = cloud.cloud.checkout(&interval).await?;
    browser(&app)(&url)
}

/// Opens the Stripe Customer Portal in the browser.
#[tauri::command]
pub async fn billing_portal(app: AppHandle, cloud: Cloud<'_>) -> AppResult<()> {
    let url = cloud.cloud.billing_portal().await?;
    browser(&app)(&url)
}

// ---- AI ------------------------------------------------------------------

#[tauri::command]
pub async fn ai_usage(ai: Ai<'_>) -> AppResult<AiUsage> {
    ai.usage().await
}

/// A summary made earlier on this device, without calling the server.
#[tauri::command]
pub fn ai_cached_summary(
    ai: Ai<'_>,
    account_id: String,
    id: String,
    locale: String,
) -> AppResult<Option<Summary>> {
    ai.cached_summary(&account_id, &id, &locale)
}

#[tauri::command]
pub async fn ai_summarize(
    ai: Ai<'_>,
    account_id: String,
    id: String,
    locale: String,
    refresh: Option<bool>,
) -> AppResult<Summary> {
    ai.summarize(&account_id, &id, &locale, refresh.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn ai_draft(
    ai: Ai<'_>,
    account_id: String,
    id: String,
    locale: String,
    options: DraftOptions,
) -> AppResult<String> {
    ai.draft(&account_id, &id, &locale, &options).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRef {
    account_id: String,
    id: String,
}

#[tauri::command]
pub async fn ai_classify(
    app: AppHandle,
    ai: Ai<'_>,
    messages: Vec<MessageRef>,
    locale: String,
) -> AppResult<usize> {
    let ids: Vec<(String, String)> = messages.into_iter().map(|m| (m.account_id, m.id)).collect();
    let n = ai.classify(&ids, &locale).await?;
    notify(&app);
    Ok(n)
}
