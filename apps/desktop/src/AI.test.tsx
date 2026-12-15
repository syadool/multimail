import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "./i18n";
import { App } from "./App";
import { Root } from "./Root";
import { mockAiUsed, resetMock } from "./lib/mockBackend";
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

async function openMessage(subject: string) {
  fireEvent.click(await screen.findByText(subject));
  return screen.findByRole("heading", { level: 2, name: subject });
}

describe("AI assist", () => {
  it("asks signed-out users to sign in", async () => {
    renderApp();
    await openMessage("お見積もりのご依頼");
    fireEvent.click(screen.getByRole("button", { name: /要約/ }));
    expect(
      await screen.findByText("AI 機能を使うには multimail にサインインしてください。"),
    ).toBeTruthy();
    expect(await screen.findByRole("dialog", { name: "設定" })).toBeTruthy();
  });

  it("summarizes a message once and shows the cached summary afterwards", async () => {
    await api.cloudSignIn();
    renderApp();
    await openMessage("お見積もりのご依頼");
    fireEvent.click(screen.getByRole("button", { name: "✦ 要約" }));
    const card = await screen.findByRole("region", { name: "AI による要約" });
    expect(within(card).getByText(/佐藤 花子さんから「お見積もりのご依頼」/)).toBeTruthy();
    expect(within(card).getByText("佐藤 花子さんに返信する")).toBeTruthy();
    expect((await api.aiUsage()).used).toBe(1);

    // Open another message and come back: the summary shows without a new call.
    await openMessage("Re: 年末の打ち上げ");
    expect(screen.queryByRole("region", { name: "AI による要約" })).toBeNull();
    await openMessage("お見積もりのご依頼");
    expect(await screen.findByRole("region", { name: "AI による要約" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "✦ 要約" }));
    await waitFor(async () => expect((await api.aiUsage()).used).toBe(1));
  });

  it("drafts a reply with AI into the composer", async () => {
    await api.cloudSignIn();
    renderApp();
    await openMessage("お見積もりのご依頼");
    fireEvent.click(screen.getByRole("button", { name: "✦ AIで返信" }));
    const dialog = await screen.findByRole("dialog", { name: /AI で返信の下書きを作る/ });
    fireEvent.click(within(dialog).getByLabelText("日程を調整する"));
    fireEvent.change(within(dialog).getByLabelText("文体"), { target: { value: "formal" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "下書きを作成" }));

    const body = (await screen.findByLabelText("本文")) as HTMLTextAreaElement;
    expect(body.value).toMatch(/^佐藤 花子様/);
    expect(body.value).toContain("[日時] はいかがでしょうか");
    // The quoted original stays below the AI text.
    expect(body.value).toContain("> 山田様");
    expect((screen.getByLabelText("件名") as HTMLInputElement).value).toBe(
      "Re: お見積もりのご依頼",
    );
    expect(screen.queryByRole("dialog", { name: /AI で返信/ })).toBeNull();
  });

  it("shows the daily limit error", async () => {
    await api.cloudSignIn();
    mockAiUsed(30);
    renderApp();
    await openMessage("お見積もりのご依頼");
    fireEvent.click(screen.getByRole("button", { name: "✦ 要約" }));
    expect(await screen.findByText(/今日の AI の利用回数の上限に達しました/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "AI による要約" })).toBeNull();
  });

  it("classifies the inbox, filters by category and fills the priority view", async () => {
    await api.cloudSignIn();
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "✦ AIで分類" }));
    expect(await screen.findByText("3 件を分類しました")).toBeTruthy();

    await waitFor(() =>
      expect(screen.getByRole("listbox").querySelectorAll(".cat").length).toBe(3),
    );
    const list = screen.getByRole("listbox");
    expect(within(list).getAllByText("要対応")).toHaveLength(2);
    expect(within(list).getByText("ニュースレター").getAttribute("title")).toBe(
      "定期配信のニュースレター",
    );

    const filters = screen.getByRole("toolbar", { name: "AIで分類" });
    fireEvent.click(within(filters).getByRole("button", { name: "ニュースレター" }));
    await waitFor(() =>
      expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(1),
    );
    expect(screen.getByText("This week in Rust and TypeScript")).toBeTruthy();
    fireEvent.click(within(filters).getByRole("button", { name: "すべて" }));

    fireEvent.click(screen.getByRole("button", { name: /優先/ }));
    expect(await screen.findByText(/優先度 4 以上/)).toBeTruthy();
    await waitFor(() =>
      expect(within(screen.getByRole("listbox")).getAllByRole("option")).toHaveLength(2),
    );
    expect(screen.queryByText("This week in Rust and TypeScript")).toBeNull();
  });

  it("turns on auto-classify from settings and shows usage", async () => {
    await api.cloudSignIn();
    mockAiUsed(4);
    renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "設定" }));
    const dialog = await screen.findByRole("dialog", { name: "設定" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "AI とプラン" }));
    expect(await within(dialog).findByText(/今日の利用: 4 \/ 30 回/)).toBeTruthy();
    const box = within(dialog).getByLabelText("新着メールを AI で自動分類する") as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    await waitFor(async () => expect((await api.getSettings()).aiAutoClassify).toBe(true));
    await waitFor(() => expect(box.checked).toBe(true));
  });
});
