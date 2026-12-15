// In-memory backend used when the UI runs outside Tauri (browser dev server,
// unit tests, screenshots). It implements just enough of the command surface.

import type { Draft } from "./compose";
import type {
  Account,
  AiLabel,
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
} from "./types";

interface MockMessage extends Omit<MessageListItem, "ai"> {
  folder: string;
  text: string;
  html?: string;
  to: string;
}

function initialState() {
  const accounts: Account[] = [
    {
      id: "work",
      kind: "gmail",
      email: "taro@example.com",
      display_name: "山田 太郎",
      imap: null,
      needs_auth: false,
    },
    {
      id: "home",
      kind: "imap",
      email: "taro@example.jp",
      display_name: null,
      imap: null,
      needs_auth: false,
    },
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
  const cloud = {
    user: null as Me | null,
    lastSyncAt: null as number | null,
    devices: [] as Device[],
    passkeys: [] as Passkey[],
  };
  const settings: Settings = {};
  const drafts: DraftRecord<Draft>[] = [];
  const ai = {
    labels: new Map<string, AiLabel>(),
    summaries: new Map<string, Summary>(),
    used: 0,
  };
  const billing = {
    available: true,
    status: "none" as BillingStatus["status"],
    interval: null as BillingInterval | null,
    currentPeriodEnd: null as number | null,
    cancelAtPeriodEnd: false,
    trialEnd: null as number | null,
    trialUsed: false,
  };
  return { accounts, folders, messages, cloud, settings, drafts, ai, billing };
}

let state = initialState();

/** Reset mock data (tests). */
export function resetMock() {
  state = initialState();
}

/** Mark an account as needing credentials, as if synced from another device (tests, demos). */
export function mockNeedsAuth(accountId: string) {
  const a = state.accounts.find((x) => x.id === accountId);
  if (a) a.needs_auth = true;
}

/** Set today's AI call count (tests, demos). */
export function mockAiUsed(used: number) {
  state.ai.used = used;
}

/** Change the mock subscription (tests, demos). */
export function mockBilling(patch: Partial<typeof state.billing>) {
  Object.assign(state.billing, patch);
}

const LIMITS = { free: 30, pro: 300 };
const DAY_MS = 86400e3;
const PRO_STATUSES = ["trialing", "active", "past_due"];
const planOf = () => (PRO_STATUSES.includes(state.billing.status) ? "pro" : "free");

function billingStatus(): BillingStatus {
  const b = state.billing;
  return {
    available: b.available,
    plan: planOf(),
    status: b.status,
    interval: b.interval,
    currentPeriodEnd: b.currentPeriodEnd,
    cancelAtPeriodEnd: b.cancelAtPeriodEnd,
    trialEnd: b.status === "trialing" ? b.trialEnd : null,
    trialAvailable: !b.trialUsed,
    trialDays: 14,
    limits: LIMITS,
    prices: {
      month: { amount: 500, currency: "jpy" },
      year: { amount: 5000, currency: "jpy" },
    },
  };
}

const msgKey = (accountId: unknown, id: unknown) => `${String(accountId)}/${String(id)}`;

/** One AI call against the daily quota. */
function spendAi() {
  requireUser();
  if (state.ai.used >= LIMITS[planOf()]) {
    throw { kind: "quota_exceeded", message: "daily AI limit reached" };
  }
  state.ai.used += 1;
}

function mockLabel(m: MockMessage): AiLabel {
  if (/news|weekly/i.test(m.from.email + m.subject))
    return { category: "newsletter", priority: 1, reason: "定期配信のニュースレター" };
  if (/ください|でしょうか|\?|？/.test(m.text))
    return { category: "action", priority: 4, reason: "返事や対応を求めています" };
  return { category: "important", priority: 3, reason: "知り合いからの個人的なメール" };
}

function mockSummary(m: MockMessage, locale: string): Summary {
  const name = m.from.name ?? m.from.email;
  return locale === "ja"
    ? {
        summary: `${name}さんから「${m.subject}」についての連絡です。${m.snippet}`,
        actionItems: /ください|でしょうか/.test(m.text) ? [`${name}さんに返信する`] : [],
        deadline: null,
      }
    : {
        summary: `${name} wrote about “${m.subject}”. ${m.snippet}`,
        actionItems: [],
        deadline: null,
      };
}

function mockDraft(m: MockMessage, o: DraftOptions): string {
  const name = m.from.name ?? m.from.email;
  const lines: Record<DraftOptions["intent"], string> = {
    accept: "ご依頼の件、承知いたしました。",
    decline: "せっかくのお申し出ですが、今回は見送らせてください。",
    schedule: "打ち合わせの日程ですが、[日時] はいかがでしょうか。",
    thank: "ご連絡ありがとうございます。",
    ask: "いくつか確認させてください。[質問]",
    custom: o.instructions ?? "",
  };
  return `${name}様\n\nお世話になっております。\n${lines[o.intent]}\n\nよろしくお願いいたします。`;
}

function cloudStatus(): CloudStatus {
  return {
    signedIn: state.cloud.user !== null,
    user: state.cloud.user,
    lastSyncAt: state.cloud.lastSyncAt,
    lastError: null,
    serverUrl: "http://localhost:8787/",
  };
}

function requireUser(): Me {
  if (!state.cloud.user) throw { kind: "not_signed_in", message: "not signed in" };
  return state.cloud.user;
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
    .map((m) => ({ m, ai: state.ai.labels.get(msgKey(m.account_id, m.id)) ?? null }))
    .filter(({ ai }) => !q.category || ai?.category === q.category)
    .filter(({ ai }) => !q.minPriority || (ai?.priority ?? 0) >= q.minPriority)
    .map(({ m, ai }) => ({ ...m, ai }))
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
        needs_auth: false,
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
    case "reauth_account": {
      const a = state.accounts.find((x) => x.id === args.accountId);
      if (!a) throw { kind: "not_found", message: "account" };
      if (a.kind === "imap" && !args.password)
        throw { kind: "invalid", message: "password is required" };
      if (a.kind !== "imap")
        throw {
          kind: "oauth_not_configured",
          message: "OAuth is only available in the desktop app",
        };
      a.needs_auth = false;
      return r(a);
    }
    case "cloud_status":
      return r(cloudStatus());
    case "cloud_sign_in": {
      const now = Date.now();
      state.cloud.user = { id: "u1", displayName: "山田 太郎", locale: "ja", createdAt: now };
      state.cloud.lastSyncAt = now;
      state.cloud.devices = [
        { id: "d1", name: "taro-mac (macOS)", createdAt: now, lastSeenAt: now, current: true },
        {
          id: "d2",
          name: "office-pc (Windows)",
          createdAt: now - 86400e3 * 30,
          lastSeenAt: now - 86400e3 * 2,
          current: false,
        },
      ];
      state.cloud.passkeys = [
        { id: "k1", name: "Mac", createdAt: now - 86400e3 * 30, lastUsedAt: now },
      ];
      return r(state.cloud.user);
    }
    case "cloud_sign_out":
      state.cloud.user = null;
      return r(undefined);
    case "cloud_sync_now":
      requireUser();
      state.cloud.lastSyncAt = Date.now();
      return r(cloudStatus());
    case "cloud_update_profile":
      requireUser();
      state.cloud.user = { ...state.cloud.user!, displayName: String(args.displayName) };
      return r(state.cloud.user);
    case "cloud_delete_account":
      requireUser();
      state.cloud.user = null;
      state.billing = initialState().billing;
      return r(undefined);
    case "list_devices":
      requireUser();
      return r(state.cloud.devices);
    case "revoke_device":
      requireUser();
      state.cloud.devices = state.cloud.devices.filter((d) => d.id !== args.deviceId);
      return r(undefined);
    case "list_passkeys":
      requireUser();
      return r(state.cloud.passkeys);
    case "remove_passkey":
      requireUser();
      if (state.cloud.passkeys.length <= 1)
        throw { kind: "invalid", message: "Cannot remove the last passkey" };
      state.cloud.passkeys = state.cloud.passkeys.filter((k) => k.id !== args.passkeyId);
      return r(undefined);
    case "add_passkey": {
      requireUser();
      const now = Date.now();
      state.cloud.passkeys.push({
        id: `k${now}`,
        name: "iPhone",
        createdAt: now,
        lastUsedAt: null,
      });
      return r(undefined);
    }
    case "get_settings":
      return r({ ...state.settings });
    case "update_settings": {
      for (const [k, v] of Object.entries(args.patch as Record<string, unknown>)) {
        if (v === null) delete state.settings[k];
        else state.settings[k] = v;
      }
      return r({ ...state.settings });
    }
    case "list_drafts":
      return r([...state.drafts].sort((a, b) => b.updatedAt - a.updatedAt));
    case "save_draft": {
      const rec = { id: String(args.id), updatedAt: Date.now(), data: args.data as Draft };
      state.drafts = [...state.drafts.filter((d) => d.id !== rec.id), rec];
      return r(rec);
    }
    case "delete_draft":
      state.drafts = state.drafts.filter((d) => d.id !== args.id);
      return r(undefined);
    case "billing_status":
      requireUser();
      return r(billingStatus());
    case "billing_checkout": {
      requireUser();
      const b = state.billing;
      if (!b.available) throw { kind: "billing_unavailable", message: "billing unavailable" };
      if (PRO_STATUSES.includes(b.status)) throw { kind: "invalid", message: "Already subscribed" };
      // Plays the browser: checkout completes at once.
      const now = Date.now();
      const trial = !b.trialUsed;
      Object.assign(b, {
        status: trial ? "trialing" : "active",
        interval: args.interval as BillingInterval,
        trialEnd: trial ? now + 14 * DAY_MS : null,
        currentPeriodEnd: now + (trial ? 14 : args.interval === "year" ? 365 : 30) * DAY_MS,
        cancelAtPeriodEnd: false,
        trialUsed: true,
      });
      return r(undefined);
    }
    case "billing_portal":
      requireUser();
      if (state.billing.status === "none") throw { kind: "invalid", message: "No subscription" };
      return r(undefined);
    case "ai_usage":
      requireUser();
      return r({
        plan: planOf(),
        used: state.ai.used,
        limit: LIMITS[planOf()],
        resetAt: Math.ceil(Date.now() / 86400e3) * 86400e3,
      });
    case "ai_cached_summary":
      return r(state.ai.summaries.get(`${msgKey(args.accountId, args.id)}/${args.locale}`) ?? null);
    case "ai_summarize": {
      const key = `${msgKey(args.accountId, args.id)}/${args.locale}`;
      const cached = state.ai.summaries.get(key);
      if (cached && !args.refresh) return r(cached);
      const m = find(args.accountId, args.id);
      spendAi();
      const s = mockSummary(m, String(args.locale));
      state.ai.summaries.set(key, s);
      return r(s);
    }
    case "ai_draft": {
      const m = find(args.accountId, args.id);
      spendAi();
      return r(mockDraft(m, args.options as DraftOptions));
    }
    case "ai_classify": {
      const refs = args.messages as { accountId: string; id: string }[];
      spendAi();
      let n = 0;
      for (const ref of refs) {
        const m = state.messages.find((x) => x.account_id === ref.accountId && x.id === ref.id);
        if (!m) continue;
        state.ai.labels.set(msgKey(m.account_id, m.id), mockLabel(m));
        n++;
      }
      return r(n);
    }
    case "app_info":
      return r({ version: "mock", providers: ["gmail", "outlook", "imap"] });
    default:
      throw { kind: "other", message: `mock: unknown command ${cmd}` };
  }
}
