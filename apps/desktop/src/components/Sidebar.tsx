import { useTranslation } from "react-i18next";
import { supportedLocales, type SupportedLocale } from "../i18n";

export function Sidebar() {
  const { t, i18n } = useTranslation();

  const changeLocale = (lng: SupportedLocale) => {
    localStorage.setItem("locale", lng);
    void i18n.changeLanguage(lng);
  };

  return (
    <nav className="sidebar">
      <h1 className="brand">{t("app.name")}</h1>
      <ul>
        <li className="active">{t("nav.unifiedInbox")}</li>
        <li>{t("nav.priority")}</li>
        <li>{t("nav.drafts")}</li>
        <li>{t("nav.sent")}</li>
      </ul>
      <h2>{t("nav.accounts")}</h2>
      <button type="button" className="add-account">
        + {t("nav.addAccount")}
      </button>
      <label className="locale">
        {t("settings.language")}
        <select
          value={i18n.language}
          onChange={(e) => changeLocale(e.target.value as SupportedLocale)}
        >
          {supportedLocales.map((l) => (
            <option key={l} value={l}>
              {l === "ja" ? "日本語" : "English"}
            </option>
          ))}
        </select>
      </label>
    </nav>
  );
}
