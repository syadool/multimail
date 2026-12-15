import type {
  Account,
  AiUsage,
  BillingInterval,
  BillingStatus,
  DraftOptions,
  Summary,
  CloudStatus,
  Device,
  DraftRecord,
  Me,
  Passkey,
  Settings,
  FolderView,
  MessageDetail,
  MessageListItem,
  MessageQuery,
  NewImapAccount,
  OutgoingMessage,
  ProviderKind,
  SyncReport,
} from "./types";
import { mockInvoke } from "./mockBackend";

import type { Draft } from "./compose";

/** Event the Rust side emits whenever local mail data changes. */
export const CHANGED_EVENT = "mail://changed";
/** Emitted when sign-in state, settings or drafts change (including via sync). */
export const CLOUD_EVENT = "cloud://changed";

export const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri()) return mockInvoke<T>(cmd, args);
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export const api = {
  listAccounts: () => call<Account[]>("list_accounts"),
  addImapAccount: (input: NewImapAccount) => call<Account>("add_imap_account", { input }),
  addOAuthAccount: (kind: Exclude<ProviderKind, "imap">) =>
    call<Account>("add_oauth_account", { kind }),
  removeAccount: (accountId: string) => call<void>("remove_account", { accountId }),
  syncNow: () => call<SyncReport>("sync_now"),
  listFolders: (accountId: string) => call<FolderView[]>("list_folders", { accountId }),
  listMessages: (query: MessageQuery) => call<MessageListItem[]>("list_messages", { query }),
  getMessage: (accountId: string, id: string) =>
    call<MessageDetail>("get_message", { accountId, id }),
  setFlags: (accountId: string, id: string, flags: { unread?: boolean; flagged?: boolean }) =>
    call<void>("set_flags", { accountId, id, unread: flags.unread, flagged: flags.flagged }),
  archive: (accountId: string, id: string, fromFolder?: string) =>
    call<void>("archive_message", { accountId, id, fromFolder }),
  trash: (accountId: string, id: string, fromFolder?: string) =>
    call<void>("trash_message", { accountId, id, fromFolder }),
  send: (accountId: string, message: OutgoingMessage) =>
    call<void>("send_message", { accountId, message }),
  reauthAccount: (accountId: string, password?: string) =>
    call<Account>("reauth_account", { accountId, password: password ?? null }),

  cloudStatus: () => call<CloudStatus>("cloud_status"),
  cloudSignIn: () => call<Me>("cloud_sign_in"),
  cloudSignOut: () => call<void>("cloud_sign_out"),
  cloudSyncNow: () => call<CloudStatus>("cloud_sync_now"),
  cloudUpdateProfile: (displayName: string) => call<Me>("cloud_update_profile", { displayName }),
  cloudDeleteAccount: () => call<void>("cloud_delete_account"),
  listDevices: () => call<Device[]>("list_devices"),
  revokeDevice: (deviceId: string) => call<void>("revoke_device", { deviceId }),
  listPasskeys: () => call<Passkey[]>("list_passkeys"),
  removePasskey: (passkeyId: string) => call<void>("remove_passkey", { passkeyId }),
  addPasskey: () => call<void>("add_passkey"),

  getSettings: () => call<Settings>("get_settings"),
  updateSettings: (patch: Partial<Record<keyof Settings, unknown>>) =>
    call<Settings>("update_settings", { patch }),

  listDrafts: () => call<DraftRecord<Draft>[]>("list_drafts"),
  saveDraft: (draft: Draft) =>
    call<DraftRecord<Draft>>("save_draft", { id: draft.id, data: draft }),
  deleteDraft: (id: string) => call<void>("delete_draft", { id }),

  billingStatus: () => call<BillingStatus>("billing_status"),
  /** Opens Stripe Checkout in the browser. */
  billingCheckout: (interval: BillingInterval) => call<void>("billing_checkout", { interval }),
  /** Opens the Stripe Customer Portal in the browser. */
  billingPortal: () => call<void>("billing_portal"),

  aiUsage: () => call<AiUsage>("ai_usage"),
  aiCachedSummary: (accountId: string, id: string, locale: string) =>
    call<Summary | null>("ai_cached_summary", { accountId, id, locale }),
  aiSummarize: (accountId: string, id: string, locale: string, refresh = false) =>
    call<Summary>("ai_summarize", { accountId, id, locale, refresh }),
  aiDraft: (accountId: string, id: string, locale: string, options: DraftOptions) =>
    call<string>("ai_draft", { accountId, id, locale, options }),
  aiClassify: (messages: { accountId: string; id: string }[], locale: string) =>
    call<number>("ai_classify", { messages, locale }),
};

/** Subscribe to backend change notifications. Returns an unsubscribe function. */
export async function onMailChanged(cb: () => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen(CHANGED_EVENT, cb);
}

/** Subscribe to sign-in / settings / draft changes. */
export async function onCloudChanged(cb: () => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen(CLOUD_EVENT, cb);
}

export async function openExternal(url: string): Promise<void> {
  if (!inTauri()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}
