// Mirrors of the Rust types serialized by Tauri commands (snake_case fields).

export type ProviderKind = "gmail" | "outlook" | "imap";
export type FolderRole = "inbox" | "sent" | "drafts" | "archive" | "trash" | "spam" | "other";
export type Security = "tls" | "starttls" | "none";

export interface Address {
  name: string | null;
  email: string;
}

export interface ServerSettings {
  host: string;
  port: number;
  security: Security;
}

export interface ImapSettings {
  imap: ServerSettings;
  smtp: ServerSettings;
  username: string;
}

export interface Account {
  id: string;
  kind: ProviderKind;
  email: string;
  display_name: string | null;
  imap: ImapSettings | null;
  /** Credentials missing (synced from another device) or rejected. */
  needs_auth: boolean;
}

export interface FolderView {
  account_id: string;
  id: string;
  name: string;
  role: FolderRole;
  unread: number;
  total: number;
}

export interface MessageListItem {
  account_id: string;
  id: string;
  thread_id: string | null;
  from: Address;
  subject: string;
  snippet: string;
  date: string;
  unread: boolean;
  flagged: boolean;
  /** AI classification, when the message has been classified on this device. */
  ai: AiLabel | null;
}

export type AiCategory =
  "important" | "action" | "newsletter" | "notification" | "social" | "other";
export const AI_CATEGORIES: AiCategory[] = [
  "important",
  "action",
  "newsletter",
  "notification",
  "social",
  "other",
];

export interface AiLabel {
  category: AiCategory;
  /** 1 (low) to 5 (urgent). */
  priority: number;
  reason: string;
}

export interface AttachmentInfo {
  index: number;
  filename: string;
  content_type: string;
  size: number;
}

export interface ParsedMessage {
  message_id: string | null;
  in_reply_to: string | null;
  references: string[];
  from: Address | null;
  to: Address[];
  cc: Address[];
  subject: string;
  date: string | null;
  text: string | null;
  html: string | null;
  attachments: AttachmentInfo[];
}

export interface MessageDetail {
  account_id: string;
  summary: Omit<MessageListItem, "ai" | "account_id"> & { account_id?: string };
  parsed: ParsedMessage;
}

export interface OutgoingMessage {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body_text: string;
  body_html?: string | null;
  in_reply_to?: string | null;
  references?: string[];
}

export interface MessageQuery {
  accountId?: string;
  folderId?: string;
  role?: FolderRole;
  search?: string;
  category?: AiCategory;
  /** Only messages the AI rated at least this urgent. */
  minPriority?: number;
  limit?: number;
  offset?: number;
}

export interface NewImapAccount {
  email: string;
  displayName: string | null;
  settings: ImapSettings;
  password: string;
}

export interface SyncReport {
  accounts: number;
  new_messages: number;
  errors: [string, string][];
}

/** Error shape produced by the Rust `AppError` serializer. */
export interface AppError {
  kind:
    | "auth_required"
    | "network"
    | "provider"
    | "storage"
    | "secret"
    | "not_found"
    | "invalid"
    | "oauth_not_configured"
    | "not_signed_in"
    | "cloud"
    | "quota_exceeded"
    | "ai_refused"
    | "billing_unavailable"
    | "other";
  message: string;
}

export function isAppError(e: unknown): e is AppError {
  return typeof e === "object" && e !== null && "kind" in e && "message" in e;
}

// ---- multimail account and sync (camelCase: these mirror server types) ----

export interface Me {
  id: string;
  displayName: string;
  locale: string;
  createdAt: number;
}

export interface CloudStatus {
  signedIn: boolean;
  user: Me | null;
  lastSyncAt: number | null;
  lastError: string | null;
  serverUrl: string;
}

export interface Device {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** Synced app settings. Unknown keys from newer versions are preserved. */
export interface Settings {
  locale?: "ja" | "en";
  alwaysLoadImages?: boolean;
  /** Classify new inbox mail with AI (off unless the user turns it on). */
  aiAutoClassify?: boolean;
  [key: string]: unknown;
}

// ---- AI (camelCase: mirrors server types) ----

export interface Summary {
  summary: string;
  actionItems: string[];
  /** YYYY-MM-DD, or null. */
  deadline: string | null;
}

export interface AiUsage {
  plan: "free" | "pro";
  used: number;
  limit: number;
  /** ms since epoch. */
  resetAt: number;
}

export type BillingInterval = "month" | "year";

export interface Price {
  /** In the currency's smallest unit (yen has none below 1). */
  amount: number;
  currency: string;
}

export interface BillingStatus {
  /** False when the server cannot take payments. */
  available: boolean;
  plan: "free" | "pro";
  status:
    | "none"
    | "trialing"
    | "active"
    | "past_due"
    | "unpaid"
    | "canceled"
    | "incomplete"
    | "incomplete_expired"
    | "paused";
  interval: BillingInterval | null;
  /** ms since epoch. */
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  trialEnd: number | null;
  trialAvailable: boolean;
  trialDays: number;
  limits: { free: number; pro: number };
  prices: { month: Price | null; year: Price | null };
}

export type DraftIntent = "accept" | "decline" | "schedule" | "thank" | "ask" | "custom";
export type Formality = "casual" | "neutral" | "formal";

export interface DraftOptions {
  intent: DraftIntent;
  formality: Formality;
  instructions?: string;
}

export interface DraftRecord<T = unknown> {
  id: string;
  updatedAt: number;
  data: T;
}
