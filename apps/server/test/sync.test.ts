import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PullResponse, PushResponse } from "@multimail/shared";
import { call, signIn, signUp } from "./helpers";
import { newWrappedDek, open, seal, unwrapDek } from "../src/crypto";

const push = (token: string, items: unknown[]) =>
  call("/v1/sync/push", { method: "POST", token, json: { items } });
const pull = async (token: string, since = 0, limit?: number) => {
  const q = new URLSearchParams({ since: String(since) });
  if (limit) q.set("limit", String(limit));
  const res = await call(`/v1/sync/pull?${q}`, { token });
  expect(res.status).toBe(200);
  return (await res.json()) as PullResponse;
};

describe("sync", () => {
  it("shares items between a user's devices", async () => {
    const { tokens, credId } = await signUp();
    const other = await signIn(credId);
    const res = await push(tokens.accessToken, [
      { kind: "settings", itemId: "app", payload: { locale: "en" }, updatedAt: 1 },
      { kind: "draft", itemId: "d1", payload: { subject: "下書き" }, updatedAt: 2 },
    ]);
    const body = (await res.json()) as PushResponse;
    expect(body.accepted.map((a) => a.seq)).toEqual([1, 2]);

    const page = await pull(other.accessToken);
    expect(page.items.map((i) => [i.kind, i.itemId, i.payload])).toEqual([
      ["settings", "app", { locale: "en" }],
      ["draft", "d1", { subject: "下書き" }],
    ]);
    expect(page.cursor).toBe(2);
    expect((await pull(other.accessToken, page.cursor)).items).toEqual([]);
  });

  it("keeps users apart", async () => {
    const a = await signUp("A");
    const b = await signUp("B");
    await push(a.tokens.accessToken, [{ kind: "draft", itemId: "x", payload: 1, updatedAt: 1 }]);
    expect((await pull(b.tokens.accessToken)).items).toEqual([]);
  });

  it("lets the newest write win and returns the server copy", async () => {
    const { tokens } = await signUp();
    const t = tokens.accessToken;
    await push(t, [{ kind: "draft", itemId: "d", payload: "new", updatedAt: 200 }]);
    const res = (await (
      await push(t, [{ kind: "draft", itemId: "d", payload: "old", updatedAt: 100 }])
    ).json()) as PushResponse;
    expect(res.accepted).toEqual([]);
    expect(res.rejected[0]).toMatchObject({ itemId: "d", payload: "new", updatedAt: 200 });

    const ok = (await (
      await push(t, [{ kind: "draft", itemId: "d", payload: "newer", updatedAt: 300 }])
    ).json()) as PushResponse;
    expect(ok.accepted).toHaveLength(1);
    const page = await pull(t);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ payload: "newer" });
  });

  it("propagates deletions as tombstones", async () => {
    const { tokens } = await signUp();
    const t = tokens.accessToken;
    await push(t, [
      { kind: "account", itemId: "a1", payload: { email: "a@example.com" }, updatedAt: 1 },
    ]);
    const first = await pull(t);
    await push(t, [{ kind: "account", itemId: "a1", payload: null, deleted: true, updatedAt: 2 }]);
    const next = await pull(t, first.cursor);
    expect(next.items).toEqual([
      expect.objectContaining({ kind: "account", itemId: "a1", deleted: true, payload: null }),
    ]);
  });

  it("pages in seq order", async () => {
    const { tokens } = await signUp();
    const t = tokens.accessToken;
    const items = Array.from({ length: 5 }, (_, i) => ({
      kind: "draft",
      itemId: `d${i}`,
      payload: i,
      updatedAt: i,
    }));
    await push(t, items);
    const p1 = await pull(t, 0, 2);
    expect(p1.hasMore).toBe(true);
    const p2 = await pull(t, p1.cursor, 2);
    const p3 = await pull(t, p2.cursor, 2);
    expect(p3.hasMore).toBe(false);
    expect([...p1.items, ...p2.items, ...p3.items].map((i) => i.payload)).toEqual([0, 1, 2, 3, 4]);
  });

  it("stores payloads encrypted", async () => {
    const { tokens } = await signUp();
    await push(tokens.accessToken, [
      { kind: "draft", itemId: "s", payload: { body: "secret-text" }, updatedAt: 1 },
    ]);
    const row = await env.DB.prepare("SELECT payload FROM sync_items").first<{
      payload: number[];
    }>();
    const raw = new TextDecoder().decode(Uint8Array.from(row!.payload));
    expect(raw).not.toContain("secret-text");
  });

  it("rejects oversized payloads and bad kinds", async () => {
    const { tokens } = await signUp();
    const big = "x".repeat(300 * 1024);
    expect(
      (await push(tokens.accessToken, [{ kind: "draft", itemId: "b", payload: big, updatedAt: 1 }]))
        .status,
    ).toBe(413);
    expect(
      (
        await push(tokens.accessToken, [
          { kind: "password", itemId: "b", payload: 1, updatedAt: 1 },
        ])
      ).status,
    ).toBe(400);
  });
});

describe("crypto", () => {
  it("round-trips and binds ciphertext to its row", async () => {
    const kek = env.SYNC_KEK;
    const key = await unwrapDek(kek, await newWrappedDek(kek));
    const sealed = await seal(key, "hello", "u|draft|1");
    expect(await open(key, sealed, "u|draft|1")).toBe("hello");
    await expect(open(key, sealed, "u|draft|2")).rejects.toThrow();
  });
});
