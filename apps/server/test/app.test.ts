import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import type { Env } from "../src/env";

const env = { APP_VERSION: "test" } as Env;

describe("server", () => {
  it("GET /health", async () => {
    const res = await app.request("/health", {}, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "test" });
  });

  it("validates AI request bodies", async () => {
    const res = await app.request(
      "/v1/ai/summarize",
      {
        method: "POST",
        body: JSON.stringify({ locale: "xx" }),
        headers: { "Content-Type": "application/json" },
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
  });

  it("returns 501 for valid but unimplemented AI calls", async () => {
    const body = {
      locale: "ja",
      thread: [
        {
          from: { email: "a@example.com" },
          date: "2026-12-01T09:00:00+09:00",
          subject: "s",
          bodyText: "b",
        },
      ],
    };
    const res = await app.request(
      "/v1/ai/summarize",
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
      env,
    );
    expect(res.status).toBe(501);
  });

  it("returns a JSON 404", async () => {
    const res = await app.request("/nope", {}, env);
    expect(res.status).toBe(404);
  });
});
