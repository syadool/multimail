import Stripe from "stripe";
import type { BillingInterval, Price, SubscriptionStatus } from "@multimail/shared";

/** The parts of a Stripe subscription the server stores. Times are epoch ms. */
export interface SubscriptionSnapshot {
  id: string;
  customerId: string;
  status: SubscriptionStatus;
  interval: BillingInterval | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  trialEnd: number | null;
}

export interface CheckoutParams {
  customerId: string;
  userId: string;
  priceId: string;
  /** Free days before the first charge; null for no trial. */
  trialDays: number | null;
  successUrl: string;
  cancelUrl: string;
}

/** What the billing routes need from Stripe; tests pass a fake. */
export interface Billing {
  createCustomer(userId: string): Promise<string>;
  /** Deletes the customer, which also cancels its subscriptions at once. */
  deleteCustomer(customerId: string): Promise<void>;
  createCheckout(params: CheckoutParams): Promise<string>;
  createPortal(customerId: string, returnUrl: string): Promise<string>;
  getSubscription(id: string): Promise<SubscriptionSnapshot>;
  getPrice(id: string): Promise<Price>;
}

/** Minimal view of a verified webhook event. */
export interface WebhookEvent {
  id: string;
  type: string;
  /** The subscription the event is about, when there is one. */
  subscriptionId: string | null;
}

const STATUSES = new Set<string>([
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "paused",
]);

const ms = (s: number | null | undefined) => (s == null ? null : s * 1000);
const idOf = (v: string | { id: string } | null | undefined) =>
  v == null ? null : typeof v === "string" ? v : v.id;

export function snapshot(sub: Stripe.Subscription): SubscriptionSnapshot {
  // Since API version 2025-03-31 the billing period lives on the subscription items.
  const item = sub.items.data[0];
  const interval: string | undefined = item?.price.recurring?.interval;
  return {
    id: sub.id,
    customerId: idOf(sub.customer)!,
    status: STATUSES.has(sub.status) ? (sub.status as SubscriptionStatus) : "incomplete",
    interval: interval === "month" || interval === "year" ? interval : null,
    currentPeriodEnd: ms(item?.current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end || sub.cancel_at != null,
    trialEnd: sub.status === "trialing" ? ms(sub.trial_end) : null,
  };
}

/** Billing backed by the Stripe API, using fetch so it runs on Workers. */
export function stripeBilling(secretKey: string, fetchFn?: typeof fetch): Billing {
  const stripe = new Stripe(secretKey, {
    httpClient: Stripe.createFetchHttpClient(fetchFn),
    maxNetworkRetries: 2,
  });
  return {
    async createCustomer(userId) {
      // No email or name: Checkout collects what Stripe needs for receipts.
      const c = await stripe.customers.create({ metadata: { user_id: userId } });
      return c.id;
    },
    async deleteCustomer(customerId) {
      try {
        await stripe.customers.del(customerId);
      } catch (err) {
        if (err instanceof Stripe.errors.StripeInvalidRequestError && err.statusCode === 404) {
          return; // already gone
        }
        throw err;
      }
    },
    async createCheckout(p) {
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: p.customerId,
        client_reference_id: p.userId,
        line_items: [{ price: p.priceId, quantity: 1 }],
        subscription_data: {
          metadata: { user_id: p.userId },
          ...(p.trialDays ? { trial_period_days: p.trialDays } : {}),
        },
        locale: "auto",
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
      });
      if (!session.url) throw new Error("Checkout session has no URL");
      return session.url;
    },
    async createPortal(customerId, returnUrl) {
      const s = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
      return s.url;
    },
    async getSubscription(id) {
      return snapshot(await stripe.subscriptions.retrieve(id));
    },
    async getPrice(id) {
      const p = await stripe.prices.retrieve(id);
      return { amount: p.unit_amount ?? 0, currency: p.currency };
    },
  };
}

/**
 * Verifies a webhook's `Stripe-Signature` against the endpoint secret. Returns null when
 * the signature or payload is not valid.
 */
export async function verifyWebhook(
  payload: string,
  signature: string,
  secret: string,
): Promise<WebhookEvent | null> {
  let event: Stripe.Event;
  try {
    event = await Stripe.webhooks.constructEventAsync(
      payload,
      signature,
      secret,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return null;
  }
  const obj = event.data.object as { object?: string; id?: string; subscription?: unknown };
  let subscriptionId: string | null = null;
  if (obj.object === "subscription") subscriptionId = obj.id ?? null;
  else if (obj.object === "checkout.session") {
    subscriptionId = idOf(obj.subscription as string | { id: string } | null);
  }
  return { id: event.id, type: event.type, subscriptionId };
}
