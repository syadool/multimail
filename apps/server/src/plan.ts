import { PRO_STATUSES, type Plan } from "@multimail/shared";
import type { Env } from "./env";

export const isPro = (status: string | null | undefined) =>
  (PRO_STATUSES as readonly string[]).includes(status ?? "");

export async function planOf(db: D1Database, userId: string): Promise<Plan> {
  const row = await db
    .prepare("SELECT plan, status FROM subscriptions WHERE user_id = ?")
    .bind(userId)
    .first<{ plan: string; status: string }>();
  return row?.plan === "pro" && isPro(row.status) ? "pro" : "free";
}

/** AI calls per UTC day for a plan. */
export function limitFor(env: Env, plan: Plan) {
  const raw = plan === "pro" ? env.AI_DAILY_LIMIT_PRO : env.AI_DAILY_LIMIT_FREE;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : plan === "pro" ? 300 : 30;
}
