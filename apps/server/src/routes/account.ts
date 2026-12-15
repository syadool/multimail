import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import type { Device, LinkResponse, Me, Passkey } from "@multimail/shared";
import { UpdateMeRequest } from "@multimail/shared";
import type { AppBindings } from "../env";
import { apiError } from "../errors";
import { now } from "../auth";
import { randomToken, sha256Hex } from "../crypto";
import { onInvalid } from "./auth";

const LINK_TTL = 5 * 60_000;

/** Signed-in user's profile, devices and passkeys. Mounted behind requireAuth. */
export const account = new Hono<AppBindings>();

account.get("/me", async (c) => {
  const u = await c.env.DB.prepare(
    "SELECT id, display_name, locale, created_at FROM users WHERE id = ?",
  )
    .bind(c.var.auth.userId)
    .first<{ id: string; display_name: string; locale: string; created_at: number }>();
  if (!u) return apiError(c, 401, "unauthorized", "User not found");
  const me: Me = {
    id: u.id,
    displayName: u.display_name,
    locale: u.locale,
    createdAt: u.created_at,
  };
  return c.json(me);
});

account.patch("/me", zValidator("json", UpdateMeRequest, onInvalid), async (c) => {
  const body = c.req.valid("json");
  await c.env.DB.prepare(
    "UPDATE users SET display_name = COALESCE(?, display_name), locale = COALESCE(?, locale) WHERE id = ?",
  )
    .bind(body.displayName ?? null, body.locale ?? null, c.var.auth.userId)
    .run();
  return c.body(null, 204);
});

/**
 * Deletes the user and everything stored for them (cascades). The Stripe customer goes
 * first, which ends any subscription at once; if that fails nothing is deleted, so the
 * user is never left paying for an account that no longer exists.
 */
account.delete("/me", async (c) => {
  const sub = await c.env.DB.prepare(
    "SELECT stripe_customer_id FROM subscriptions WHERE user_id = ?",
  )
    .bind(c.var.auth.userId)
    .first<{ stripe_customer_id: string }>();
  if (sub) {
    const billing = c.get("billing");
    try {
      if (!billing) throw new Error("Billing is not configured");
      await billing.deleteCustomer(sub.stripe_customer_id);
    } catch (err) {
      console.error("Stripe customer deletion failed", err);
      return apiError(
        c,
        502,
        "upstream_error",
        "Could not cancel the subscription; try again later",
      );
    }
  }
  await c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(c.var.auth.userId).run();
  return c.body(null, 204);
});

account.get("/devices", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, created_at, last_seen_at FROM devices
     WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC`,
  )
    .bind(c.var.auth.userId)
    .all<{ id: string; name: string; created_at: number; last_seen_at: number }>();
  const devices: Device[] = results.map((d) => ({
    id: d.id,
    name: d.name,
    createdAt: d.created_at,
    lastSeenAt: d.last_seen_at,
    current: d.id === c.var.auth.deviceId,
  }));
  return c.json({ devices });
});

account.delete("/devices/:id", async (c) => {
  const res = await c.env.DB.prepare(
    "UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
  )
    .bind(now(), c.req.param("id"), c.var.auth.userId)
    .run();
  if (res.meta.changes === 0) return apiError(c, 404, "not_found", "Device not found");
  return c.body(null, 204);
});

account.get("/passkeys", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at",
  )
    .bind(c.var.auth.userId)
    .all<{ id: string; name: string; created_at: number; last_used_at: number | null }>();
  const passkeys: Passkey[] = results.map((p) => ({
    id: p.id,
    name: p.name,
    createdAt: p.created_at,
    lastUsedAt: p.last_used_at,
  }));
  return c.json({ passkeys });
});

account.delete("/passkeys/:id", async (c) => {
  const userId = c.var.auth.userId;
  // Never remove the last passkey: the user could not sign in again.
  const res = await c.env.DB.prepare(
    `DELETE FROM passkeys WHERE id = ? AND user_id = ?
     AND (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) > 1`,
  )
    .bind(c.req.param("id"), userId, userId)
    .run();
  if (res.meta.changes === 0) {
    const exists = await c.env.DB.prepare("SELECT 1 FROM passkeys WHERE id = ? AND user_id = ?")
      .bind(c.req.param("id"), userId)
      .first();
    return exists
      ? apiError(c, 409, "conflict", "Cannot remove the last passkey")
      : apiError(c, 404, "not_found", "Passkey not found");
  }
  return c.body(null, 204);
});

/** Short-lived link that opens the browser page for adding a passkey. */
account.post("/passkeys/link", async (c) => {
  const token = randomToken();
  const t = now();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM link_tokens WHERE expires_at < ?").bind(t),
    c.env.DB.prepare(
      "INSERT INTO link_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)",
    ).bind(await sha256Hex(token), c.var.auth.userId, t + LINK_TTL),
  ]);
  const url = new URL("/auth/", c.env.RP_ORIGIN);
  url.searchParams.set("mode", "add");
  url.hash = `token=${token}`; // fragment: never sent to the server in Referer or logs
  const body: LinkResponse = { url: url.toString() };
  return c.json(body);
});
