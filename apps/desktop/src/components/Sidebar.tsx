import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import type { Account, FolderView } from "../lib/types";
import { formatListDate } from "../lib/format";
import { keys, useAccounts, useAllFolders, useCloudStatus, useDrafts } from "../hooks";
import { useUi } from "../state";

const KIND_LABEL: Record<Account["kind"], string> = {
  gmail: "Gmail",
  outlook: "Outlook",
  imap: "IMAP",
};

function folderLabel(f: FolderView, t: (k: string) => string) {
  return f.role === "other" ? f.name : t(`folders.${f.role}`);
}

export function Sidebar() {
  const { t } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const accounts = useAccounts();
  const draftCount = useDrafts().data?.length ?? 0;
  const list = accounts.data ?? [];
  const folders = useAllFolders(list.map((a) => a.id));
  const [syncing, setSyncing] = useState(false);

  const unifiedUnread = folders
    .flatMap((q) => q.data ?? [])
    .filter((f) => f.role === "inbox")
    .reduce((n, f) => n + f.unread, 0);

  const sync = async () => {
    setSyncing(true);
    try {
      const report = await api.syncNow();
      if (report.errors.length)
        ui.showToast(errorMessage({ kind: "other", message: report.errors[0]![1] }, t));
      await qc.invalidateQueries();
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setSyncing(false);
    }
  };

  const remove = async (a: Account) => {
    if (!window.confirm(t("nav.removeConfirm", { email: a.email }))) return;
    try {
      await api.removeAccount(a.id);
      if (ui.view.kind === "folder" && ui.view.accountId === a.id) ui.setView({ kind: "unified" });
      await qc.invalidateQueries();
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  const isActive = (accountId: string, folderId: string) =>
    ui.view.kind === "folder" && ui.view.accountId === accountId && ui.view.folderId === folderId;

  return (
    <nav className="sidebar" aria-label={t("nav.accounts")}>
      <div className="sidebar-head">
        <h1 className="brand">{t("app.name")}</h1>
        <button
          type="button"
          className="icon-btn"
          onClick={sync}
          disabled={syncing}
          title={t("nav.sync")}
        >
          {syncing ? t("nav.syncing") : "⟳"}
        </button>
      </div>
      <ul className="nav-list">
        <li>
          <button
            type="button"
            className={ui.view.kind === "unified" ? "nav-item active" : "nav-item"}
            onClick={() => ui.setView({ kind: "unified" })}
          >
            <span>{t("nav.unifiedInbox")}</span>
            {unifiedUnread > 0 && <span className="badge">{unifiedUnread}</span>}
          </button>
        </li>
        <li>
          <button
            type="button"
            className={ui.view.kind === "drafts" ? "nav-item active" : "nav-item"}
            onClick={() => ui.setView({ kind: "drafts" })}
          >
            <span>{t("folders.drafts")}</span>
            {draftCount > 0 && <span className="badge muted-badge">{draftCount}</span>}
          </button>
        </li>
        <li>
          <button
            type="button"
            className={ui.view.kind === "priority" ? "nav-item active" : "nav-item"}
            onClick={() => ui.setView({ kind: "priority" })}
          >
            <span>✦ {t("nav.priority")}</span>
          </button>
        </li>
      </ul>

      <h2>{t("nav.accounts")}</h2>
      <div className="accounts">
        {list.map((a, i) => (
          <section key={a.id} className="account">
            <div className="account-head">
              <span className="account-email" title={a.email}>
                {a.display_name || a.email}
              </span>
              <span className="kind">{KIND_LABEL[a.kind]}</span>
              {a.needs_auth && (
                <button
                  type="button"
                  className="reconnect"
                  title={t("reauth.needed")}
                  onClick={() => ui.setReauth(a)}
                >
                  ⚠ {t("reauth.reconnect")}
                </button>
              )}
              <button
                type="button"
                className="icon-btn subtle"
                aria-label={t("nav.removeAccount")}
                title={t("nav.removeAccount")}
                onClick={() => remove(a)}
              >
                ×
              </button>
            </div>
            <ul className="nav-list">
              {(folders[i]?.data ?? []).map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    className={isActive(a.id, f.id) ? "nav-item folder active" : "nav-item folder"}
                    onClick={() => ui.setView({ kind: "folder", accountId: a.id, folderId: f.id })}
                  >
                    <span>{folderLabel(f, t)}</span>
                    {f.unread > 0 && <span className="badge">{f.unread}</span>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <button type="button" className="add-account" onClick={() => ui.setAddingAccount(true)}>
        + {t("nav.addAccount")}
      </button>

      <CloudFooter />
    </nav>
  );
}

/** Sign-in state and the way into settings, at the bottom of the sidebar. */
function CloudFooter() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const status = useCloudStatus().data;
  const open = () => ui.setSettingsOpen(true);
  const user = status?.signedIn ? status.user : null;

  return (
    <div className="cloud-footer">
      {user ? (
        <button type="button" className="cloud-user" onClick={open} title={t("settings.title")}>
          <span className="avatar" aria-hidden>
            {user.displayName.slice(0, 1).toUpperCase()}
          </span>
          <span className="cloud-text">
            <span className="cloud-name">{user.displayName}</span>
            <span className={status?.lastError ? "cloud-sub error" : "cloud-sub"}>
              {status?.lastError
                ? t("cloud.syncFailedShort")
                : status?.lastSyncAt
                  ? t("cloud.syncedAt", {
                      when: formatListDate(
                        new Date(status.lastSyncAt).toISOString(),
                        i18n.language,
                      ),
                    })
                  : t("cloud.neverSynced")}
            </span>
          </span>
        </button>
      ) : (
        <button type="button" className="cloud-signin" onClick={open}>
          {t("cloud.signInToSync")}
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        onClick={open}
        aria-label={t("settings.title")}
        title={t("settings.title")}
      >
        ⚙
      </button>
    </div>
  );
}

// Re-exported for tests that need to seed the cache.
export { keys };
