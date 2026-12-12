import { useTranslation } from "react-i18next";
import { displayName } from "../lib/address";
import { emptyDraft } from "../lib/compose";
import { formatListDate } from "../lib/format";
import { queryFor, useAccounts, useMessages } from "../hooks";
import { useUi } from "../state";
import { DraftList } from "./DraftList";

export function MessageList() {
  const ui = useUi();
  return ui.view.kind === "drafts" ? <DraftList /> : <Messages />;
}

function Messages() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const accounts = useAccounts().data ?? [];
  const q = queryFor(ui.view, ui.search);
  const messages = useMessages(q);
  const items = messages.data ?? [];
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
      {items.length === 0 && !messages.isLoading ? (
        <div className="empty">
          <p>{ui.search ? t("inbox.noResults") : t("inbox.empty")}</p>
          {accounts.length === 0 && <p className="hint">{t("inbox.emptyHint")}</p>}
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
