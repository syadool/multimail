import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Draft } from "./lib/compose";
import type { Account, AiCategory } from "./lib/types";

export type View =
  | { kind: "unified" }
  | { kind: "drafts" }
  /** Inbox mail the AI rated urgent. */
  | { kind: "priority" }
  | { kind: "folder"; accountId: string; folderId: string };

export interface Selected {
  accountId: string;
  id: string;
}

interface UiState {
  view: View;
  setView: (v: View) => void;
  selected: Selected | null;
  select: (s: Selected | null) => void;
  search: string;
  setSearch: (s: string) => void;
  /** AI category filter for the message list. */
  category: AiCategory | null;
  setCategory: (c: AiCategory | null) => void;
  draft: Draft | null;
  openComposer: (d: Draft) => void;
  closeComposer: () => void;
  addingAccount: boolean;
  setAddingAccount: (v: boolean) => void;
  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;
  /** Tab shown when the settings dialog opens. */
  settingsTab: SettingsTab;
  openSettings: (tab?: SettingsTab) => void;
  /** Account whose credentials are being re-entered. */
  reauth: Account | null;
  setReauth: (a: Account | null) => void;
  toast: Toast | null;
  /** Shows a message; with an action, it stays longer and has a button. */
  showToast: (msg: string, action?: ToastAction) => void;
  dismissToast: () => void;
}

export type SettingsTab = "account" | "general" | "ai";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  message: string;
  action?: ToastAction;
}

const Ctx = createContext<UiState | null>(null);

export function UiProvider({ children }: { children: ReactNode }) {
  const [view, setViewRaw] = useState<View>({ kind: "unified" });
  const [selected, select] = useState<Selected | null>(null);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<AiCategory | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [addingAccount, setAddingAccount] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reauth, setReauth] = useState<Account | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("account");
  const [toast, setToast] = useState<Toast | null>(null);

  const setView = useCallback((v: View) => {
    setViewRaw(v);
    select(null);
  }, []);

  const showToast = useCallback((message: string, action?: ToastAction) => {
    const next: Toast = { message, action };
    setToast(next);
    window.setTimeout(() => setToast((cur) => (cur === next ? null : cur)), action ? 8000 : 4000);
  }, []);
  const dismissToast = useCallback(() => setToast(null), []);

  const openSettings = useCallback((tab: SettingsTab = "account") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const value = useMemo<UiState>(
    () => ({
      view,
      setView,
      selected,
      select,
      search,
      setSearch,
      category,
      setCategory,
      draft,
      openComposer: setDraft,
      closeComposer: () => setDraft(null),
      addingAccount,
      setAddingAccount,
      settingsOpen,
      setSettingsOpen,
      settingsTab,
      openSettings,
      reauth,
      setReauth,
      toast,
      showToast,
      dismissToast,
    }),
    [
      view,
      setView,
      selected,
      search,
      category,
      draft,
      addingAccount,
      settingsOpen,
      settingsTab,
      openSettings,
      reauth,
      toast,
      showToast,
      dismissToast,
    ],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useUi(): UiState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUi outside UiProvider");
  return v;
}
