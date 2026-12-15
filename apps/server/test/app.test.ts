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

  it("returns JSON 404s", async () => {
    const res = await call("/nope");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});
