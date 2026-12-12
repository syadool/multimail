import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { AI_CATEGORIES } from "../lib/types";
import { displayName } from "../lib/address";
import { emptyDraft } from "../lib/compose";
import { formatListDate } from "../lib/format";
import { keys, queryFor, useAccounts, useCloudStatus, useMessages } from "../hooks";
import { useUi } from "../state";
import { DraftList } from "./DraftList";
import { aiLocale } from "./AiSummary";

export function MessageList() {
  const ui = useUi();
  return ui.view.kind === "drafts" ? <DraftList /> : <Messages />;
}

function Messages() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const accounts = useAccounts().data ?? [];
  const qc = useQueryClient();
  const signedIn = useCloudStatus().data?.signedIn ?? false;
  const q = queryFor(ui.view, ui.search, ui.category);
  const messages = useMessages(q);
  const items = messages.data ?? [];
  const priorityView = ui.view.kind === "priority";
  const [classifying, setClassifying] = useState(false);

  /** Classifies the unlabeled messages in view (one server call, up to 50). */
  const classify = async () => {
    const pending = items.filter((m) => !m.ai).slice(0, 50);
    if (pending.length === 0) {
      ui.showToast(t("ai.nothingToClassify"));
      return;
    }
    setClassifying(true);
    try {
      const n = await api.aiClassify(
        pending.map((m) => ({ accountId: m.account_id, id: m.id })),
        aiLocale(i18n.language),
      );
      ui.showToast(t("ai.classified", { count: n }));
      await qc.invalidateQueries({ queryKey: ["messages"] });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setClassifying(false);
      void qc.invalidateQueries({ queryKey: keys.aiUsage });
    }
  };
  const multiAccount = accounts.length > 1 && ui.view.kind === "unified";
  const emailOf = (id: string) => accounts.find((a) => a.id === id)?.email ?? "";

  const compose = () => {
    const accountId = ui.view.kind === "folder" ? ui.view.accountId : accounts[0]?.id;
    if (accountId) ui.openComposer(emptyDraft(accountId));
  };

  return (
    <section className="message-list" aria-label={t("nav.unifiedInbox")}>
      <div className="list-head">
        <input
          type="search"
          className="search"
          placeholder={t("inbox.search")}
          aria-label={t("inbox.search")}
          value={ui.search}
          onChange={(e) => ui.setSearch(e.target.value)}
        />
        <button
          type="button"
          className="primary"
          onClick={compose}
          disabled={accounts.length === 0}
        >
          {t("inbox.compose")}
        </button>
      </div>
      {signedIn && (
        <div className="ai-filters" role="toolbar" aria-label={t("ai.classify")}>
          <div className="chips">
            {[null, ...AI_CATEGORIES].map((c) => (
              <button
                key={c ?? "all"}
                type="button"
                className={ui.category === c ? "chip active" : "chip"}
                aria-pressed={ui.category === c}
                onClick={() => ui.setCategory(c)}
              >
                {c ? t(`ai.category.${c}`) : t("ai.all")}
              </button>
            ))}
          </div>
          {!priorityView && (
            <button type="button" className="ai subtle" disabled={classifying} onClick={classify}>
              ✦ {classifying ? t("ai.classifying") : t("ai.classify")}
            </button>
          )}
        </div>
      )}
      {priorityView && <p className="hint view-hint">{t("ai.priorityHint")}</p>}
      {items.length === 0 && !messages.isLoading ? (
        <div className="empty">
          <p>
            {ui.search
              ? t("inbox.noResults")
              : priorityView
                ? t("ai.priorityEmpty")
                : t("inbox.empty")}
          </p>
          {accounts.length === 0 && <p className="hint">{t("inbox.emptyHint")}</p>}
          {priorityView && accounts.length > 0 && (
            <p className="hint">{t("ai.priorityEmptyHint")}</p>
          )}
        </div>
      ) : (
        <ul className="items" role="listbox" aria-label={t("inbox.search")}>
          {items.map((m) => {
            const active = ui.selected?.accountId === m.account_id && ui.selected.id === m.id;
            return (
              <li
                key={`${m.account_id}/${m.id}`}
                role="option"
                aria-selected={active}
                className={["item", m.unread ? "unread" : "", active ? "active" : ""].join(" ")}
                onClick={() => ui.select({ accountId: m.account_id, id: m.id })}
              >
                <div className="row1">
                  <span className="from">{displayName(m.from)}</span>
                  <span className="date">{formatListDate(m.date, i18n.language)}</span>
                </div>
                <div className="row2">
                  {m.flagged && (
                    <span className="star" aria-label={t("reader.star")}>
                      ★
                    </span>
                  )}
                  <span className="subject">{m.subject || "(no subject)"}</span>
                  {m.ai && (
                    <span className={`cat cat-${m.ai.category}`} title={m.ai.reason}>
                      {t(`ai.category.${m.ai.category}`)}
                    </span>
                  )}
                </div>
                <div className="snippet">{m.snippet}</div>
                {multiAccount && <div className="acct">{emailOf(m.account_id)}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
