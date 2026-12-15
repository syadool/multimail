import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import { locale, t } from "./i18n";
import "./style.css";

type Desktop = { port: number; state: string; codeChallenge: string };

const app = document.getElementById("app")!;
document.documentElement.lang = locale;

const params = new URLSearchParams(location.search);
const mode = params.get("mode") === "add" ? "add" : "login";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

const status = el("p", { className: "status", role: "status" });
function setStatus(text: string, kind: "info" | "error" | "ok" = "info") {
  status.textContent = text;
  status.dataset.kind = kind;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw Object.assign(new Error(err?.error?.message ?? res.statusText), { status: res.status });
  }
  return (await res.json()) as T;
}

/** A short label for the new passkey, from the platform. */
function passkeyName(): string {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return "iPhone / iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  if (/Linux/.test(ua)) return "Linux";
  return "Passkey";
}

function explain(e: unknown) {
  const name = (e as { name?: string }).name;
  if (name === "NotAllowedError" || name === "AbortError") return setStatus(t.cancelled, "error");
  if ((e as { status?: number }).status === 400) return setStatus(t.expired, "error");
  console.error(e);
  setStatus(t.failed, "error");
}

function desktopParams(): Desktop | null {
  const port = Number(params.get("port"));
  const state = params.get("state");
  const codeChallenge = params.get("code_challenge");
  if (!Number.isInteger(port) || !state || !codeChallenge) return null;
  return { port, state, codeChallenge };
}

/** Runs one ceremony with the buttons disabled. */
async function busy(buttons: HTMLButtonElement[], work: () => Promise<void>) {
  buttons.forEach((b) => (b.disabled = true));
  setStatus(t.working);
  try {
    await work();
  } catch (e) {
    explain(e);
    buttons.forEach((b) => (b.disabled = false));
  }
}

function renderLogin(desktop: Desktop) {
  const signIn = el("button", { className: "primary", type: "button", textContent: t.signIn });
  const name = el("input", { id: "name", autocomplete: "name", maxLength: 100 });
  const create = el("button", { className: "secondary", type: "button", textContent: t.create });
  const buttons = [signIn, create];

  signIn.onclick = () =>
    busy(buttons, async () => {
      const { challengeId, options } = await post<{ challengeId: string; options: never }>(
        "/v1/auth/passkey/login/options",
        {},
      );
      const response = await startAuthentication({ optionsJSON: options });
      const { redirect } = await post<{ redirect: string }>("/v1/auth/passkey/login/verify", {
        challengeId,
        response,
        desktop,
      });
      setStatus(t.redirecting, "ok");
      location.assign(redirect);
    });

  create.onclick = () => {
    const displayName = name.value.trim();
    if (!displayName) {
      setStatus(t.nameRequired, "error");
      name.focus();
      return;
    }
    void busy(buttons, async () => {
      const { challengeId, options } = await post<{ challengeId: string; options: never }>(
        "/v1/auth/passkey/register/options",
        { displayName },
      );
      const response = await startRegistration({ optionsJSON: options });
      const { redirect } = await post<{ redirect: string }>("/v1/auth/passkey/register/verify", {
        challengeId,
        response,
        desktop,
        name: passkeyName(),
        locale,
      });
      setStatus(t.redirecting, "ok");
      location.assign(redirect);
    });
  };

  app.append(
    el("h1", { textContent: t.title }),
    signIn,
    el("hr"),
    el("h2", { textContent: t.newHere }),
    el("label", { htmlFor: "name", textContent: t.displayName }),
    name,
    el("p", { className: "hint", textContent: t.displayNameHint }),
    create,
    status,
    el("p", { className: "hint", textContent: t.privacy }),
  );
}

function renderAdd(linkToken: string) {
  const add = el("button", { className: "primary", type: "button", textContent: t.add });
  add.onclick = () =>
    busy([add], async () => {
      const { challengeId, options } = await post<{ challengeId: string; options: never }>(
        "/v1/auth/passkey/add/options",
        { linkToken },
      );
      const response = await startRegistration({ optionsJSON: options });
      await post("/v1/auth/passkey/add/verify", { challengeId, response, name: passkeyName() });
      add.remove();
      setStatus(t.added, "ok");
    });
  app.append(
    el("h1", { textContent: t.addTitle }),
    el("p", { textContent: t.addLead }),
    add,
    status,
  );
}

function main() {
  app.append(el("div", { className: "brand", textContent: "multimail" }));
  if (!browserSupportsWebAuthn()) {
    app.append(el("p", { className: "status", textContent: t.unsupported }));
    return;
  }
  if (mode === "add") {
    const token = new URLSearchParams(location.hash.slice(1)).get("token");
    // Drop the token from the address bar and history.
    history.replaceState(null, "", location.pathname + location.search);
    if (!token) return void app.append(el("p", { textContent: t.openFromApp }));
    return renderAdd(token);
  }
  const desktop = desktopParams();
  if (!desktop) return void app.append(el("p", { textContent: t.openFromApp }));
  renderLogin(desktop);
}

main();
