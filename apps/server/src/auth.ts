import type { MiddlewareHandler } from "hono";
import { sign, verify } from "hono/jwt";
import type { TokenResponse } from "@multimail/shared";
import type { AppBindings, Env } from "./env";
import { apiError } from "./errors";
import { randomToken, sha256Hex } from "./crypto";

export const ACCESS_TTL = 15 * 60; // seconds

export const now = () => Date.now();

function jwtSecret(env: Env): string {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be set (at least 32 characters)");
  }
  return env.JWT_SECRET;
}

export async function accessToken(env: Env, userId: string, deviceId: string): Promise<string> {
  const iat = Math.floor(now() / 1000);
  return sign({ sub: userId, did: deviceId, iat, exp: iat + ACCESS_TTL }, jwtSecret(env), "HS256");
}

/** Creates a device (= session) for the user and returns its first tokens. */
export async function createDevice(env: Env, userId: string, name: string): Promise<TokenResponse> {
  const deviceId = crypto.randomUUID();
  const refreshToken = randomToken();
  const t = now();
  await env.DB.prepare(
    `INSERT INTO devices (id, user_id, name, refresh_hash, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(deviceId, userId, name, await sha256Hex(refreshToken), t, t)
    .run();
  return {
    accessToken: await accessToken(env, userId, deviceId),
    expiresIn: ACCESS_TTL,
    refreshToken,
    deviceId,
  };
}

type RefreshResult = { ok: true; tokens: TokenResponse } | { ok: false };

/**
 * Rotates a refresh token. Presenting the previous (already rotated) token again means it
 * leaked or was replayed, so the device is revoked.
 */
export async function refresh(env: Env, token: string): Promise<RefreshResult> {
  const hash = await sha256Hex(token);
  const device = await env.DB.prepare(
    "SELECT id, user_id FROM devices WHERE refresh_hash = ? AND revoked_at IS NULL",
  )
    .bind(hash)
    .first<{ id: string; user_id: string }>();
  if (!device) {
    await env.DB.prepare(
      "UPDATE devices SET revoked_at = ? WHERE prev_refresh_hash = ? AND revoked_at IS NULL",
    )
      .bind(now(), hash)
      .run();
    return { ok: false };
  }
  const next = randomToken();
  const res = await env.DB.prepare(
    `UPDATE devices SET refresh_hash = ?, prev_refresh_hash = ?, last_seen_at = ?
     WHERE id = ? AND refresh_hash = ?`,
  )
    .bind(await sha256Hex(next), hash, now(), device.id, hash)
    .run();
  if (res.meta.changes !== 1) return { ok: false }; // lost a race with another refresh
  return {
    ok: true,
    tokens: {
      accessToken: await accessToken(env, device.user_id, device.id),
      expiresIn: ACCESS_TTL,
      refreshToken: next,
      deviceId: device.id,
    },
  };
}

/** Verifies the bearer token and that its device has not been revoked. */
export const requireAuth: MiddlewareHandler<AppBindings> = async (c, next) => {
  const header = c.req.header("Authorization") ?? "";
  const m = /^Bearer (.+)$/.exec(header);
  if (!m?.[1]) return apiError(c, 401, "unauthorized", "Missing bearer token");
  let payload: Record<string, unknown>;
  try {
    payload = (await verify(m[1], jwtSecret(c.env), "HS256")) as Record<string, unknown>;
  } catch {
    return apiError(c, 401, "unauthorized", "Invalid or expired token");
  }
  if (typeof payload.sub !== "string" || typeof payload.did !== "string") {
    return apiError(c, 401, "unauthorized", "Invalid token");
  }
  const live = await c.env.DB.prepare(
    "SELECT 1 FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
  )
    .bind(payload.did, payload.sub)
    .first();
  if (!live) return apiError(c, 401, "unauthorized", "Device signed out");
  c.set("auth", { userId: payload.sub, deviceId: payload.did });
  await next();
};
