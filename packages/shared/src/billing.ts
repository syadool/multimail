import { z } from "zod";
import { Plan } from "./ai";

export const BillingInterval = z.enum(["month", "year"]);
export type BillingInterval = z.infer<typeof BillingInterval>;

/** Stripe's subscription status, or `none` before the first subscription. */
export const SubscriptionStatus = z.enum([
  "none",
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "paused",
]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatus>;

/** Statuses that give Pro. `past_due` keeps Pro while Stripe retries the card. */
export const PRO_STATUSES: readonly SubscriptionStatus[] = ["trialing", "active", "past_due"];

/** Amount in the currency's smallest unit (yen has no decimals). */
export const Price = z.object({ amount: z.number(), currency: z.string() });
export type Price = z.infer<typeof Price>;

export const BillingStatus = z.object({
  /** False when the server has no Stripe configuration: upgrading is not possible. */
  available: z.boolean(),
  plan: Plan,
  status: SubscriptionStatus,
  interval: BillingInterval.nullable(),
  /** Epoch ms of the next renewal (or of the end, when cancelling). */
  currentPeriodEnd: z.number().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** Epoch ms the trial ends, while trialing. */
  trialEnd: z.number().nullable(),
  /** Whether a checkout now would start with the free trial. */
  trialAvailable: z.boolean(),
  trialDays: z.number().int(),
  /** AI calls per day on each plan. */
  limits: z.object({ free: z.number().int(), pro: z.number().int() }),
  prices: z.object({ month: Price.nullable(), year: Price.nullable() }),
});
export type BillingStatus = z.infer<typeof BillingStatus>;

export const CheckoutRequest = z.object({ interval: BillingInterval });
export type CheckoutRequest = z.infer<typeof CheckoutRequest>;

/** A Stripe-hosted page (Checkout or the Customer Portal) to open in the browser. */
export const BillingLink = z.object({ url: z.string().url() });
export type BillingLink = z.infer<typeof BillingLink>;
