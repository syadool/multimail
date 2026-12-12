import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "./i18n";
import { App } from "./App";
import { Root } from "./Root";
import { resetMock } from "./lib/mockBackend";

function renderApp() {
  return render(
    <Root>
      <App />
    </Root>,
  );
}

beforeEach(async () => {
  resetMock();
  await i18n.changeLanguage("ja");
});
afterEach(cleanup);

describe("App (mock backend)", () => {
  it("shows the unified inbox across accounts, newest first", async () => {
    renderApp();
    const list = await screen.findByRole("listbox");
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(3));
    const subjects = within(list)
      .getAllByRole("option")
      .map((o) => o.querySelector(".subject")?.textContent);
    expect(subjects).toEqual([
      "お見積もりのご依頼",
      "This week in Rust and TypeScript",
      "Re: 年末の打ち上げ",
    ]);
    // Unread count badge on the unified inbox.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /統合受信箱/ }).textContent).toContain("1"),
    );
  });

  it("opens a message, marks it read, and prefills a reply", async () => {
    renderApp();
    fireEvent.click(await screen.findByText("お見積もりのご依頼"));
    expect(await screen.findByText(/来週の打ち合わせの前に/, { selector: "pre" })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /統合受信箱/ }).textContent).not.toContain("1"),
    );

    fireEvent.click(screen.getByRole("button", { name: "返信" }));
    const form = await screen.findByRole("form");
    expect((within(form).getByLabelText("宛先") as HTMLInputElement).value).toBe(
      "佐藤 花子 <hanako@client.example>",
    );
    expect((within(form).getByLabelText("件名") as HTMLInputElement).value).toBe(
      "Re: お見積もりのご依頼",
    );
    fireEvent.click(within(form).getByRole("button", { name: "送信" }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "送信しました");
  });

  it("validates recipients in the composer", async () => {
    renderApp();
    const compose = await screen.findByRole("button", { name: "新規作成" });
    await waitFor(() => expect((compose as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(compose);
    const form = await screen.findByRole("form");
    fireEvent.change(within(form).getByLabelText("宛先"), { target: { value: "not-an-address" } });
    fireEvent.click(within(form).getByRole("button", { name: "送信" }));
    expect((await within(form).findByRole("alert")).textContent).toContain("not-an-address");
  });

  it("archives a message out of the inbox", async () => {
    renderApp();
    fireEvent.click(await screen.findByText("This week in Rust and TypeScript"));
    // HTML mail: remote image banner is shown.
    expect(await screen.findByText(/外部画像をブロック/)).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole("toolbar")).getByRole("button", { name: "アーカイブ" }),
    );
    await waitFor(() => expect(screen.queryByText("This week in Rust and TypeScript")).toBeNull());
  });

  it("searches messages", async () => {
    renderApp();
    await screen.findByText("お見積もりのご依頼");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "打ち上げ" } });
    await waitFor(() =>
      expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1),
    );
  });

  it("adds an IMAP account with guessed server settings", async () => {
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: /アカウントを追加/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("tab", { name: /IMAP/ }));
    fireEvent.change(within(dialog).getByLabelText("メールアドレス"), {
      target: { value: "me@yahoo.co.jp" },
    });
    fireEvent.change(within(dialog).getByLabelText("パスワード"), { target: { value: "pw" } });
    expect(within(dialog).getByText(/既知のサーバー設定/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "追加" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("me@yahoo.co.jp")).toBeTruthy();
  });

  it("switches language", async () => {
    renderApp();
    await screen.findByText("お見積もりのご依頼");
    await i18n.changeLanguage("en");
    expect(await screen.findByRole("button", { name: /Unified Inbox/ })).toBeTruthy();
  });
});
