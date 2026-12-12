import { useEffect } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, onCloudChanged, onMailChanged } from "./lib/api";
import i18n, { supportedLocales, type SupportedLocale } from "./i18n";
import type { MessageQuery } from "./lib/types";
import type { View } from "./state";

export const keys = {
  accounts: ["accounts"] as const,
  folders: (accountId: string) => ["folders", accountId] as const,
  messages: (q: MessageQuery) => ["messages", q] as const,
  message: (accountId: string, id: string) => ["message", accountId, id] as const,
  cloud: ["cloud"] as const,
  settings: ["settings"] as const,
  drafts: ["drafts"] as const,
  devices: ["cloud", "devices"] as const,
  passkeys: ["cloud", "passkeys"] as const,
};

/** Refetch everything when the Rust side reports changes. */
export function useMailChangedRefresh() {
  const qc = useQueryClient();
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void onMailChanged(() => {
      void qc.invalidateQueries();
    }).then((u) => (unlisten = u));
    return () => unlisten?.();
  }, [qc]);
}

/** Refetch sign-in state, settings, drafts and accounts when sync changes them. */
export function useCloudChangedRefresh() {
  const qc = useQueryClient();
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void onCloudChanged(() => {
      for (const key of [keys.cloud, keys.settings, keys.drafts, keys.accounts]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    }).then((u) => (unlisten = u));
    return () => unlisten?.();
  }, [qc]);
}

export function useCloudStatus() {
  return useQuery({ queryKey: keys.cloud, queryFn: api.cloudStatus });
}

export function useSettings() {
  return useQuery({ queryKey: keys.settings, queryFn: api.getSettings });
}

export function useDrafts() {
  return useQuery({ queryKey: keys.drafts, queryFn: api.listDrafts });
}

/** Applies synced settings that live outside React (UI language). */
export function useApplySettings() {
  const locale = useSettings().data?.locale;
  useEffect(() => {
    if (locale && (supportedLocales as readonly string[]).includes(locale)) {
      // Cache for the next launch, before settings load.
      localStorage.setItem("locale", locale);
      if (i18n.language !== locale) void i18n.changeLanguage(locale as SupportedLocale);
    }
  }, [locale]);
}

export function useAccounts() {
  return useQuery({ queryKey: keys.accounts, queryFn: api.listAccounts });
}

export function useAllFolders(accountIds: string[]) {
  return useQueries({
    queries: accountIds.map((id) => ({
      queryKey: keys.folders(id),
      queryFn: () => api.listFolders(id),
    })),
  });
}

export function queryFor(view: View, search: string): MessageQuery {
  const base: MessageQuery =
    view.kind === "folder"
      ? { accountId: view.accountId, folderId: view.folderId }
      : { role: "inbox" };
  return search.trim() ? { ...base, search: search.trim() } : base;
}

export function useMessages(q: MessageQuery) {
  return useQuery({ queryKey: keys.messages(q), queryFn: () => api.listMessages(q) });
}

export function useMessage(accountId: string, id: string) {
  return useQuery({
    queryKey: keys.message(accountId, id),
    queryFn: () => api.getMessage(accountId, id),
    staleTime: Infinity,
  });
}

export function useInvalidateMail() {
  const qc = useQueryClient();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["messages"] }),
      qc.invalidateQueries({ queryKey: ["folders"] }),
    ]);
}
