import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import { stripeBilling, verifyWebhook } from "../src/stripe";

/** Records Stripe API requests and answers each with the given JSON. */
function fakeStripe(reply: (url: URL, body: URLSearchParams) => object) {
  const requests: { method: string; url: URL; body: URLSearchParams }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    requests.push({ method: init?.method ?? "GET", url, body });
    return new Response(JSON.stringify(reply(url, body)), {
      status: 200,
      headers: { "Content-Type": "application/json", "Request-Id": "req_test" },
    });
  }) as typeof fetch;
  return { billing: stripeBilling("sk_test_123", fetchFn), requests };
}

const subscription = {
  id: "sub_1",
  object: "subscription",
  customer: "cus_1",
  status: "trialing",
  cancel_at_period_end: false,
  cancel_at: null,
  trial_end: 1_800_000_000,
  items: {
    object: "list",
    data: [
      {
        id: "si_1",
        object: "subscription_item",
        current_period_end: 1_800_000_000,
        price: { id: "price_year", object: "price", recurring: { interval: "year" } },
      },
    ],
  },
};

describe("Stripe billing client", () => {
  it("creates a subscription checkout with the trial and metadata", async () => {
    const { billing, requests } = fakeStripe(() => ({
      id: "cs_1",
      object: "checkout.session",
      url: "https://checkout.stripe.com/c/pay/cs_1",
    }));
    const url = await billing.createCheckout({
      customerId: "cus_1",
      userId: "user_1",
      priceId: "price_month",
      trialDays: 14,
      successUrl: "https://example.com/billing/done/",
      cancelUrl: "https://example.com/billing/cancel/",
    });
    expect(url).toBe("https://checkout.stripe.com/c/pay/cs_1");
    const { method, url: endpoint, body } = requests[0]!;
    expect(method).toBe("POST");
    expect(endpoint.pathname).toBe("/v1/checkout/sessions");
    expect(Object.fromEntries(body)).toMatchObject({
      mode: "subscription",
      customer: "cus_1",
      client_reference_id: "user_1",
      "line_items[0][price]": "price_month",
      "line_items[0][quantity]": "1",
      "subscription_data[metadata][user_id]": "user_1",
      "subscription_data[trial_period_days]": "14",
      success_url: "https://example.com/billing/done/",
      cancel_url: "https://example.com/billing/cancel/",
    });
  });

  it("leaves the trial out when there is none", async () => {
    const { billing, requests } = fakeStripe(() => ({
      id: "cs_2",
      url: "https://checkout.stripe.com/x",
    }));
    await billing.createCheckout({
      customerId: "cus_1",
      userId: "user_1",
      priceId: "price_year",
      trialDays: null,
      successUrl: "https://example.com/d/",
      cancelUrl: "https://example.com/c/",
    });
    expect(requests[0]!.body.has("subscription_data[trial_period_days]")).toBe(false);
  });

  it("creates customers without personal data", async () => {
    const { billing, requests } = fakeStripe(() => ({ id: "cus_9", object: "customer" }));
    expect(await billing.createCustomer("user_1")).toBe("cus_9");
    expect(Object.fromEntries(requests[0]!.body)).toEqual({ "metadata[user_id]": "user_1" });
  });

  it("reads the period and interval from the subscription item", async () => {
    const { billing, requests } = fakeStripe(() => subscription);
    expect(await billing.getSubscription("sub_1")).toEqual({
      id: "sub_1",
      customerId: "cus_1",
      status: "trialing",
      interval: "year",
      currentPeriodEnd: 1_800_000_000_000,
      cancelAtPeriodEnd: false,
      trialEnd: 1_800_000_000_000,
    });
    expect(requests[0]!.url.pathname).toBe("/v1/subscriptions/sub_1");
  });

  it("treats a scheduled cancellation as cancelling", async () => {
    const { billing } = fakeStripe(() => ({
      ...subscription,
      status: "active",
      cancel_at: 1_800_000_000,
    }));
    expect(await billing.getSubscription("sub_1")).toMatchObject({
      cancelAtPeriodEnd: true,
      trialEnd: null,
    });
  });
});

describe("verifyWebhook", () => {
  const secret = "whsec_unit";
  const sign = (payload: string, s = secret) =>
    Stripe.webhooks.generateTestHeaderStringAsync({
      payload,
      secret: s,
      cryptoProvider: Stripe.createSubtleCryptoProvider(),
    });

  it("extracts the subscription from subscription and checkout events", async () => {
    const subEvent = JSON.stringify({
      id: "evt_1",
      type: "customer.subscription.updated",
      data: { object: { id: "sub_1", object: "subscription" } },
    });
    expect(await verifyWebhook(subEvent, await sign(subEvent), secret)).toEqual({
      id: "evt_1",
      type: "customer.subscription.updated",
      subscriptionId: "sub_1",
    });
    const csEvent = JSON.stringify({
      id: "evt_2",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", object: "checkout.session", subscription: "sub_2" } },
    });
    expect((await verifyWebhook(csEvent, await sign(csEvent), secret))?.subscriptionId).toBe(
      "sub_2",
    );
  });

  it("rejects tampered payloads and wrong secrets", async () => {
    const payload = JSON.stringify({ id: "evt_3", type: "x", data: { object: {} } });
    const header = await sign(payload);
    expect(await verifyWebhook(payload.replace("evt_3", "evt_4"), header, secret)).toBeNull();
    expect(await verifyWebhook(payload, await sign(payload, "whsec_other"), secret)).toBeNull();
    expect(await verifyWebhook(payload, "t=1,v1=00", secret)).toBeNull();
  });
});
