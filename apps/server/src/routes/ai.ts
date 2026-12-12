import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import {
  ClassifyRequest,
  DraftRequest,
  SummarizeRequest,
  type AiUsage,
  type Plan,
} from "@multimail/shared";
import type { AppBindings } from "../env";
import { apiError } from "../errors";
import type { AiModel, AiOutcome } from "../claude";

/** AI endpoints, mounted behind requireAuth. Every call counts against a daily quota. */
export const ai = new Hono<AppBindings>();

const onInvalid = (result: { success: boolean }, c: Parameters<typeof apiError>[0]) => {
  if (!result.success) return apiError(c, 400, "bad_request", "Invalid request body");
};

const DAY = 86_400_000;
const dayStart = (now: number) => now - (now % DAY);

async function planOf(db: D1Database, userId: string): Promise<Plan> {
  const row = await db
    .prepare("SELECT plan, status FROM subscriptions WHERE user_id = ?")
    .bind(userId)
    .first<{ plan: string; status: string }>();
  return row?.plan === "pro" && row.status === "active" ? "pro" : "free";
}

function limitFor(c: Context<AppBindings>, plan: Plan) {
  const raw = plan === "pro" ? c.env.AI_DAILY_LIMIT_PRO : c.env.AI_DAILY_LIMIT_FREE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : plan === "pro" ? 500 : 30;
}

async function usage(c: Context<AppBindings>): Promise<AiUsage> {
  const { userId } = c.get("auth");
  const now = Date.now();
  const plan = await planOf(c.env.DB, userId);
  const row = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ? AND created_at >= ?",
  )
    .bind(userId, dayStart(now))
    .first<{ n: number }>();
  return { plan, used: row?.n ?? 0, limit: limitFor(c, plan), resetAt: dayStart(now) + DAY };
}

ai.get("/usage", async (c) => c.json(await usage(c)));

/**
 * Reserves one call atomically (the count check and the insert are one statement, so
 * parallel requests can't overshoot), runs it, then records tokens or releases the slot.
 */
async function metered<T>(
  c: Context<AppBindings>,
  feature: "summarize" | "draft" | "classify",
  run: (model: AiModel, userId: string) => Promise<AiOutcome<T>>,
) {
  const model = c.get("ai");
  if (!model) return apiError(c, 501, "not_implemented", "AI is not configured on this server");
  const { userId } = c.get("auth");
  const now = Date.now();
  const limit = limitFor(c, await planOf(c.env.DB, userId));
  const slot = await c.env.DB.prepare(
    `INSERT INTO ai_usage (user_id, feature, model, input_tokens, output_tokens, created_at)
     SELECT ?1, ?2, '', 0, 0, ?3
     WHERE (SELECT COUNT(*) FROM ai_usage WHERE user_id = ?1 AND created_at >= ?4) < ?5
     RETURNING id`,
  )
    .bind(userId, feature, now, dayStart(now), limit)
    .first<{ id: number }>();
  if (!slot) return apiError(c, 429, "quota_exceeded", "Daily AI limit reached");

  const release = () => c.env.DB.prepare("DELETE FROM ai_usage WHERE id = ?").bind(slot.id).run();
  let result: AiOutcome<T>;
  try {
    result = await run(model, userId);
  } catch (err) {
    await release();
    console.error("AI upstream error", err);
    return apiError(c, 502, "upstream_error", "The AI service is unavailable; try again later");
  }
  if (!result.ok) {
    await release();
    return result.reason === "refused"
      ? apiError(c, 422, "ai_refused", "The AI declined this request")
      : apiError(c, 502, "upstream_error", "The AI returned an unusable answer");
  }
  await c.env.DB.prepare(
    "UPDATE ai_usage SET model = ?, input_tokens = ?, output_tokens = ? WHERE id = ?",
  )
    .bind(result.model, result.inputTokens, result.outputTokens, slot.id)
    .run();
  return c.json(result.value as object);
}

ai.post("/summarize", zValidator("json", SummarizeRequest, onInvalid), (c) =>
  metered(c, "summarize", (m, u) => m.summarize(c.req.valid("json"), u)),
);

ai.post("/draft", zValidator("json", DraftRequest, onInvalid), (c) =>
  metered(c, "draft", (m, u) => m.draft(c.req.valid("json"), u)),
);

ai.post("/classify", zValidator("json", ClassifyRequest, onInvalid), (c) =>
  metered(c, "classify", (m, u) => m.classify(c.req.valid("json"), u)),
);
