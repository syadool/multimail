import type { Account, Address, MessageDetail, OutgoingMessage } from "./types";
import { formatAddress } from "./address";

export type ComposeMode = "new" | "reply" | "replyAll" | "forward";

export interface Draft {
  /** Stable id; drafts are autosaved and synced under it. */
  id: string;
  accountId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  body: string;
  inReplyTo: string | null;
  references: string[];
}

function prefixed(subject: string, prefix: "Re" | "Fwd"): string {
  const re = prefix === "Re" ? /^(re|aw|返信)\s*[:：]/i : /^(fwd?|転送)\s*[:：]/i;
  return re.test(subject.trim()) ? subject : `${prefix}: ${subject}`;
}

function angle(id: string | null): string | null {
  if (!id) return null;
  return id.startsWith("<") ? id : `<${id}>`;
}

function quote(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function sameEmail(a: Address, email: string) {
  return a.email.toLowerCase() === email.toLowerCase();
}

export function newDraftId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `d-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Whether a draft holds anything worth keeping. */
export function isBlank(d: Draft): boolean {
  return !d.to.trim() && !d.cc.trim() && !d.bcc.trim() && !d.subject.trim() && !d.body.trim();
}

export function emptyDraft(accountId: string): Draft {
  return {
    id: newDraftId(),
    accountId,
    to: "",
    cc: "",
    bcc: "",
    subject: "",
    body: "",
    inReplyTo: null,
    references: [],
  };
}

/** Build a reply / reply-all / forward draft from an opened message. */
export function draftFrom(
  mode: Exclude<ComposeMode, "new">,
  m: MessageDetail,
  account: Account,
  header: { wrote: (who: string, date: string) => string; forwarded: string },
): Draft {
  const p = m.parsed;
  const from = p.from ?? m.summary.from;
  const date = p.date ? new Date(p.date).toLocaleString() : "";
  const original = p.text ?? "";
  const base = emptyDraft(account.id);

  if (mode === "forward") {
    const lines = [
      "",
      "",
      header.forwarded,
      `From: ${formatAddress(from)}`,
      `Date: ${date}`,
      `Subject: ${p.subject}`,
      `To: ${p.to.map(formatAddress).join(", ")}`,
      "",
      original,
    ];
    return { ...base, subject: prefixed(p.subject, "Fwd"), body: lines.join("\n") };
  }

  const inReplyTo = angle(p.message_id);
  const references = [...p.references.map((r) => angle(r)!), ...(inReplyTo ? [inReplyTo] : [])];
  const to = [from];
  const cc =
    mode === "replyAll"
      ? [...p.to, ...p.cc].filter((a) => !sameEmail(a, account.email) && !sameEmail(a, from.email))
      : [];
  return {
    ...base,
    to: to.map(formatAddress).join(", "),
    cc: cc.map(formatAddress).join(", "),
    subject: prefixed(p.subject, "Re"),
    body: `\n\n${header.wrote(formatAddress(from), date)}\n${quote(original)}`,
    inReplyTo,
    references: Array.from(new Set(references)),
  };
}

export function toOutgoing(
  d: Draft,
  parsed: { to: Address[]; cc: Address[]; bcc: Address[] },
): OutgoingMessage {
  return {
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    subject: d.subject,
    body_text: d.body,
    body_html: null,
    in_reply_to: d.inReplyTo,
    references: d.references,
  };
}
