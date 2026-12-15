import { describe, expect, it } from "vitest";
import { draftFrom } from "./compose";
import type { Account, MessageDetail } from "./types";

const account: Account = {
  id: "a",
  kind: "imap",
  email: "me@example.com",
  display_name: null,
  imap: null,
  needs_auth: false,
};
const msg: MessageDetail = {
  account_id: "a",
  summary: {
    account_id: "a",
    id: "1",
    thread_id: null,
    from: { name: "Alice", email: "alice@example.com" },
    subject: "見積もり",
    snippet: "",
    date: "2026-12-01T00:00:00Z",
    unread: false,
    flagged: false,
  },
  parsed: {
    message_id: "abc@example.com",
    in_reply_to: null,
    references: ["root@example.com"],
    from: { name: "Alice", email: "alice@example.com" },
    to: [
      { name: null, email: "me@example.com" },
      { name: "Bob", email: "bob@example.com" },
    ],
    cc: [{ name: null, email: "carol@example.com" }],
    subject: "見積もり",
    date: "2026-12-01T00:00:00Z",
    text: "line1\nline2",
    html: null,
    attachments: [],
  },
};
const header = { wrote: (who: string) => `${who} wrote:`, forwarded: "--- fwd ---" };

describe("draftFrom", () => {
  it("builds a reply with threading headers and quote", () => {
    const d = draftFrom("reply", msg, account, header);
    expect(d.to).toBe("Alice <alice@example.com>");
    expect(d.cc).toBe("");
    expect(d.subject).toBe("Re: 見積もり");
    expect(d.inReplyTo).toBe("<abc@example.com>");
    expect(d.references).toEqual(["<root@example.com>", "<abc@example.com>"]);
    expect(d.body).toContain("> line1\n> line2");
  });

  it("reply-all excludes myself and the sender from Cc", () => {
    const d = draftFrom("replyAll", msg, account, header);
    expect(d.cc).toBe("Bob <bob@example.com>, carol@example.com");
  });

  it("does not stack prefixes and forwards without threading", () => {
    const re = draftFrom(
      "reply",
      { ...msg, parsed: { ...msg.parsed, subject: "Re: 見積もり" } },
      account,
      header,
    );
    expect(re.subject).toBe("Re: 見積もり");
    const fwd = draftFrom("forward", msg, account, header);
    expect(fwd.subject).toBe("Fwd: 見積もり");
    expect(fwd.to).toBe("");
    expect(fwd.inReplyTo).toBeNull();
    expect(fwd.body).toContain("--- fwd ---");
  });
});
