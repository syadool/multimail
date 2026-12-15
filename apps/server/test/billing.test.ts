import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Stripe from "stripe";
import type { AiUsage, BillingLink, BillingStatus } from "@multimail/shared";
import type { SubscriptionSnapshot } from "../src/stripe";
import { billingStub, call, fakeBilling, signUp } from "./helpers";

const SECRET = "whsec_test_secret";
let fake: ReturnType<typeof fakeBilling>;

beforeEach(() => {
  fake = fakeBilling();
  billingStub.billing = fake.billing;
});
afterEach(() => {
  billingStub.billing = null;
});

async function signedUp() {
  const { tokens } = await signUp();
  const me = (await (await call("/v1/me", { token: tokens.accessToken })).json()) as { id: string };
  return { token: tokens.accessToken, userId: me.id };
}

const status = async (token: string) =>
  (await (await call("/v1/billing", { token })).json()) as BillingStatus;

const checkout = (token: string, interval: "month" | "year" = "month") =>
  call("/v1/billing/checkout", { method: "POST", token, json: { interval } });

async function customerOf(userId: string) {
  const row = await env.DB.prepare("SELECT stripe_customer_id FROM subscriptions WHERE user_id = ?")
    .bind(userId)
    .first<{ stripe_customer_id: string }>();
  return row!.stripe_customer_id;
}

async function webhook(event: object, secret = SECRET) {
  const payload = JSON.stringify(event);
  const header = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret,
    cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  return call("/v1/billing/webhook", {
    method: "POST",
    headers: { "Stripe-Signature": header, "Content-Type": "application/json" },
    body: payload,
  });
}

const subEvent = (type: string, subId: string, id = "evt_" + crypto.randomUUID()) => ({
  id,
  object: "event",
  type,
  data: { object: { id: subId, object: "subscription" } },
});

function sub(customerId: string, over: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot {
  return {
    id: "sub_" + customerId,
    customerId,
    status: "active",
    interval: "month",
    currentPeriodEnd: Date.UTC(2027, 0, 15),
    cancelAtPeriodEnd: false,
    trialEnd: null,
    ...over,
  };
}

/** Signs up, checks out, and has Stripe report `s` for the new subscription. */
async function subscribed(over: Partial<SubscriptionSnapshot> = {}) {
  const u = await signedUp();
  await checkout(u.token);
  const customerId = await customerOf(u.userId);
  const s = sub(customerId, over);
  fake.subs.set(s.id, s);
  expect((await webhook(subEvent("customer.subscription.created", s.id))).status).toBe(200);
  return { ...u, customerId, sub: s };
}

describe("billing status", () => {
  it("starts free, with the trial and prices on offer", async () => {
    const { token } = await signedUp();
    expect(await status(token)).toEqual({
      available: true,
      plan: "free",
      status: "none",
      interval: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      trialEnd: null,
      trialAvailable: true,
      trialDays: 14,
      limits: { free: 30, pro: 300 },
      prices: { month: { amount: 500, currency: "jpy" }, year: { amount: 5000, currency: "jpy" } },
    });
  });

  it("reports billing as unavailable without Stripe", async () => {
    billingStub.billing = null;
    const { token } = await signedUp();
    expect(await status(token)).toMatchObject({ available: false, plan: "free" });
    const res = await checkout(token);
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "billing_unavailable",
    );
  });

  it("requires sign-in", async () => {
    expect((await call("/v1/billing")).status).toBe(401);
    expect(
      (await call("/v1/billing/checkout", { method: "POST", json: { interval: "month" } })).status,
    ).toBe(401);
    expect((await call("/v1/billing/portal", { method: "POST" })).status).toBe(401);
  });
});

describe("checkout", () => {
  it("creates one customer and offers the trial with the right price", async () => {
    const { token, userId } = await signedUp();
    const res = await checkout(token, "year");
    expect(res.status).toBe(200);
    expect(((await res.json()) as BillingLink).url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(fake.calls.checkouts[0]).toEqual({
      customerId: fake.calls.customers[0],
      userId,
      priceId: "price_year",
      trialDays: 14,
      successUrl: "http://localhost:8787/billing/done/",
      cancelUrl: "http://localhost:8787/billing/cancel/",
    });
    // Abandoning checkout and trying again reuses the customer.
    await checkout(token, "month");
    expect(fake.calls.customers).toHaveLength(1);
    expect(fake.calls.checkouts[1]).toMatchObject({
      customerId: fake.calls.customers[0],
      priceId: "price_month",
    });
  });

  it("rejects a bad interval", async () => {
    const { token } = await signedUp();
    const res = await call("/v1/billing/checkout", {
      method: "POST",
      token,
      json: { interval: "week" },
    });
    expect(res.status).toBe(400);
  });

  it("refuses a second subscription", async () => {
    const { token } = await subscribed();
    expect((await checkout(token)).status).toBe(409);
  });

  it("offers the trial only once", async () => {
    const { token, sub: s } = await subscribed({
      status: "trialing",
      trialEnd: Date.UTC(2027, 0, 1),
    });
    fake.subs.set(s.id, { ...s, status: "canceled", trialEnd: null });
    await webhook(subEvent("customer.subscription.deleted", s.id));
    expect(await status(token)).toMatchObject({ plan: "free", trialAvailable: false });
    await checkout(token);
    expect(fake.calls.checkouts.at(-1)!.trialDays).toBeNull();
  });
});

describe("portal", () => {
  it("needs a customer, then links to the Stripe portal", async () => {
    const { token } = await signedUp();
    expect((await call("/v1/billing/portal", { method: "POST", token })).status).toBe(409);
    await checkout(token);
    const res = await call("/v1/billing/portal", { method: "POST", token });
    expect(res.status).toBe(200);
    expect(((await res.json()) as BillingLink).url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    expect(fake.calls.portals[0]!.returnUrl).toBe("http://localhost:8787/billing/done/");
  });
});

describe("webhook", () => {
  it("rejects missing and bad signatures", async () => {
    const event = subEvent("customer.subscription.updated", "sub_x");
    expect(
      (await call("/v1/billing/webhook", { method: "POST", body: JSON.stringify(event) })).status,
    ).toBe(400);
    expect((await webhook(event, "whsec_wrong")).status).toBe(400);
  });

  it("turns a trial into Pro with the 300-call limit", async () => {
    const trialEnd = Date.UTC(2027, 0, 1);
    const { token } = await subscribed({ status: "trialing", trialEnd, interval: "year" });
    expect(await status(token)).toMatchObject({
      plan: "pro",
      status: "trialing",
      interval: "year",
      trialEnd,
      trialAvailable: false,
    });
    const usage = (await (await call("/v1/ai/usage", { token })).json()) as AiUsage;
    expect(usage).toMatchObject({ plan: "pro", limit: 300 });
  });

  it("keeps Pro while past due, and drops it once canceled", async () => {
    const { token, sub: s } = await subscribed();
    fake.subs.set(s.id, { ...s, status: "past_due" });
    await webhook(subEvent("customer.subscription.updated", s.id));
    expect(await status(token)).toMatchObject({ plan: "pro", status: "past_due" });

    fake.subs.set(s.id, { ...s, status: "canceled" });
    await webhook(subEvent("customer.subscription.deleted", s.id));
    expect(await status(token)).toMatchObject({ plan: "free", status: "canceled" });
    const usage = (await (await call("/v1/ai/usage", { token })).json()) as AiUsage;
    expect(usage).toMatchObject({ plan: "free", limit: 30 });
  });

  it("writes Stripe's current state, whatever order events arrive in", async () => {
    const { token, sub: s } = await subscribed();
    // Stripe now reports the subscription as cancelling; a late "created" event arrives first.
    fake.subs.set(s.id, { ...s, cancelAtPeriodEnd: true });
    await webhook(subEvent("customer.subscription.created", s.id));
    expect(await status(token)).toMatchObject({ plan: "pro", cancelAtPeriodEnd: true });
  });

  it("handles checkout.session.completed", async () => {
    const { token, userId } = await signedUp();
    await checkout(token);
    const s = sub(await customerOf(userId));
    fake.subs.set(s.id, s);
    const res = await webhook({
      id: "evt_cs_" + crypto.randomUUID(),
      object: "event",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", object: "checkout.session", subscription: s.id } },
    });
    expect(res.status).toBe(200);
    expect(await status(token)).toMatchObject({ plan: "pro", status: "active" });
  });

  it("ignores duplicate deliveries", async () => {
    const { token, sub: s } = await subscribed();
    const event = subEvent("customer.subscription.updated", s.id);
    await webhook(event);
    fake.subs.set(s.id, { ...s, status: "canceled" });
    const res = await webhook(event);
    expect(await res.json()).toMatchObject({ duplicate: true });
    expect(await status(token)).toMatchObject({ plan: "pro" });
  });

  it("does not let an old subscription ending replace a newer one", async () => {
    const { token, customerId, sub: old } = await subscribed();
    const newer = sub(customerId, { id: "sub_newer" });
    fake.subs.set(newer.id, newer);
    await webhook(subEvent("customer.subscription.created", newer.id));
    fake.subs.set(old.id, { ...old, status: "canceled" });
    await webhook(subEvent("customer.subscription.deleted", old.id));
    expect(await status(token)).toMatchObject({ plan: "pro", status: "active" });
  });

  it("asks Stripe to retry when the subscription can't be fetched", async () => {
    const res = await webhook(subEvent("customer.subscription.updated", "sub_unknown"));
    expect(res.status).toBe(500);
  });

  it("ignores customers it does not know", async () => {
    const s = sub("cus_stranger");
    fake.subs.set(s.id, s);
    expect((await webhook(subEvent("customer.subscription.created", s.id))).status).toBe(200);
  });
});

describe("account deletion", () => {
  it("deletes the Stripe customer first", async () => {
    const { token, customerId } = await subscribed();
    expect((await call("/v1/me", { method: "DELETE", token })).status).toBe(204);
    expect(fake.calls.deleted).toEqual([customerId]);
  });

  it("keeps the account when Stripe fails", async () => {
    const { token } = await subscribed();
    fake.billing.deleteCustomer = async () => {
      throw new Error("Stripe down");
    };
    expect((await call("/v1/me", { method: "DELETE", token })).status).toBe(502);
    expect((await call("/v1/me", { token })).status).toBe(200);
  });

  it("does not call Stripe for users who never checked out", async () => {
    const { token } = await signedUp();
    expect((await call("/v1/me", { method: "DELETE", token })).status).toBe(204);
    expect(fake.calls.deleted).toEqual([]);
  });
});
