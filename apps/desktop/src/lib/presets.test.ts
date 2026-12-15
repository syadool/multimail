import { describe, expect, it } from "vitest";
import { guessSettings } from "./presets";

describe("guessSettings", () => {
  it("uses known presets", () => {
    const g = guessSettings("taro@yahoo.co.jp");
    expect(g.known).toBe(true);
    expect(g.settings.imap.host).toBe("imap.mail.yahoo.co.jp");
    expect(g.settings.username).toBe("taro@yahoo.co.jp");
  });

  it("uses the local part as iCloud username", () => {
    expect(guessSettings("taro@icloud.com").settings.username).toBe("taro");
  });

  it("guesses imap./smtp. hosts for unknown domains", () => {
    const g = guessSettings("me@company.co.jp");
    expect(g.known).toBe(false);
    expect(g.settings.imap).toEqual({ host: "imap.company.co.jp", port: 993, security: "tls" });
    expect(g.settings.smtp.host).toBe("smtp.company.co.jp");
  });
});
