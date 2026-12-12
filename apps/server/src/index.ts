import { Hono } from "hono";
import { cors } from "hono/cors";
import type { HealthResponse } from "@multimail/shared";
import type { AppBindings } from "./env";
import { apiError } from "./errors";
import { ai } from "./routes/ai";

export const app = new Hono<AppBindings>();

// Tauri webviews use these origins; dev server for `vite`.
app.use(
  "*",
  cors({
    origin: ["tauri://localhost", "http://tauri.localhost", "http://localhost:1420"],
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  }),
);

app.get("/health", (c) => {
  const body: HealthResponse = { status: "ok", version: c.env.APP_VERSION };
  return c.json(body);
});

app.route("/v1/ai", ai);

app.notFound((c) => apiError(c, 404, "bad_request", "Not found"));
app.onError((err, c) => {
  console.error(err);
  return apiError(c, 500, "internal", "Internal server error");
});

export default app;
