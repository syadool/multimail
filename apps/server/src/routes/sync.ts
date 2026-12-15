import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import type { PullResponse, PushResponse, SyncItem, SyncKind } from "@multimail/shared";
import { MAX_SYNC_PAYLOAD, PushRequest } from "@multimail/shared";
import type { AppBindings, Env } from "../env";
import { apiError } from "../errors";
import { open, seal, toBytes, unwrapDek } from "../crypto";
import { onInvalid } from "./auth";

const enc = new TextEncoder();
const aad = (userId: string, kind: string, itemId: string) => `${userId}|${kind}|${itemId}`;

type Row = {
  kind: SyncKind;
  item_id: string;
  payload: unknown;
  deleted: number;
  updated_at: number;
  seq: number;
};

async function userKey(env: Env, userId: string): Promise<CryptoKey | null> {
  const u = await env.DB.prepare("SELECT wrapped_dek FROM users WHERE id = ?")
    .bind(userId)
    .first<{ wrapped_dek: unknown }>();
  return u ? unwrapDek(env.SYNC_KEK, toBytes(u.wrapped_dek)) : null;
}

async function toItem(key: CryptoKey, userId: string, r: Row): Promise<SyncItem> {
  const payload =
    r.deleted || r.payload == null
      ? null
      : (JSON.parse(
          await open(key, toBytes(r.payload), aad(userId, r.kind, r.item_id)),
        ) as unknown);
  return {
    kind: r.kind,
    itemId: r.item_id,
    payload,
    deleted: r.deleted === 1,
    updatedAt: r.updated_at,
    seq: r.seq,
  };
}

/** Settings, accounts and drafts shared between a user's devices. Mounted behind requireAuth. */
export const sync = new Hono<AppBindings>();

sync.post("/push", zValidator("json", PushRequest, onInvalid), async (c) => {
  const userId = c.var.auth.userId;
  const key = await userKey(c.env, userId);
  if (!key) return apiError(c, 401, "unauthorized", "User not found");
  const db = c.env.DB;
  const out: PushResponse = { accepted: [], rejected: [] };

  for (const item of c.req.valid("json").items) {
    let blob: Uint8Array | null = null;
    if (!item.deleted) {
      const json = JSON.stringify(item.payload ?? null);
      if (enc.encode(json).length > MAX_SYNC_PAYLOAD) {
        return apiError(
          c,
          413,
          "payload_too_large",
          `Item ${item.kind}/${item.itemId} is too large`,
        );
      }
      blob = await seal(key, json, aad(userId, item.kind, item.itemId));
    }
    // One transaction: take the next seq, then write only if this change is not older than
    // the stored one (last writer wins). Readers never see a seq before its row exists.
    const [, , current] = await db.batch<Row>([
      db.prepare("UPDATE users SET sync_seq = sync_seq + 1 WHERE id = ?").bind(userId),
      db
        .prepare(
          `INSERT INTO sync_items (user_id, kind, item_id, payload, deleted, updated_at, seq)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, (SELECT sync_seq FROM users WHERE id = ?1))
           ON CONFLICT (user_id, kind, item_id) DO UPDATE SET
             payload = excluded.payload, deleted = excluded.deleted,
             updated_at = excluded.updated_at, seq = excluded.seq
           WHERE excluded.updated_at >= sync_items.updated_at`,
        )
        .bind(userId, item.kind, item.itemId, blob, item.deleted ? 1 : 0, item.updatedAt),
      db
        .prepare(
          `SELECT s.kind, s.item_id, s.payload, s.deleted, s.updated_at, s.seq,
                  (s.seq = u.sync_seq) AS mine
           FROM sync_items s JOIN users u ON u.id = s.user_id
           WHERE s.user_id = ? AND s.kind = ? AND s.item_id = ?`,
        )
        .bind(userId, item.kind, item.itemId),
    ]);
    const row = current?.results[0] as (Row & { mine: number }) | undefined;
    if (!row) throw new Error("sync row missing after write");
    if (row.mine) out.accepted.push({ kind: item.kind, itemId: item.itemId, seq: row.seq });
    else out.rejected.push(await toItem(key, userId, row));
  }
  return c.json(out);
});

sync.get(
  "/pull",
  zValidator(
    "query",
    z.object({
      since: z.coerce.number().int().min(0).default(0),
      limit: z.coerce.number().int().min(1).max(500).default(200),
    }),
    onInvalid,
  ),
  async (c) => {
    const userId = c.var.auth.userId;
    const { since, limit } = c.req.valid("query");
    const key = await userKey(c.env, userId);
    if (!key) return apiError(c, 401, "unauthorized", "User not found");
    const { results } = await c.env.DB.prepare(
      `SELECT kind, item_id, payload, deleted, updated_at, seq FROM sync_items
       WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
    )
      .bind(userId, since, limit + 1)
      .all<Row>();
    const page = results.slice(0, limit);
    const items = await Promise.all(page.map((r) => toItem(key, userId, r)));
    const body: PullResponse = {
      items,
      cursor: page.length ? page[page.length - 1]!.seq : since,
      hasMore: results.length > limit,
    };
    return c.json(body);
  },
);
