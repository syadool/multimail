import { useTranslation } from "react-i18next";
import { formatListDate } from "../lib/format";
import { useAccounts, useDrafts } from "../hooks";
import { useUi } from "../state";

/** Saved drafts (autosaved from the composer and synced across devices). */
export function DraftList() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const accounts = useAccounts().data ?? [];
  const drafts = useDrafts();
  const items = drafts.data ?? [];
  const emailOf = (id: string) => accounts.find((a) => a.id === id)?.email;

  return (
    <section className="message-list" aria-label={t("folders.drafts")}>
      <div className="list-head">
        <h2 className="list-title">{t("folders.drafts")}</h2>
      </div>
      {items.length === 0 && !drafts.isLoading ? (
        <div className="empty">
          <p>{t("drafts.empty")}</p>
          <p className="hint">{t("drafts.emptyHint")}</p>
        </div>
      ) : (
        <ul className="items" role="listbox" aria-label={t("folders.drafts")}>
          {items.map((d) => {
            const account = emailOf(d.data.accountId);
            return (
              <li
                key={d.id}
                role="option"
                aria-selected={false}
                className="item"
                tabIndex={0}
                onClick={() => ui.openComposer(d.data)}
                onKeyDown={(e) => e.key === "Enter" && ui.openComposer(d.data)}
              >
                <div className="row1">
                  <span className="from">{d.data.to || t("drafts.noRecipient")}</span>
                  <span className="date">
                    {formatListDate(new Date(d.updatedAt).toISOString(), i18n.language)}
                  </span>
                </div>
                <div className="subject">{d.data.subject || t("drafts.noSubject")}</div>
                <div className="snippet">
                  {account ? `${account} · ` : ""}
                  {d.data.body.trim().slice(0, 120)}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
