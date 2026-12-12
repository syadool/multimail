import { useTranslation } from "react-i18next";

export function MessageList() {
  const { t } = useTranslation();
  return (
    <section className="message-list">
      <div className="empty">
        <p>{t("inbox.empty")}</p>
        <p className="hint">{t("inbox.emptyHint")}</p>
      </div>
    </section>
  );
}
