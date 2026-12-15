import { Hono } from "hono";
import type { Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { RefreshRequest, TokenRequest } from "@multimail/shared";
import type { AppBindings } from "../env";
import { apiError } from "../errors";
import { createDevice, now, refresh, requireAuth } from "../auth";
import { newWrappedDek, pkceMatches, randomToken, sha256Hex, toBytes } from "../crypto";
import type { Rp, StoredCredential } from "../webauthn";

const CHALLENGE_TTL = 5 * 60_000;
const CODE_TTL = 60_000;

/** Where the browser page sends the user back to: the desktop app's loopback listener. */
const Desktop = z.object({
  port: z.number().int().min(1024).max(65535),
  state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
type Desktop = z.infer<typeof Desktop>;

const PasskeyName = z.string().trim().min(1).max(60).optional();

export const onInvalid = (result: { success: boolean }, c: Context) => {
  if (!result.success) return apiError(c, 400, "bad_request", "Invalid request body");
};

const rp = (c: Context<AppBindings>): Rp => ({ rpID: c.env.RP_ID, origin: c.env.RP_ORIGIN });

async function saveChallenge(
  c: Context<AppBindings>,
  purpose: "register" | "login" | "add",
  challenge: string,
  userId: string | null,
  data: unknown,
): Promise<string> {
  const id = randomToken(16);
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM auth_challenges WHERE expires_at < ?").bind(t),
    c.env.DB.prepare(
      "INSERT INTO auth_challenges (id, challenge, purpose, user_id, data, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(id, challenge, purpose, userId, JSON.stringify(data ?? null), t + CHALLENGE_TTL),
  ]);
  return id;
}

/** Challenges are single use: fetching one deletes it. */
async function takeChallenge(c: Context<AppBindings>, id: string, purpose: string) {
  const row = await c.env.DB.prepare(
    "DELETE FROM auth_challenges WHERE id = ? AND purpose = ? RETURNING challenge, user_id, data, expires_at",
  )
    .bind(id, purpose)
    .first<{ challenge: string; user_id: string | null; data: string; expires_at: number }>();
  if (!row || row.expires_at < now()) return null;
  return { challenge: row.challenge, userId: row.user_id, data: JSON.parse(row.data) as unknown };
}

async function insertPasskey(
  c: Context<AppBindings>,
  userId: string,
  cred: StoredCredential,
  name: string,
) {
  return c.env.DB.prepare(
    "INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    cred.id,
    userId,
    cred.publicKey,
    cred.counter,
    JSON.stringify(cred.transports ?? []),
    name,
    now(),
  );
}

/** Issues the one-time code and builds the loopback redirect for the desktop app. */
async function desktopRedirect(c: Context<AppBindings>, userId: string, d: Desktop) {
  const code = randomToken();
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM auth_codes WHERE expires_at < ?").bind(t),
    c.env.DB.prepare(
      "INSERT INTO auth_codes (code_hash, user_id, code_challenge, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(await sha256Hex(code), userId, d.codeChallenge, t + CODE_TTL),
  ]);
  const url = new URL(`http://127.0.0.1:${d.port}/callback`);
  url.searchParams.set("code", code);
  url.searchParams.set("state", d.state);
  return { redirect: url.toString() };
}

export const auth = new Hono<AppBindings>();

// --- New account ---------------------------------------------------------------------------

auth.post(
  "/passkey/register/options",
  zValidator("json", z.object({ displayName: z.string().trim().min(1).max(100) }), onInvalid),
  async (c) => {
    const { displayName } = c.req.valid("json");
    const userId = crypto.randomUUID();
    const { options, challenge } = await c.var.passkeys.registrationOptions(
      rp(c),
      { id: userId, displayName },
      [],
    );
    const challengeId = await saveChallenge(c, "register", challenge, userId, { displayName });
    return c.json({ challengeId, options });
  },
);

auth.post(
  "/passkey/register/verify",
  zValidator(
    "json",
    z.object({
      challengeId: z.string(),
      response: z.unknown(),
      desktop: Desktop,
      name: PasskeyName,
      locale: z.enum(["ja", "en"]).default("ja"),
    }),
    onInvalid,
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ch = await takeChallenge(c, body.challengeId, "register");
    if (!ch?.userId) return apiError(c, 400, "bad_request", "Challenge expired");
    const cred = await c.var.passkeys.verifyRegistration(rp(c), body.response, ch.challenge);
    if (!cred) return apiError(c, 401, "unauthorized", "Passkey could not be verified");
    const { displayName } = ch.data as { displayName: string };
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO users (id, display_name, locale, wrapped_dek, created_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(ch.userId, displayName, body.locale, await newWrappedDek(c.env.SYNC_KEK), now()),
      await insertPasskey(c, ch.userId, cred, body.name ?? "Passkey"),
    ]);
    return c.json(await desktopRedirect(c, ch.userId, body.desktop));
  },
);

// --- Sign in -------------------------------------------------------------------------------

auth.post("/passkey/login/options", async (c) => {
  const { options, challenge } = await c.var.passkeys.authenticationOptions(rp(c));
  const challengeId = await saveChallenge(c, "login", challenge, null, null);
  return c.json({ challengeId, options });
});

auth.post(
  "/passkey/login/verify",
  zValidator(
    "json",
    z.object({
      challengeId: z.string(),
      response: z.object({ id: z.string().min(1).max(1024) }).passthrough(),
      desktop: Desktop,
    }),
    onInvalid,
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ch = await takeChallenge(c, body.challengeId, "login");
    if (!ch) return apiError(c, 400, "bad_request", "Challenge expired");
    const row = await c.env.DB.prepare(
      "SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE id = ?",
    )
      .bind(body.response.id)
      .first<{
        id: string;
        user_id: string;
        public_key: unknown;
        counter: number;
        transports: string | null;
      }>();
    if (!row) return apiError(c, 401, "unauthorized", "Unknown passkey");
    const cred: StoredCredential = {
      id: row.id,
      publicKey: toBytes(row.public_key),
      counter: row.counter,
      transports: row.transports ? (JSON.parse(row.transports) as string[]) : undefined,
    };
    const ok = await c.var.passkeys.verifyAuthentication(rp(c), body.response, ch.challenge, cred);
    if (!ok) return apiError(c, 401, "unauthorized", "Passkey could not be verified");
    await c.env.DB.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?")
      .bind(ok.newCounter, now(), row.id)
      .run();
    return c.json(await desktopRedirect(c, row.user_id, body.desktop));
  },
);

// --- Add a passkey to a signed-in user (link token from POST /v1/passkeys/link) -------------

auth.post(
  "/passkey/add/options",
  zValidator("json", z.object({ linkToken: z.string().min(16).max(256) }), onInvalid),
  async (c) => {
    const { linkToken } = c.req.valid("json");
    const link = await c.env.DB.prepare(
      "DELETE FROM link_tokens WHERE token_hash = ? RETURNING user_id, expires_at",
    )
      .bind(await sha256Hex(linkToken))
      .first<{ user_id: string; expires_at: number }>();
    if (!link || link.expires_at < now()) {
      return apiError(c, 400, "bad_request", "Link expired");
    }
    const user = await c.env.DB.prepare("SELECT display_name FROM users WHERE id = ?")
      .bind(link.user_id)
      .first<{ display_name: string }>();
    if (!user) return apiError(c, 400, "bad_request", "Link expired");
    const existing = await c.env.DB.prepare("SELECT id, transports FROM passkeys WHERE user_id = ?")
      .bind(link.user_id)
      .all<{ id: string; transports: string | null }>();
    const { options, challenge } = await c.var.passkeys.registrationOptions(
      rp(c),
      { id: link.user_id, displayName: user.display_name },
      existing.results.map((p) => ({
        id: p.id,
        publicKey: new Uint8Array(),
        counter: 0,
        transports: p.transports ? (JSON.parse(p.transports) as string[]) : undefined,
      })),
    );
    const challengeId = await saveChallenge(c, "add", challenge, link.user_id, null);
    return c.json({ challengeId, options });
  },
);

auth.post(
  "/passkey/add/verify",
  zValidator(
    "json",
    z.object({ challengeId: z.string(), response: z.unknown(), name: PasskeyName }),
    onInvalid,
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ch = await takeChallenge(c, body.challengeId, "add");
    if (!ch?.userId) return apiError(c, 400, "bad_request", "Challenge expired");
    const cred = await c.var.passkeys.verifyRegistration(rp(c), body.response, ch.challenge);
    if (!cred) return apiError(c, 401, "unauthorized", "Passkey could not be verified");
    await (await insertPasskey(c, ch.userId, cred, body.name ?? "Passkey")).run();
    return c.json({ ok: true });
  },
);

// --- Tokens --------------------------------------------------------------------------------

auth.post("/token", zValidator("json", TokenRequest, onInvalid), async (c) => {
  const { code, codeVerifier, deviceName } = c.req.valid("json");
  const row = await c.env.DB.prepare(
    "DELETE FROM auth_codes WHERE code_hash = ? RETURNING user_id, code_challenge, expires_at",
  )
    .bind(await sha256Hex(code))
    .first<{ user_id: string; code_challenge: string; expires_at: number }>();
  if (!row || row.expires_at < now() || !(await pkceMatches(codeVerifier, row.code_challenge))) {
    return apiError(c, 401, "unauthorized", "Invalid or expired code");
  }
  return c.json(await createDevice(c.env, row.user_id, deviceName));
});

auth.post("/refresh", zValidator("json", RefreshRequest, onInvalid), async (c) => {
  const r = await refresh(c.env, c.req.valid("json").refreshToken);
  if (!r.ok) return apiError(c, 401, "unauthorized", "Refresh token is invalid");
  return c.json(r.tokens);
});

auth.post("/logout", requireAuth, async (c) => {
  await c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ?")
    .bind(now(), c.var.auth.deviceId)
    .run();
  return c.body(null, 204);
});
