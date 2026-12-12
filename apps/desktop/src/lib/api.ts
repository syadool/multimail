import type {
  Account,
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

/** Event the Rust side emits whenever local mail data changes. */
export const CHANGED_EVENT = "mail://changed";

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
};

/** Subscribe to backend change notifications. Returns an unsubscribe function. */
export async function onMailChanged(cb: () => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen(CHANGED_EVENT, cb);
}

export async function openExternal(url: string): Promise<void> {
  if (!inTauri()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}
