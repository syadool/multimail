import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import {
  CheckoutRequest,
  SubscriptionStatus,
  type BillingLink,
  type BillingStatus,
  type Plan,
  type Price,
} from "@multimail/shared";
import type { AppBindings, Env } from "../env";
import { apiError } from "../errors";
import { verifyWebhook, type Billing, type SubscriptionSnapshot } from "../stripe";
import { onInvalid } from "./auth";
import { isPro, limitFor, planOf } from "../plan";

/**
 * Pro billing through Stripe. Checkout and the portal are Stripe-hosted pages the app opens
 * in the browser; the plan itself changes only through the signed webhook.
 */
export const billing = new Hono<AppBindings>();

interface Row {
  stripe_customer_id: string;
  stripe_sub_id: string | null;
  status: string;
  interval: string | null;
  current_period_end: number | null;
  cancel_at_period_end: number;
  trial_end: number | null;
  trial_used: number;
}

const rowOf = (db: D1Database, userId: string) =>
  db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").bind(userId).first<Row>();

export function trialDays(env: Env) {
  const n = Number(env.BILLING_TRIAL_DAYS ?? "14");
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 14;
}

const pageUrl = (env: Env, page: "done" | "cancel") =>
  new URL(`/billing/${page}/`, env.RP_ORIGIN).toString();

const PRICE_TTL = 60 * 60_000;
const priceCache = new Map<string, { price: Price; expires: number }>();

/** Price amounts for display, cached so the status call rarely reaches Stripe. */
async function priceOf(b: Billing, id: string | undefined): Promise<Price | null> {
  if (!id) return null;
  const hit = priceCache.get(id);
  if (hit && hit.expires > Date.now()) return hit.price;
  try {
    const price = await b.getPrice(id);
    priceCache.set(id, { price, expires: Date.now() + PRICE_TTL });
    return price;
  } catch (err) {
    console.error("Stripe price lookup failed", err);
    return null;
  }
}

const unavailable = (c: Context<AppBindings>) =>
  apiError(c, 501, "billing_unavailable", "Billing is not configured on this server");

billing.get("/", async (c) => {
  const { userId } = c.get("auth");
  const b = c.get("billing");
  const row = await rowOf(c.env.DB, userId);
  const status = SubscriptionStatus.catch("none").parse(row?.status ?? "none");
  const days = trialDays(c.env);
  const [month, year] = b
    ? await Promise.all([
        priceOf(b, c.env.STRIPE_PRICE_MONTHLY),
        priceOf(b, c.env.STRIPE_PRICE_YEARLY),
      ])
    : [null, null];
  const body: BillingStatus = {
    available: !!b && !!(c.env.STRIPE_PRICE_MONTHLY || c.env.STRIPE_PRICE_YEARLY),
    plan: await planOf(c.env.DB, userId),
    status,
    interval: row?.interval === "month" || row?.interval === "year" ? row.interval : null,
    currentPeriodEnd: row?.current_period_end ?? null,
    cancelAtPeriodEnd: !!row?.cancel_at_period_end,
    trialEnd: status === "trialing" ? (row?.trial_end ?? null) : null,
    trialAvailable: days > 0 && !row?.trial_used,
    trialDays: days,
    limits: { free: limitFor(c.env, "free"), pro: limitFor(c.env, "pro") },
    prices: { month, year },
  };
  return c.json(body);
});

billing.post("/checkout", zValidator("json", CheckoutRequest, onInvalid), async (c) => {
  const b = c.get("billing");
  const { interval } = c.req.valid("json");
  const priceId = interval === "month" ? c.env.STRIPE_PRICE_MONTHLY : c.env.STRIPE_PRICE_YEARLY;
  if (!b || !priceId) return unavailable(c);
  const { userId } = c.get("auth");
  let row = await rowOf(c.env.DB, userId);
  if (row && isPro(row.status)) {
    return apiError(c, 409, "conflict", "Already subscribed; manage it from the billing portal");
  }
  try {
    if (!row) {
      const customerId = await b.createCustomer(userId);
      await c.env.DB.prepare(
        `INSERT INTO subscriptions (user_id, stripe_customer_id, plan, status, updated_at)
         VALUES (?, ?, 'free', 'none', ?) ON CONFLICT(user_id) DO NOTHING`,
      )
        .bind(userId, customerId, Date.now())
        .run();
      row = (await rowOf(c.env.DB, userId))!;
    }
    const days = trialDays(c.env);
    const url = await b.createCheckout({
      customerId: row.stripe_customer_id,
      userId,
      priceId,
      trialDays: days > 0 && !row.trial_used ? days : null,
      successUrl: pageUrl(c.env, "done"),
      cancelUrl: pageUrl(c.env, "cancel"),
    });
    const body: BillingLink = { url };
    return c.json(body);
  } catch (err) {
    console.error("Stripe checkout failed", err);
    return apiError(
      c,
      502,
      "upstream_error",
      "The payment service is unavailable; try again later",
    );
  }
});

billing.post("/portal", async (c) => {
  const b = c.get("billing");
  if (!b) return unavailable(c);
  const row = await rowOf(c.env.DB, c.get("auth").userId);
  if (!row) return apiError(c, 409, "conflict", "No subscription to manage");
  try {
    const body: BillingLink = {
      url: await b.createPortal(row.stripe_customer_id, pageUrl(c.env, "done")),
    };
    return c.json(body);
  } catch (err) {
    console.error("Stripe portal failed", err);
    return apiError(
      c,
      502,
      "upstream_error",
      "The payment service is unavailable; try again later",
    );
  }
});

const SUBSCRIPTION_EVENTS = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
]);

/** Writes the subscription as Stripe reports it now, so event order does not matter. */
export async function applySubscription(db: D1Database, s: SubscriptionSnapshot) {
  const row = await db
    .prepare(
      "SELECT user_id, stripe_sub_id, status FROM subscriptions WHERE stripe_customer_id = ?",
    )
    .bind(s.customerId)
    .first<{ user_id: string; stripe_sub_id: string | null; status: string }>();
  if (!row) return; // not our customer, or the account was deleted
  // An older subscription ending must not overwrite a newer one that gives Pro.
  if (row.stripe_sub_id && row.stripe_sub_id !== s.id && isPro(row.status) && !isPro(s.status)) {
    return;
  }
  const started = s.status !== "incomplete" && s.status !== "incomplete_expired";
  await db
    .prepare(
      `UPDATE subscriptions SET stripe_sub_id = ?, plan = ?, status = ?, interval = ?,
         current_period_end = ?, cancel_at_period_end = ?, trial_end = ?,
         trial_used = MAX(trial_used, ?), updated_at = ?
       WHERE user_id = ?`,
    )
    .bind(
      s.id,
      isPro(s.status) ? "pro" : "free",
      s.status,
      s.interval,
      s.currentPeriodEnd,
      s.cancelAtPeriodEnd ? 1 : 0,
      s.trialEnd,
      started ? 1 : 0,
      Date.now(),
      row.user_id,
    )
    .run();
}

const EVENT_RETENTION = 30 * 86_400_000;

/** Stripe webhook endpoint. Not behind requireAuth: the signature authenticates it. */
billing.post("/webhook", async (c) => {
  const b = c.get("billing");
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!b || !secret) return unavailable(c);
  const signature = c.req.header("Stripe-Signature");
  if (!signature) return apiError(c, 400, "bad_request", "Missing signature");
  const event = await verifyWebhook(await c.req.text(), signature, secret);
  if (!event) return apiError(c, 400, "bad_request", "Invalid signature");

  const seen = await c.env.DB.prepare("SELECT 1 FROM stripe_events WHERE id = ?")
    .bind(event.id)
    .first();
  if (seen) return c.json({ received: true, duplicate: true });

  if (SUBSCRIPTION_EVENTS.has(event.type) && event.subscriptionId) {
    // Errors propagate as 500, so Stripe retries the delivery.
    await applySubscription(c.env.DB, await b.getSubscription(event.subscriptionId));
  }
  const t = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT OR IGNORE INTO stripe_events (id, type, created_at) VALUES (?, ?, ?)",
    ).bind(event.id, event.type, t),
    c.env.DB.prepare("DELETE FROM stripe_events WHERE created_at < ?").bind(t - EVENT_RETENTION),
  ]);
  return c.json({ received: true });
});
