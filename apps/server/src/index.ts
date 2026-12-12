import { Hono } from "hono";
import { cors } from "hono/cors";
import type { HealthResponse } from "@multimail/shared";
import type { AppBindings } from "./env";
import { apiError } from "./errors";
import { requireAuth } from "./auth";
import { simplePasskeys, type Passkeys } from "./webauthn";
import { ai } from "./routes/ai";
import { auth } from "./routes/auth";
import { account } from "./routes/account";
import { sync } from "./routes/sync";

/** Builds the app; tests pass a fake WebAuthn implementation. */
export function createApp(passkeys: Passkeys = simplePasskeys) {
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
  ]) {
    app.use(path, requireAuth);
  }
  app.use("/v1/devices", requireAuth);
  app.use("/v1/passkeys", requireAuth);
  app.route("/v1", account);
  app.route("/v1/sync", sync);
  app.route("/v1/ai", ai);

  app.notFound((c) => apiError(c, 404, "not_found", "Not found"));
  app.onError((err, c) => {
    console.error(err);
    return apiError(c, 500, "internal", "Internal server error");
  });
  return app;
}

export const app = createApp();
export default app;
