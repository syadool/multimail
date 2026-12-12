import { useEffect } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, onMailChanged } from "./lib/api";
import type { MessageQuery } from "./lib/types";
import type { View } from "./state";

export const keys = {
  accounts: ["accounts"] as const,
  folders: (accountId: string) => ["folders", accountId] as const,
  messages: (q: MessageQuery) => ["messages", q] as const,
  message: (accountId: string, id: string) => ["message", accountId, id] as const,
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
    view.kind === "unified"
      ? { role: "inbox" }
      : { accountId: view.accountId, folderId: view.folderId };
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
