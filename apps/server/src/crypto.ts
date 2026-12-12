// Small WebCrypto helpers: random ids, hashing, and the per-user sync encryption.

const enc = new TextEncoder();
const dec = new TextDecoder();

export type Bytes = Uint8Array<ArrayBuffer>;

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64(s: string): Bytes {
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(norm + "===".slice((norm.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

export async function sha256Hex(input: string): Promise<string> {
  return [...(await sha256(input))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** RFC 7636 S256 check. */
export async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  return b64url(await sha256(verifier)) === challenge;
}

/** D1 hands BLOBs back as ArrayBuffer or number[] depending on the runtime. */
export function toBytes(v: unknown): Bytes {
  if (v instanceof Uint8Array) return Uint8Array.from(v);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v)) return Uint8Array.from(v as number[]);
  throw new Error("expected a BLOB");
}

async function importKek(kekB64: string | undefined): Promise<CryptoKey> {
  if (!kekB64) throw new Error("SYNC_KEK is not configured");
  const raw = fromB64(kekB64);
  if (raw.length !== 32) throw new Error("SYNC_KEK must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-KW", false, ["wrapKey", "unwrapKey"]);
}

/** Creates a fresh data key for a new user, returned wrapped with the KEK. */
export async function newWrappedDek(kekB64: string | undefined): Promise<Bytes> {
  const kek = await importKek(kekB64);
  const dek = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  return new Uint8Array(await crypto.subtle.wrapKey("raw", dek, kek, "AES-KW"));
}

export async function unwrapDek(kekB64: string | undefined, wrapped: Bytes): Promise<CryptoKey> {
  const kek = await importKek(kekB64);
  return crypto.subtle.unwrapKey("raw", wrapped, kek, "AES-KW", "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** AES-GCM; output is iv (12 bytes) || ciphertext. `aad` binds the blob to its row. */
export async function seal(key: CryptoKey, plaintext: string, aad: string): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
      key,
      enc.encode(plaintext),
    ),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return out;
}

export async function open(key: CryptoKey, sealed: Bytes, aad: string): Promise<string> {
  const iv = sealed.slice(0, 12);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    key,
    sealed.slice(12),
  );
  return dec.decode(pt);
}
