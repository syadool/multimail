import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AiUsage, ClassifyResponse, SummarizeResponse } from "@multimail/shared";
import type { AiModel } from "../src/claude";
import { aiStub, call, signUp } from "./helpers";

const message = {
  from: { email: "a@example.com" },
  date: "2026-12-01T09:00:00+09:00",
  subject: "見積もりの件",
  bodyText: "来週までにご回答ください。",
};
const summary: SummarizeResponse = { summary: "要約", actionItems: ["回答する"], deadline: null };

function model(overrides: Partial<AiModel> = {}): AiModel {
  const ok = <T>(value: T) => ({
    ok: true as const,
    value,
    model: "claude-test",
    inputTokens: 120,
    outputTokens: 30,
  });
  return {
    summarize: async () => ok(summary),
    draft: async () => ok({ body: "承知しました。" }),
    classify: async (req) =>
      ok({
        results: req.messages.map((m) => ({
          id: m.id,
          category: "action" as const,
          priority: 4,
          reason: "回答を求めている",
        })),
      }),
    ...overrides,
  };
}

const summarize = (token: string) =>
  call("/v1/ai/summarize", { method: "POST", token, json: { locale: "ja", thread: [message] } });

const usage = async (token: string) =>
  (await (await call("/v1/ai/usage", { token })).json()) as AiUsage;

afterEach(() => {
  aiStub.model = null;
});

describe("AI routes", () => {
  it("answers 501 when no model is configured", async () => {
    const { tokens } = await signUp();
    const res = await summarize(tokens.accessToken);
    expect(res.status).toBe(501);
    expect((await usage(tokens.accessToken)).used).toBe(0);
  });

  it("summarizes, drafts and classifies, recording usage", async () => {
    aiStub.model = model();
    const { tokens } = await signUp();
    const t = tokens.accessToken;

    const s = await summarize(t);
    expect(s.status).toBe(200);
    expect(await s.json()).toEqual(summary);

    const d = await call("/v1/ai/draft", {
      method: "POST",
      token: t,
      json: { locale: "ja", thread: [message], intent: "accept" },
    });
    expect(await d.json()).toEqual({ body: "承知しました。" });

    const c = await call("/v1/ai/classify", {
      method: "POST",
      token: t,
      json: { messages: [{ id: "x1", message }] },
    });
    expect(((await c.json()) as ClassifyResponse).results[0]).toMatchObject({
      id: "x1",
      category: "action",
    });

    const u = await usage(t);
    expect(u).toMatchObject({ plan: "free", used: 3, limit: 30 });
    expect(u.resetAt % 86_400_000).toBe(0);

    const rows = await env.DB.prepare(
      "SELECT feature, model, input_tokens FROM ai_usage ORDER BY id DESC LIMIT 3",
    ).all<{ feature: string; model: string; input_tokens: number }>();
    expect(rows.results.map((r) => r.feature).sort()).toEqual(["classify", "draft", "summarize"]);
    expect(rows.results.every((r) => r.model === "claude-test" && r.input_tokens === 120)).toBe(
      true,
    );
  });

  it("stops at the daily limit", async () => {
    aiStub.model = model();
    const { tokens } = await signUp();
    const me = (await (await call("/v1/me", { token: tokens.accessToken })).json()) as {
      id: string;
    };
    const now = Date.now();
    const stmt = env.DB.prepare(
      "INSERT INTO ai_usage (user_id, feature, model, input_tokens, output_tokens, created_at) VALUES (?, 'summarize', 'm', 1, 1, ?)",
    );
    await env.DB.batch(Array.from({ length: 29 }, () => stmt.bind(me.id, now)));
    // Yesterday's calls don't count.
    await stmt.bind(me.id, now - 86_400_000 * 2).run();

    expect((await summarize(tokens.accessToken)).status).toBe(200);
    const res = await summarize(tokens.accessToken);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect((await usage(tokens.accessToken)).used).toBe(30);
  });

  it("does not count parallel calls past the limit", async () => {
    aiStub.model = model();
    const { tokens } = await signUp();
    const me = (await (await call("/v1/me", { token: tokens.accessToken })).json()) as {
      id: string;
    };
    const stmt = env.DB.prepare(
      "INSERT INTO ai_usage (user_id, feature, model, input_tokens, output_tokens, created_at) VALUES (?, 'summarize', 'm', 1, 1, ?)",
    );
    await env.DB.batch(Array.from({ length: 27 }, () => stmt.bind(me.id, Date.now())));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => summarize(tokens.accessToken)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(3);
  });

  it("gives the pro plan its own limit", async () => {
    aiStub.model = model();
    const { tokens } = await signUp();
    const me = (await (await call("/v1/me", { token: tokens.accessToken })).json()) as {
      id: string;
    };
    await env.DB.prepare(
      "INSERT INTO subscriptions (user_id, stripe_customer_id, plan, status) VALUES (?, ?, 'pro', 'active')",
    )
      .bind(me.id, "cus_" + me.id)
      .run();
    expect(await usage(tokens.accessToken)).toMatchObject({ plan: "pro", limit: 500 });
  });

  it("does not charge for refusals or upstream failures", async () => {
    const { tokens } = await signUp();
    aiStub.model = model({ summarize: async () => ({ ok: false, reason: "refused" }) });
    const refused = await summarize(tokens.accessToken);
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("ai_refused");

    aiStub.model = model({ summarize: async () => ({ ok: false, reason: "invalid_output" }) });
    expect((await summarize(tokens.accessToken)).status).toBe(502);

    aiStub.model = model({
      summarize: async () => {
        throw new Error("overloaded");
      },
    });
    const failed = await summarize(tokens.accessToken);
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: { code: string } }).error.code).toBe(
      "upstream_error",
    );
    expect((await usage(tokens.accessToken)).used).toBe(0);
  });

  it("needs a signed-in user", async () => {
    aiStub.model = model();
    expect((await call("/v1/ai/usage")).status).toBe(401);
    expect(
      (
        await call("/v1/ai/summarize", {
          method: "POST",
          json: { locale: "ja", thread: [message] },
        })
      ).status,
    ).toBe(401);
  });
});
