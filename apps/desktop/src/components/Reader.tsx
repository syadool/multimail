import { useTranslation } from "react-i18next";

export function Reader() {
  const { t } = useTranslation();
  return (
    <main className="reader">
      <div className="toolbar">
        <button type="button" disabled>
          {t("ai.summarize")}
        </button>
        <button type="button" disabled>
          {t("ai.draftReply")}
        </button>
      </div>
      <p className="empty">{t("reader.noSelection")}</p>
    </main>
  );
}
