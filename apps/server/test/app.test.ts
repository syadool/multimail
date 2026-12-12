import { describe, expect, it } from "vitest";
import { call, signUp } from "./helpers";

describe("server", () => {
  it("GET /health", async () => {
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
  });

  it("AI routes need a signed-in user", async () => {
    const res = await call("/v1/ai/summarize", { method: "POST", json: {} });
    expect(res.status).toBe(401);
  });

  it("validates AI request bodies", async () => {
    const { tokens } = await signUp();
    const res = await call("/v1/ai/summarize", {
      method: "POST",
      json: { locale: "xx" },
      token: tokens.accessToken,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
  });

  it("returns 501 for valid but unimplemented AI calls", async () => {
    const { tokens } = await signUp();
    const res = await call("/v1/ai/summarize", {
      method: "POST",
      token: tokens.accessToken,
      json: {
        locale: "ja",
        thread: [
          {
            from: { email: "a@example.com" },
            date: "2026-12-01T09:00:00+09:00",
            subject: "s",
            bodyText: "b",
          },
        ],
      },
    });
    expect(res.status).toBe(501);
  });

  it("returns JSON 404s", async () => {
    const res = await call("/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});
