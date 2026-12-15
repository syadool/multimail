import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, onCloudChanged, onMailChanged } from "./lib/api";
import i18n, { supportedLocales, type SupportedLocale } from "./i18n";
import { errorMessage } from "./lib/errors";
import { isAppError, type AiCategory, type AiUsage, type MessageQuery } from "./lib/types";
import { useUi, type View } from "./state";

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
  aiUsage: ["cloud", "aiUsage"] as const,
  billing: ["cloud", "billing"] as const,
  summary: (accountId: string, id: string, locale: string) =>
    ["summary", accountId, id, locale] as const,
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

/** Inbox mail rated at least this urgent shows in the priority view. */
export const PRIORITY_THRESHOLD = 4;

export function queryFor(
  view: View,
  search: string,
  category: AiCategory | null = null,
): MessageQuery {
  const base: MessageQuery =
    view.kind === "folder"
      ? { accountId: view.accountId, folderId: view.folderId }
      : view.kind === "priority"
        ? { role: "inbox", minPriority: PRIORITY_THRESHOLD }
        : { role: "inbox" };
  if (category) base.category = category;
  return search.trim() ? { ...base, search: search.trim() } : base;
}

/** Today's AI usage; only fetched while signed in. */
export function useAiUsage(enabled: boolean) {
  return useQuery({ queryKey: keys.aiUsage, queryFn: api.aiUsage, enabled });
}

/** The user's plan and subscription; only fetched while signed in. */
export function useBilling(enabled: boolean) {
  return useQuery({ queryKey: keys.billing, queryFn: api.billingStatus, enabled });
}

/**
 * Shows an error as a toast. When a free user runs out of AI calls, the toast offers
 * the upgrade (it opens the plan settings).
 */
export function useErrorToast() {
  const { t } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  return useCallback(
    (e: unknown) => {
      const usage = qc.getQueryData<AiUsage>(keys.aiUsage);
      const upgrade =
        isAppError(e) && e.kind === "quota_exceeded" && usage?.plan !== "pro"
          ? { label: t("billing.upgradeAction"), run: () => ui.openSettings("ai") }
          : undefined;
      ui.showToast(errorMessage(e, t), upgrade);
    },
    [qc, t, ui],
  );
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
