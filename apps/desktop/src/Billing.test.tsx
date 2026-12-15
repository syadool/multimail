import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "./i18n";
import { App } from "./App";
import { Root } from "./Root";
import { mockAiUsed, mockBilling, resetMock } from "./lib/mockBackend";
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
  await api.cloudSignIn();
});
afterEach(cleanup);

async function openPlan() {
  renderApp();
  fireEvent.click(await screen.findByRole("button", { name: /設定/ }));
  const dialog = await screen.findByRole("dialog", { name: "設定" });
  fireEvent.click(within(dialog).getByRole("tab", { name: "AI とプラン" }));
  return within(dialog).findByRole("region", { name: "プラン" });
}

describe("plan", () => {
  it("offers Pro monthly or yearly with the trial, and upgrades", async () => {
    const plan = await openPlan();
    expect(within(plan).getByText("AI は 1 日 30 回まで")).toBeTruthy();
    expect(within(plan).getByText("最初の 14 日間は無料")).toBeTruthy();
    const monthly = within(plan).getByRole("button", { name: /月額.*500\/月/ });
    const yearly = within(plan).getByRole("button", { name: /年額.*5,000\/年.*2 か月分お得/ });
    expect(monthly).toBeTruthy();

    fireEvent.click(yearly);
    expect(
      await screen.findByText(
        "ブラウザでお支払いページを開きました。完了するとここに反映されます。",
      ),
    ).toBeTruthy();
    const pro = await screen.findByText("Pro");
    const section = pro.closest("section")!;
    expect(within(section).getByText(/^年額/)).toBeTruthy();
    expect(within(section).getByText(/無料体験中: .* から課金が始まります。/)).toBeTruthy();
    expect(within(section).getByRole("button", { name: "お支払いの管理" })).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/今日の利用: 0 \/ 300 回/)).toBeTruthy());
  });

  it("shows a pending cancellation and a failed payment", async () => {
    mockBilling({
      status: "active",
      interval: "month",
      currentPeriodEnd: Date.UTC(2027, 0, 15),
      cancelAtPeriodEnd: true,
      trialUsed: true,
    });
    const plan = await openPlan();
    expect(within(plan).getByText(/に解約されます。それまでは Pro を使えます。/)).toBeTruthy();
    cleanup();

    mockBilling({ status: "past_due", cancelAtPeriodEnd: false });
    const again = await openPlan();
    expect(within(again).getByText(/お支払いができませんでした/)).toBeTruthy();
  });

  it("does not offer the trial twice, and links to past billing", async () => {
    mockBilling({ status: "canceled", interval: "month", trialUsed: true });
    const plan = await openPlan();
    expect(within(plan).queryByText(/日間は無料/)).toBeNull();
    expect(within(plan).getByRole("button", { name: "お支払い履歴" })).toBeTruthy();
  });

  it("disables upgrading when the server cannot take payments", async () => {
    mockBilling({ available: false });
    const plan = await openPlan();
    expect(within(plan).getByText("このサーバーではアップグレードできません。")).toBeTruthy();
    for (const b of within(plan).getAllByRole("button")) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("offers the upgrade when a free user runs out of AI calls", async () => {
    mockAiUsed(30);
    renderApp();
    fireEvent.click(await screen.findByText("お見積もりのご依頼"));
    await screen.findByRole("heading", { level: 2, name: "お見積もりのご依頼" });
    fireEvent.click(screen.getByRole("button", { name: "✦ 要約" }));
    const toast = await screen.findByRole("status");
    expect(within(toast).getByText(/上限に達しました/)).toBeTruthy();
    fireEvent.click(within(toast).getByRole("button", { name: "Pro にする" }));
    const dialog = await screen.findByRole("dialog", { name: "設定" });
    expect(
      within(dialog).getByRole("tab", { name: "AI とプラン" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(await within(dialog).findByRole("region", { name: "プラン" })).toBeTruthy();
  });

  it("does not offer the upgrade to Pro users at their limit", async () => {
    mockBilling({ status: "active", interval: "month", trialUsed: true });
    mockAiUsed(300);
    renderApp();
    // Load today's usage, as the app does when AI features are shown.
    fireEvent.click(await screen.findByText("お見積もりのご依頼"));
    await screen.findByRole("heading", { level: 2, name: "お見積もりのご依頼" });
    fireEvent.click(screen.getByRole("button", { name: /設定/ }));
    const dialog = await screen.findByRole("dialog", { name: "設定" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "AI とプラン" }));
    await within(dialog).findByText(/今日の利用: 300 \/ 300 回/);
    fireEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    fireEvent.click(screen.getByRole("button", { name: "✦ 要約" }));
    const toast = await screen.findByRole("status");
    expect(within(toast).getByText(/上限に達しました/)).toBeTruthy();
    expect(within(toast).queryByRole("button")).toBeNull();
  });
});
