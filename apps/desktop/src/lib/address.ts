import type { Address } from "./types";

export function formatAddress(a: Address): string {
  if (!a.name) return a.email;
  const needsQuotes = /[",;<>@()]/.test(a.name);
  return `${needsQuotes ? `"${a.name.replace(/"/g, '\\"')}"` : a.name} <${a.email}>`;
}

export function displayName(a: Address): string {
  return a.name || a.email;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$|^[^\s@<>]+@localhost$/;

/**
 * Parse a comma/semicolon separated recipient field such as
 * `山田 <taro@example.jp>, "Doe, Jane" <jane@example.com>; bob@example.com`.
 * Returns the parsed addresses and any tokens that are not valid addresses.
 */
export function parseAddressList(input: string): { addresses: Address[]; invalid: string[] } {
  const parts: string[] = [];
  let cur = "";
  let quoted = false;
  let angle = false;
  for (const ch of input) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "<" && !quoted) angle = true;
    else if (ch === ">" && !quoted) angle = false;
    if ((ch === "," || ch === ";" || ch === "、") && !quoted && !angle) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);

  const addresses: Address[] = [];
  const invalid: string[] = [];
  for (const raw of parts.map((p) => p.trim()).filter(Boolean)) {
    const m = raw.match(/^(.*?)\s*<([^>]+)>$/);
    const email = (m?.[2] ?? raw).trim();
    const name = m
      ? (m[1] ?? "")
          .trim()
          .replace(/^"(.*)"$/, "$1")
          .replace(/\\"/g, '"')
      : "";
    if (EMAIL.test(email)) addresses.push({ name: name || null, email });
    else invalid.push(raw);
  }
  return { addresses, invalid };
}
