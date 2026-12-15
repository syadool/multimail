import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "./i18n";
import { App } from "./App";
import { Root } from "./Root";
import { mockNeedsAuth, resetMock } from "./lib/mockBackend";
import { api } from "./lib/api";

function renderApp() {
  return render(
    <Root>
      <App />
    </Root>,
  );
}

beforeEach(async () => {
  resetMock();
  localStorage.clear();
  await i18n.changeLanguage("ja");
});
afterEach(cleanup);

async function openSettings() {
  fireEvent.click(await screen.findByRole("button", { name: "サインインして同期" }));
  return screen.findByRole("dialog", { name: "設定" });
}

describe("multimail account", () => {
  it("signs in with a passkey and manages passkeys and devices", async () => {
    renderApp();
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole("button", { name: /パスキーでサインイン/ }));

    // Signed in: profile, passkeys and devices appear.
    expect(await within(dialog).findByDisplayValue("山田 太郎")).toBeTruthy();
    const passkeys = await within(dialog).findByRole("region", { name: "パスキー" });
    expect(await within(passkeys).findByText("Mac")).toBeTruthy();
    // The only passkey cannot be removed.
    expect(
      (within(passkeys).getByRole("button", { name: "削除" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    const devices = within(dialog).getByRole("region", { name: "サインイン中の端末" });
    expect(await within(devices).findByText("この端末")).toBeTruthy();
    window.confirm = () => true;
    fireEvent.click(within(devices).getByRole("button", { name: "サインアウトさせる" }));
    await waitFor(() => expect(within(devices).queryByText(/office-pc/)).toBeNull());

    // Sidebar shows the user.
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    expect(await screen.findByText("山田 太郎", { selector: ".cloud-name" })).toBeTruthy();
    expect(screen.getByText(/同期済み/)).toBeTruthy();
  });

  it("signs out", async () => {
    await api.cloudSignIn();
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "設定" }));
    const dialog = await screen.findByRole("dialog", { name: "設定" });
    fireEvent.click(await within(dialog).findByRole("button", { name: "サインアウト" }));
    expect(
      await within(dialog).findByRole("button", { name: /パスキーでサインイン/ }),
    ).toBeTruthy();
  });

  it("saves language and image settings through sync", async () => {
    renderApp();
    const dialog = await openSettings();
    fireEvent.click(within(dialog).getByRole("tab", { name: "一般" }));
    fireEvent.click(within(dialog).getByLabelText("外部画像を常に表示する"));
    fireEvent.change(within(dialog).getByLabelText("言語"), { target: { value: "en" } });
    await waitFor(async () =>
      expect(await api.getSettings()).toEqual({ locale: "en", alwaysLoadImages: true }),
    );
    expect(await screen.findByRole("button", { name: /Unified Inbox/ })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));

    // Remote images now load without the banner.
    fireEvent.click(await screen.findByText("This week in Rust and TypeScript"));
    await screen.findByTitle("message");
    expect(screen.queryByText(/blocked remote images/i)).toBeNull();
  });

  it("applies settings that arrive from another device", async () => {
    await api.updateSettings({ locale: "en" });
    renderApp();
    expect(await screen.findByRole("button", { name: /Unified Inbox/ })).toBeTruthy();
  });
});

describe("drafts", () => {
  it("autosaves, lists, reopens and discards a draft", async () => {
    renderApp();
    const compose = await screen.findByRole("button", { name: "新規作成" });
    await waitFor(() => expect((compose as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(compose);
    const form = await screen.findByRole("form");
    fireEvent.change(within(form).getByLabelText("件名"), { target: { value: "見積もりの件" } });
    fireEvent.change(within(form).getByLabelText("本文"), { target: { value: "途中まで" } });
    expect(
      await within(form).findByText("下書きを保存しました", {}, { timeout: 3000 }),
    ).toBeTruthy();

    fireEvent.click(within(form).getByRole("button", { name: "閉じる" }));
    const draftsNav = await screen.findByRole("button", { name: /^下書き/ });
    await waitFor(() => expect(draftsNav.textContent).toContain("1"));

    fireEvent.click(draftsNav);
    fireEvent.click(await screen.findByText("見積もりの件"));
    const reopened = await screen.findByRole("form");
    expect((within(reopened).getByLabelText("本文") as HTMLTextAreaElement).value).toBe("途中まで");

    fireEvent.click(within(reopened).getByRole("button", { name: "破棄" }));
    expect(await screen.findByText("下書きはありません")).toBeTruthy();
  });

  it("does not keep blank drafts", async () => {
    renderApp();
    const compose = await screen.findByRole("button", { name: "新規作成" });
    await waitFor(() => expect((compose as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(compose);
    const form = await screen.findByRole("form");
    fireEvent.click(within(form).getByRole("button", { name: "閉じる" }));
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(await api.listDrafts()).toEqual([]);
  });
});

describe("accounts synced from another device", () => {
  it("asks for the password once on this device", async () => {
    mockNeedsAuth("home");
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: /再接続/ }));
    const dialog = await screen.findByRole("dialog", { name: "アカウントを再接続" });
    expect(within(dialog).getByText(/taro@example.jp/)).toBeTruthy();
    const submit = within(dialog).getByRole("button", { name: "接続" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText("パスワード"), { target: { value: "pw" } });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /再接続/ })).toBeNull();
  });
});
