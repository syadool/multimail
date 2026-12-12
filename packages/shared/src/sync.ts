import { z } from "zod";

export const SyncKind = z.enum(["settings", "account", "draft"]);
export type SyncKind = z.infer<typeof SyncKind>;

/** Max size of one item's JSON payload, in bytes. */
export const MAX_SYNC_PAYLOAD = 256 * 1024;
export const MAX_PUSH_ITEMS = 100;

export const PushItem = z.object({
  kind: SyncKind,
  itemId: z.string().min(1).max(200),
  /** Arbitrary JSON; null for deletions. */
  payload: z.unknown().nullable(),
  deleted: z.boolean().default(false),
  /** Client timestamp (ms) of the change; the newest write wins. */
  updatedAt: z.number().int().nonnegative(),
});
export type PushItem = z.infer<typeof PushItem>;

export const PushRequest = z.object({
  items: z.array(PushItem).max(MAX_PUSH_ITEMS),
});
export type PushRequest = z.infer<typeof PushRequest>;

export const SyncItem = z.object({
  kind: SyncKind,
  itemId: z.string(),
  payload: z.unknown().nullable(),
  deleted: z.boolean(),
  updatedAt: z.number().int(),
  seq: z.number().int(),
});
export type SyncItem = z.infer<typeof SyncItem>;

export const PushResponse = z.object({
  /** Items stored, with the seq they were given. */
  accepted: z.array(z.object({ kind: SyncKind, itemId: z.string(), seq: z.number().int() })),
  /** Items rejected because the server copy is newer; the server copy is returned. */
  rejected: z.array(SyncItem),
});
export type PushResponse = z.infer<typeof PushResponse>;

export const PullResponse = z.object({
  items: z.array(SyncItem),
  /** Cursor to pass as `since` next time. */
  cursor: z.number().int(),
  hasMore: z.boolean(),
});
export type PullResponse = z.infer<typeof PullResponse>;
