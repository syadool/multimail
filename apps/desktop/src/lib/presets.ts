import type { ImapSettings } from "./types";

/** Known IMAP/SMTP settings by email domain. */
const PRESETS: Record<string, ImapSettings> = {
  "icloud.com": {
    imap: { host: "imap.mail.me.com", port: 993, security: "tls" },
    smtp: { host: "smtp.mail.me.com", port: 587, security: "starttls" },
    username: "",
  },
  "yahoo.co.jp": {
    imap: { host: "imap.mail.yahoo.co.jp", port: 993, security: "tls" },
    smtp: { host: "smtp.mail.yahoo.co.jp", port: 465, security: "tls" },
    username: "",
  },
  "yahoo.com": {
    imap: { host: "imap.mail.yahoo.com", port: 993, security: "tls" },
    smtp: { host: "smtp.mail.yahoo.com", port: 465, security: "tls" },
    username: "",
  },
  "fastmail.com": {
    imap: { host: "imap.fastmail.com", port: 993, security: "tls" },
    smtp: { host: "smtp.fastmail.com", port: 465, security: "tls" },
    username: "",
  },
  "gmail.com": {
    imap: { host: "imap.gmail.com", port: 993, security: "tls" },
    smtp: { host: "smtp.gmail.com", port: 465, security: "tls" },
    username: "",
  },
};
PRESETS["me.com"] = PRESETS["icloud.com"]!;
PRESETS["mac.com"] = PRESETS["icloud.com"]!;
PRESETS["ymail.ne.jp"] = PRESETS["yahoo.co.jp"]!;

/** Settings for an email address: a known preset or `imap./smtp.` + domain. */
export function guessSettings(email: string): { settings: ImapSettings; known: boolean } {
  const domain = email.split("@")[1]?.toLowerCase().trim() ?? "";
  const preset = PRESETS[domain];
  // iCloud uses the part before @ as the username; most others use the full address.
  const username =
    domain.endsWith("icloud.com") || domain === "me.com" || domain === "mac.com"
      ? (email.split("@")[0] ?? email)
      : email;
  if (preset) return { settings: { ...preset, username }, known: true };
  return {
    settings: {
      imap: { host: domain ? `imap.${domain}` : "", port: 993, security: "tls" },
      smtp: { host: domain ? `smtp.${domain}` : "", port: 465, security: "tls" },
      username,
    },
    known: false,
  };
}
