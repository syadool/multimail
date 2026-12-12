import { useTranslation } from "react-i18next";
import { Sidebar } from "./components/Sidebar";
import { MessageList } from "./components/MessageList";
import { Reader } from "./components/Reader";

export function App() {
  const { t } = useTranslation();
  return (
    <div className="app" aria-label={t("app.name")}>
      <Sidebar />
      <MessageList />
      <Reader />
    </div>
  );
}
