// Real-browser check of the passkey sign-in page against `wrangler dev`
// (http://localhost:8787), using Chromium's virtual authenticator.
// Run: node apps/server/e2e/passkey.cjs [screenshot-dir]   (needs playwright)
const { chromium } = require("playwright");
const http = require("node:http");
const crypto = require("node:crypto");
(async () => {
  const BASE = "http://localhost:8787";
  const shots = process.argv[2]; // optional screenshot directory
  const b64url = (b) => b.toString("base64url");

  // Loopback listener standing in for the desktop app.
  function listen() {
    return new Promise((resolve) => {
      let got;
      const waiter = new Promise((r) => (got = r));
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        res.end("ok");
        got(u);
        srv.close();
      });
      srv.listen(0, "127.0.0.1", () => resolve({ port: srv.address().port, waiter }));
    });
  }

  async function flow(page, kind) {
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const { port, waiter } = await listen();
    await page.goto(`${BASE}/auth/?port=${port}&state=${state}&code_challenge=${challenge}`);
    if (kind === "register") {
      if (shots) await page.screenshot({ path: `${shots}/signin-page.png` });
      await page.fill("#name", "テスト太郎");
      await page.click("button.secondary");
    } else {
      await page.click("button.primary");
    }
    const cb = await waiter;
    if (cb.searchParams.get("state") !== state) throw new Error("state mismatch");
    const res = await fetch(`${BASE}/v1/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: cb.searchParams.get("code"),
        codeVerifier: verifier,
        deviceName: `e2e-${kind}`,
      }),
    });
    if (!res.ok) throw new Error(`token ${res.status} ${await res.text()}`);
    return res.json();
  }

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: "ja-JP", deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on("console", (m) => m.type() === "error" && console.log("console:", m.text()));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  const t1 = await flow(page, "register");
  console.log("registered, device", t1.deviceId);
  const t2 = await flow(page, "login");
  console.log("signed in, device", t2.deviceId);

  const auth = { Authorization: `Bearer ${t2.accessToken}` };
  const devices = await (await fetch(`${BASE}/v1/devices`, { headers: auth })).json();
  console.log("devices:", devices.devices.map((d) => d.name).join(", "));

  // Add a second passkey via a link (with a second authenticator so it is a distinct credential).
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "usb",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const { url } = await (
    await fetch(`${BASE}/v1/passkeys/link`, { method: "POST", headers: auth })
  ).json();
  await page.goto(url);
  if (page.url().includes("token=")) throw new Error("token left in URL");
  await page.click("button.primary");
  await page.waitForSelector('.status[data-kind="ok"]');
  if (shots) await page.screenshot({ path: `${shots}/passkey-added.png` });
  const keys = await (await fetch(`${BASE}/v1/passkeys`, { headers: auth })).json();
  console.log("passkeys:", keys.passkeys.length);
  await browser.close();
  if (keys.passkeys.length !== 2 || devices.devices.length !== 2) process.exit(1);
  console.log("E2E OK");
  // Fresh refresh tokens for the desktop integration test (tests/cloud_server.rs).
  if (process.env.PRINT_TOKENS) console.log(`RT_A=${t1.refreshToken}\nRT_B=${t2.refreshToken}`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
