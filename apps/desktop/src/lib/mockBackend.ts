// In-memory backend used when the UI runs outside Tauri (browser dev server,
// unit tests, screenshots). It implements just enough of the command surface.

import type {
  Account,
  FolderView,
  MessageDetail,
  MessageListItem,
  MessageQuery,
  NewImapAccount,
  OutgoingMessage,
} from "./types";

interface MockMessage extends MessageListItem {
  folder: string;
  text: string;
  html?: string;
  to: string;
}

function initialState() {
  const accounts: Account[] = [
    { id: "work", kind: "gmail", email: "taro@example.com", display_name: "山田 太郎", imap: null },
    { id: "home", kind: "imap", email: "taro@example.jp", display_name: null, imap: null },
  ];
  const folders: Omit<FolderView, "unread" | "total">[] = [
    { account_id: "work", id: "INBOX", name: "INBOX", role: "inbox" },
    { account_id: "work", id: "SENT", name: "SENT", role: "sent" },
    { account_id: "work", id: "TRASH", name: "TRASH", role: "trash" },
    { account_id: "home", id: "INBOX", name: "Inbox", role: "inbox" },
    { account_id: "home", id: "Archive", name: "Archive", role: "archive" },
    { account_id: "home", id: "Trash", name: "Trash", role: "trash" },
  ];
  const messages: MockMessage[] = [
    {
      account_id: "work",
      id: "m1",
      folder: "INBOX",
      thread_id: null,
      from: { name: "佐藤 花子", email: "hanako@client.example" },
      to: "taro@example.com",
      subject: "お見積もりのご依頼",
      snippet:
        "お世話になっております。来週の打ち合わせの前に、お見積もりをいただけますでしょうか。",
      text: "山田様\n\nお世話になっております。\n来週の打ち合わせの前に、お見積もりをいただけますでしょうか。\n\nよろしくお願いいたします。\n佐藤",
      date: "2026-12-12T09:12:00+09:00",
      unread: true,
      flagged: false,
    },
    {
      account_id: "home",
      id: "m2",
      folder: "INBOX",
      thread_id: null,
      from: { name: "Tech Weekly", email: "news@techweekly.example" },
      to: "taro@example.jp",
      subject: "This week in Rust and TypeScript",
      snippet: "Top stories: async traits, Tauri 2 tips, and more.",
      text: "Top stories: async traits, Tauri 2 tips, and more.",
      html: '<h2>Tech Weekly</h2><p>Top stories: <b>async traits</b>, Tauri 2 tips.</p><img src="https://tracker.example/pixel.gif"><script>alert(1)</script>',
      date: "2026-12-11T18:30:00+09:00",
      unread: false,
      flagged: true,
    },
    {
      account_id: "work",
      id: "m3",
      folder: "INBOX",
      thread_id: null,
      from: { name: "鈴木 一郎", email: "ichiro@example.com" },
      to: "taro@example.com",
      subject: "Re: 年末の打ち上げ",
      snippet: "参加します！会場は前回と同じお店でしょうか。",
      text: "参加します！会場は前回と同じお店でしょうか。",
      date: "2026-12-10T12:00:00+09:00",
      unread: false,
      flagged: false,
    },
  ];
  return { accounts, folders, messages };
}

let state = initialState();

/** Reset mock data (tests). */
export function resetMock() {
  state = initialState();
}

const delay = () => new Promise((r) => setTimeout(r, 0));

function folderRole(accountId: string, folderId: string) {
  return state.folders.find((f) => f.account_id === accountId && f.id === folderId)?.role;
}

function list(q: MessageQuery): MessageListItem[] {
  const s = q.search?.toLowerCase().trim();
  return state.messages
    .filter((m) => !q.accountId || m.account_id === q.accountId)
    .filter((m) => !q.folderId || m.folder === q.folderId)
    .filter((m) => !q.role || folderRole(m.account_id, m.folder) === q.role)
    .filter(
      (m) =>
        !s ||
        [m.subject, m.snippet, m.from.name ?? "", m.from.email].some((v) =>
          v.toLowerCase().includes(s),
        ),
    )
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(({ folder: _f, text: _t, html: _h, to: _to, ...rest }) => rest);
}

function find(accountId: unknown, id: unknown) {
  const m = state.messages.find((x) => x.account_id === accountId && x.id === id);
  if (!m) throw { kind: "not_found", message: `message ${String(id)}` };
  return m;
}

function moveToRole(accountId: unknown, id: unknown, role: "archive" | "trash") {
  const m = find(accountId, id);
  const dest = state.folders.find((f) => f.account_id === accountId && f.role === role);
  if (dest) m.folder = dest.id;
  else state.messages = state.messages.filter((x) => x !== m);
}

export async function mockInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  await delay();
  const r = (v: unknown) => v as T;
  switch (cmd) {
    case "list_accounts":
      return r(state.accounts);
    case "list_folders":
      return r(
        state.folders
          .filter((f) => f.account_id === args.accountId)
          .map((f) => {
            const ms = state.messages.filter(
              (m) => m.account_id === f.account_id && m.folder === f.id,
            );
            return { ...f, unread: ms.filter((m) => m.unread).length, total: ms.length };
          }),
      );
    case "list_messages":
      return r(list(args.query as MessageQuery));
    case "get_message": {
      const m = find(args.accountId, args.id);
      const detail: MessageDetail = {
        account_id: m.account_id,
        summary: { ...m },
        parsed: {
          message_id: `${m.id}@mock`,
          in_reply_to: null,
          references: [],
          from: m.from,
          to: [{ name: null, email: m.to }],
          cc: [],
          subject: m.subject,
          date: m.date,
          text: m.text,
          html: m.html ?? null,
          attachments: [],
        },
      };
      return r(detail);
    }
    case "set_flags": {
      const m = find(args.accountId, args.id);
      if (typeof args.unread === "boolean") m.unread = args.unread;
      if (typeof args.flagged === "boolean") m.flagged = args.flagged;
      return r(undefined);
    }
    case "archive_message":
      moveToRole(args.accountId, args.id, "archive");
      return r(undefined);
    case "trash_message":
      moveToRole(args.accountId, args.id, "trash");
      return r(undefined);
    case "send_message": {
      const msg = args.message as OutgoingMessage;
      if (msg.to.length + msg.cc.length + msg.bcc.length === 0) {
        throw { kind: "invalid", message: "no recipients" };
      }
      return r(undefined);
    }
    case "add_imap_account": {
      const input = args.input as NewImapAccount;
      const a: Account = {
        id: `imap-${state.accounts.length}`,
        kind: "imap",
        email: input.email,
        display_name: input.displayName,
        imap: input.settings,
      };
      state.accounts.push(a);
      state.folders.push({ account_id: a.id, id: "INBOX", name: "Inbox", role: "inbox" });
      return r(a);
    }
    case "add_oauth_account":
      throw { kind: "oauth_not_configured", message: "OAuth is only available in the desktop app" };
    case "remove_account":
      state.accounts = state.accounts.filter((a) => a.id !== args.accountId);
      state.messages = state.messages.filter((m) => m.account_id !== args.accountId);
      return r(undefined);
    case "sync_now":
      return r({ accounts: state.accounts.length, new_messages: 0, errors: [] });
    case "app_info":
      return r({ version: "mock", providers: ["gmail", "outlook", "imap"] });
    default:
      throw { kind: "other", message: `mock: unknown command ${cmd}` };
  }
}
