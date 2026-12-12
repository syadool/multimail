import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "./i18n";
import { App } from "./App";

describe("App", () => {
  it("renders the three panes in Japanese", async () => {
    await i18n.changeLanguage("ja");
    render(<App />);
    expect(screen.getByText("統合受信箱")).toBeTruthy();
    expect(screen.getByText("メールはまだありません")).toBeTruthy();
    expect(screen.getByText("メールを選択してください")).toBeTruthy();
  });

  it("switches to English", async () => {
    await i18n.changeLanguage("en");
    render(<App />);
    expect(screen.getAllByText("Unified Inbox").length).toBeGreaterThan(0);
  });
});
