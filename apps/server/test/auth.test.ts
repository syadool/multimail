import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Device, Me, Passkey, TokenResponse } from "@multimail/shared";
import { call, desktop, exchange, signIn, signUp } from "./helpers";

describe("passkey sign-up and sign-in", () => {
  it("creates a user and redirects only to the loopback listener", async () => {
    const { tokens, redirect, state } = await signUp("花子");
    const url = new URL(redirect);
    expect(url.origin).toBe("http://127.0.0.1:51234");
    expect(url.pathname).toBe("/callback");
    expect(url.searchParams.get("state")).toBe(state);
    expect(tokens.expiresIn).toBe(900);

    const me = await call("/v1/me", { token: tokens.accessToken });
    expect(((await me.json()) as Me).displayName).toBe("花子");
  });

  it("signs in with an existing passkey as a second device", async () => {
    const { credId } = await signUp();
    const second = await signIn(credId);
    const res = await call("/v1/devices", { token: second.accessToken });
    const { devices } = (await res.json()) as { devices: Device[] };
    expect(devices).toHaveLength(2);
    expect(devices.find((d) => d.current)?.name).toBe("Second PC");
  });

  it("rejects an unverified passkey and an unknown credential", async () => {
    const opts = await call("/v1/auth/passkey/login/options", { method: "POST" });
    const { challengeId } = (await opts.json()) as { challengeId: string };
    const d = await desktop();
    const res = await call("/v1/auth/passkey/login/verify", {
      method: "POST",
      json: { challengeId, response: { id: "nobody", ok: true }, desktop: d.desktop },
    });
    expect(res.status).toBe(401);

    const { credId } = await signUp();
    const opts2 = await call("/v1/auth/passkey/login/options", { method: "POST" });
    const { challengeId: c2 } = (await opts2.json()) as { challengeId: string };
    const bad = await call("/v1/auth/passkey/login/verify", {
      method: "POST",
      json: { challengeId: c2, response: { id: credId, ok: false }, desktop: d.desktop },
    });
    expect(bad.status).toBe(401);
  });

  it("uses each challenge once", async () => {
    const { credId } = await signUp();
    const opts = await call("/v1/auth/passkey/login/options", { method: "POST" });
    const { challengeId } = (await opts.json()) as { challengeId: string };
    const d = await desktop();
    const body = { challengeId, response: { id: credId, ok: true }, desktop: d.desktop };
    expect(
      (await call("/v1/auth/passkey/login/verify", { method: "POST", json: body })).status,
    ).toBe(200);
    expect(
      (await call("/v1/auth/passkey/login/verify", { method: "POST", json: body })).status,
    ).toBe(400);
  });

  it("rejects redirects that are not a loopback port", async () => {
    const opts = await call("/v1/auth/passkey/register/options", {
      method: "POST",
      json: { displayName: "x" },
    });
    const { challengeId } = (await opts.json()) as { challengeId: string };
    const d = await desktop();
    const res = await call("/v1/auth/passkey/register/verify", {
      method: "POST",
      json: { challengeId, response: { id: "c", ok: true }, desktop: { ...d.desktop, port: 80 } },
    });
    expect(res.status).toBe(400);
  });
});

describe("code exchange", () => {
  async function codeFor() {
    const opts = await call("/v1/auth/passkey/register/options", {
      method: "POST",
      json: { displayName: "x" },
    });
    const { challengeId } = (await opts.json()) as { challengeId: string };
    const d = await desktop();
    const v = await call("/v1/auth/passkey/register/verify", {
      method: "POST",
      json: { challengeId, response: { id: crypto.randomUUID(), ok: true }, desktop: d.desktop },
    });
    return { redirect: ((await v.json()) as { redirect: string }).redirect, verifier: d.verifier };
  }

  it("requires the matching PKCE verifier", async () => {
    const { redirect } = await codeFor();
    const { res } = await exchange(redirect, "w".repeat(50));
    expect(res.status).toBe(401);
  });

  it("is single use", async () => {
    const { redirect, verifier } = await codeFor();
    expect((await exchange(redirect, verifier)).res.status).toBe(200);
    expect((await exchange(redirect, verifier)).res.status).toBe(401);
  });

  it("expires", async () => {
    const { redirect, verifier } = await codeFor();
    await env.DB.prepare("UPDATE auth_codes SET expires_at = 0").run();
    expect((await exchange(redirect, verifier)).res.status).toBe(401);
  });
});

describe("refresh tokens", () => {
  const refresh = (refreshToken: string) =>
    call("/v1/auth/refresh", { method: "POST", json: { refreshToken } });

  it("rotates on every use", async () => {
    const { tokens } = await signUp();
    const r1 = await refresh(tokens.refreshToken);
    expect(r1.status).toBe(200);
    const t1 = (await r1.json()) as TokenResponse;
    expect(t1.refreshToken).not.toBe(tokens.refreshToken);
    expect(t1.deviceId).toBe(tokens.deviceId);
    expect((await call("/v1/me", { token: t1.accessToken })).status).toBe(200);
  });

  it("revokes the device when an old token is replayed", async () => {
    const { tokens } = await signUp();
    const t1 = (await (await refresh(tokens.refreshToken)).json()) as TokenResponse;
    expect((await refresh(tokens.refreshToken)).status).toBe(401);
    // The legitimate holder is signed out too.
    expect((await refresh(t1.refreshToken)).status).toBe(401);
    expect((await call("/v1/me", { token: t1.accessToken })).status).toBe(401);
  });

  it("logout ends the session", async () => {
    const { tokens } = await signUp();
    expect(
      (await call("/v1/auth/logout", { method: "POST", token: tokens.accessToken })).status,
    ).toBe(204);
    expect((await call("/v1/me", { token: tokens.accessToken })).status).toBe(401);
    expect((await refresh(tokens.refreshToken)).status).toBe(401);
  });

  it("rejects bad bearer tokens", async () => {
    expect((await call("/v1/me")).status).toBe(401);
    expect((await call("/v1/me", { token: "abc.def.ghi" })).status).toBe(401);
  });
});

describe("devices and passkeys", () => {
  it("revoking another device signs it out", async () => {
    const { tokens, credId } = await signUp();
    const other = await signIn(credId);
    expect(
      (await call(`/v1/devices/${other.deviceId}`, { method: "DELETE", token: tokens.accessToken }))
        .status,
    ).toBe(204);
    expect((await call("/v1/me", { token: other.accessToken })).status).toBe(401);
    expect(
      (await call(`/v1/devices/${other.deviceId}`, { method: "DELETE", token: tokens.accessToken }))
        .status,
    ).toBe(404);
  });

  it("cannot touch another user's device", async () => {
    const a = await signUp("A");
    const b = await signUp("B");
    const res = await call(`/v1/devices/${b.tokens.deviceId}`, {
      method: "DELETE",
      token: a.tokens.accessToken,
    });
    expect(res.status).toBe(404);
  });

  it("adds a passkey through a link token and keeps at least one", async () => {
    const { tokens, credId } = await signUp();
    const link = await call("/v1/passkeys/link", { method: "POST", token: tokens.accessToken });
    const { url } = (await link.json()) as { url: string };
    const u = new URL(url);
    expect(u.pathname).toBe("/auth/");
    expect(u.searchParams.get("mode")).toBe("add");
    const linkToken = u.hash.replace("#token=", "");

    const opts = await call("/v1/auth/passkey/add/options", {
      method: "POST",
      json: { linkToken },
    });
    expect(opts.status).toBe(200);
    const { challengeId } = (await opts.json()) as { challengeId: string };
    // The link token is single use.
    expect(
      (await call("/v1/auth/passkey/add/options", { method: "POST", json: { linkToken } })).status,
    ).toBe(400);

    const added = await call("/v1/auth/passkey/add/verify", {
      method: "POST",
      json: { challengeId, response: { id: "second-key", ok: true }, name: "iPhone" },
    });
    expect(added.status).toBe(200);

    const list = await call("/v1/passkeys", { token: tokens.accessToken });
    const { passkeys } = (await list.json()) as { passkeys: Passkey[] };
    expect(passkeys.map((p) => p.name).sort()).toEqual(["Mac", "iPhone"]);

    // The new passkey signs in.
    expect((await signIn("second-key")).accessToken).toBeTruthy();

    const del = (id: string) =>
      call(`/v1/passkeys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        token: tokens.accessToken,
      });
    expect((await del(credId)).status).toBe(204);
    expect((await del("second-key")).status).toBe(409);
    expect((await del("missing")).status).toBe(404);
  });

  it("updates the profile and deletes the account", async () => {
    const { tokens } = await signUp();
    await call("/v1/me", {
      method: "PATCH",
      token: tokens.accessToken,
      json: { displayName: "New", locale: "en" },
    });
    const me = (await (await call("/v1/me", { token: tokens.accessToken })).json()) as Me;
    expect(me).toMatchObject({ displayName: "New", locale: "en" });
    expect((await call("/v1/me", { method: "DELETE", token: tokens.accessToken })).status).toBe(
      204,
    );
    expect((await call("/v1/me", { token: tokens.accessToken })).status).toBe(401);
  });
});
