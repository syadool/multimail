import { describe, expect, it } from "vitest";
import { ClassifyRequest, DraftRequest } from "./ai";

const msg = {
  from: { email: "a@example.com" },
  date: "2026-12-01T09:00:00+09:00",
  subject: "見積もりの件",
  bodyText: "来週までにご回答ください。",
};

describe("AI request schemas", () => {
  it("applies draft defaults", () => {
    const parsed = DraftRequest.parse({ locale: "ja", thread: [msg], intent: "accept" });
    expect(parsed.formality).toBe("neutral");
    expect(parsed.thread[0]?.to).toEqual([]);
  });

  it("rejects an empty classify batch", () => {
    expect(ClassifyRequest.safeParse({ messages: [] }).success).toBe(false);
  });
});
