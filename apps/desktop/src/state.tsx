import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { Draft } from "./lib/compose";
import type { Account } from "./lib/types";

export type View =
  | { kind: "unified" }
  | { kind: "drafts" }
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
  draft: Draft | null;
  openComposer: (d: Draft) => void;
  closeComposer: () => void;
  addingAccount: boolean;
  setAddingAccount: (v: boolean) => void;
  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;
  /** Account whose credentials are being re-entered. */
  reauth: Account | null;
  setReauth: (a: Account | null) => void;
  toast: string | null;
  showToast: (msg: string) => void;
}

const Ctx = createContext<UiState | null>(null);

export function UiProvider({ children }: { children: ReactNode }) {
  const [view, setViewRaw] = useState<View>({ kind: "unified" });
  const [selected, select] = useState<Selected | null>(null);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [addingAccount, setAddingAccount] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reauth, setReauth] = useState<Account | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const setView = useCallback((v: View) => {
    setViewRaw(v);
    select(null);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4000);
  }, []);

  const value = useMemo<UiState>(
    () => ({
      view,
      setView,
      selected,
      select,
      search,
      setSearch,
      draft,
      openComposer: setDraft,
      closeComposer: () => setDraft(null),
      addingAccount,
      setAddingAccount,
      settingsOpen,
      setSettingsOpen,
      reauth,
      setReauth,
      toast,
      showToast,
    }),
    [view, setView, selected, search, draft, addingAccount, settingsOpen, reauth, toast, showToast],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useUi(): UiState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useUi outside UiProvider");
  return v;
}
