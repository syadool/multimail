import { Hono } from "hono";
import { cors } from "hono/cors";
import type { HealthResponse } from "@multimail/shared";
import type { AppBindings, Env } from "./env";
import { apiError } from "./errors";
import { requireAuth } from "./auth";
import Anthropic from "@anthropic-ai/sdk";
import { simplePasskeys, type Passkeys } from "./webauthn";
import { claudeAi, type AiModel } from "./claude";
import { ai } from "./routes/ai";
import { auth } from "./routes/auth";
import { account } from "./routes/account";
import { sync } from "./routes/sync";
import { billing } from "./routes/billing";
import { stripeBilling, type Billing } from "./stripe";

/** Claude when an API key is configured; otherwise the AI routes answer 501. */
const defaultAi = (env: Env) =>
  env.ANTHROPIC_API_KEY ? claudeAi(new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })) : null;

/** Stripe when a secret key is configured; otherwise upgrading answers 501. */
const defaultBilling = (env: Env) =>
  env.STRIPE_SECRET_KEY ? stripeBilling(env.STRIPE_SECRET_KEY) : null;

/** Builds the app; tests pass fake WebAuthn, AI and billing implementations. */
export function createApp(
  passkeys: Passkeys = simplePasskeys,
  aiFor: (env: Env) => AiModel | null = defaultAi,
  billingFor: (env: Env) => Billing | null = defaultBilling,
) {
  const app = new Hono<AppBindings>();

  // Tauri webviews use these origins; dev server for `vite`. The sign-in page is same-origin.
  app.use(
    "/v1/*",
    cors({
      origin: ["tauri://localhost", "http://tauri.localhost", "http://localhost:1420"],
      allowHeaders: ["Content-Type", "Authorization"],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  );
  app.use("*", async (c, next) => {
    c.set("passkeys", passkeys);
    c.set("ai", aiFor(c.env));
    c.set("billing", billingFor(c.env));
    await next();
  });

  app.get("/health", (c) => {
    const body: HealthResponse = { status: "ok", version: c.env.APP_VERSION };
    return c.json(body);
  });

  app.route("/v1/auth", auth);
  for (const path of [
    "/v1/me",
    "/v1/me/*",
    "/v1/devices/*",
    "/v1/passkeys/*",
    "/v1/sync/*",
    "/v1/ai/*",
    // Not the webhook: Stripe authenticates it with a signature.
    "/v1/billing",
    "/v1/billing/checkout",
    "/v1/billing/portal",
  ]) {
    app.use(path, requireAuth);
  }
  app.use("/v1/devices", requireAuth);
  app.use("/v1/passkeys", requireAuth);
  app.route("/v1", account);
  app.route("/v1/sync", sync);
  app.route("/v1/ai", ai);
  app.route("/v1/billing", billing);

  app.notFound((c) => apiError(c, 404, "not_found", "Not found"));
  app.onError((err, c) => {
    console.error(err);
    return apiError(c, 500, "internal", "Internal server error");
  });
  return app;
}

export const app = createApp();
export default app;
