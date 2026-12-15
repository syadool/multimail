import { env } from "cloudflare:test";
import type { TokenResponse } from "@multimail/shared";
import { createApp } from "../src/index";
import { b64url, sha256 } from "../src/crypto";
import type { Passkeys } from "../src/webauthn";
import type { AiModel } from "../src/claude";
import type { Billing, CheckoutParams, SubscriptionSnapshot } from "../src/stripe";

/** Authenticator stand-in: a response `{ id, ok: true }` verifies; anything else fails. */
export const fakePasskeys: Passkeys = {
  async registrationOptions(_rp, user) {
    const challenge = crypto.randomUUID();
    return { options: { challenge, user: { id: user.id, name: user.displayName } }, challenge };
  },
  async verifyRegistration(_rp, response) {
    const r = response as { id?: string; ok?: boolean };
    return r.ok && r.id ? { id: r.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0 } : null;
  },
  async authenticationOptions() {
    const challenge = crypto.randomUUID();
    return { options: { challenge }, challenge };
  },
  async verifyAuthentication(_rp, response, _challenge, cred) {
    const r = response as { ok?: boolean };
    return r.ok ? { newCounter: cred.counter + 1 } : null;
  },
};

/** The AI model the app uses in tests; tests replace its methods. Null means "not configured". */
export const aiStub: { model: AiModel | null } = { model: null };

/** In-memory Stripe stand-in: subscriptions are set by the test, calls are recorded. */
export function fakeBilling() {
  const subs = new Map<string, SubscriptionSnapshot>();
  const calls = {
    customers: [] as string[],
    deleted: [] as string[],
    checkouts: [] as CheckoutParams[],
    portals: [] as { customerId: string; returnUrl: string }[],
  };
  let n = 0;
  const billing: Billing = {
    async createCustomer() {
      const id = `cus_${++n}_${crypto.randomUUID().slice(0, 8)}`;
      calls.customers.push(id);
      return id;
    },
    async deleteCustomer(id) {
      calls.deleted.push(id);
    },
    async createCheckout(p) {
      calls.checkouts.push(p);
      return `https://checkout.stripe.com/c/pay/cs_test_${calls.checkouts.length}`;
    },
    async createPortal(customerId, returnUrl) {
      calls.portals.push({ customerId, returnUrl });
      return "https://billing.stripe.com/p/session/test_1";
    },
    async getSubscription(id) {
      const s = subs.get(id);
      if (!s) throw new Error(`No such subscription: ${id}`);
      return s;
    },
    async getPrice(id) {
      return { amount: id === "price_year" ? 5000 : 500, currency: "jpy" };
    },
  };
  return { billing, subs, calls };
}

/** The billing the app uses in tests; null means "Stripe not configured". */
export const billingStub: { billing: Billing | null } = { billing: null };

export const app = createApp(
  fakePasskeys,
  () => aiStub.model,
  () => billingStub.billing,
);

export function call(path: string, init: RequestInit & { json?: unknown; token?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
  return app.request(
    path,
    {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    },
    env,
  );
}

export async function desktop() {
  const verifier = "v".repeat(20) + crypto.randomUUID().replace(/-/g, "");
  return {
    verifier,
    desktop: {
      port: 51234,
      state: "state-" + crypto.randomUUID().slice(0, 12),
      codeChallenge: b64url(await sha256(verifier)),
    },
  };
}

/** Follows the browser redirect and exchanges the code like the desktop app does. */
export async function exchange(redirect: string, verifier: string, deviceName = "Test Mac") {
  const code = new URL(redirect).searchParams.get("code")!;
  const res = await call("/v1/auth/token", {
    method: "POST",
    json: { code, codeVerifier: verifier, deviceName },
  });
  return { res, code };
}

export async function signUp(displayName = "Taro", credId = crypto.randomUUID()) {
  const opts = await call("/v1/auth/passkey/register/options", {
    method: "POST",
    json: { displayName },
  });
  const { challengeId } = (await opts.json()) as { challengeId: string };
  const d = await desktop();
  const verify = await call("/v1/auth/passkey/register/verify", {
    method: "POST",
    json: { challengeId, response: { id: credId, ok: true }, desktop: d.desktop, name: "Mac" },
  });
  const { redirect } = (await verify.json()) as { redirect: string };
  const { res } = await exchange(redirect, d.verifier);
  return { tokens: (await res.json()) as TokenResponse, credId, redirect, state: d.desktop.state };
}

export async function signIn(credId: string, deviceName = "Second PC") {
  const opts = await call("/v1/auth/passkey/login/options", { method: "POST" });
  const { challengeId } = (await opts.json()) as { challengeId: string };
  const d = await desktop();
  const verify = await call("/v1/auth/passkey/login/verify", {
    method: "POST",
    json: { challengeId, response: { id: credId, ok: true }, desktop: d.desktop },
  });
  const { redirect } = (await verify.json()) as { redirect: string };
  const { res } = await exchange(redirect, d.verifier, deviceName);
  return (await res.json()) as TokenResponse;
}
