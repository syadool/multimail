import { useTranslation } from "react-i18next";
import { Sidebar } from "./components/Sidebar";
import { MessageList } from "./components/MessageList";
import { Reader } from "./components/Reader";
import { Composer } from "./components/Composer";
import { AddAccountDialog } from "./components/AddAccountDialog";
import { useMailChangedRefresh } from "./hooks";
import { useUi } from "./state";

export function App() {
  const { t } = useTranslation();
  const ui = useUi();
  useMailChangedRefresh();
  return (
    <div className="app" aria-label={t("app.name")}>
      <Sidebar />
      <MessageList />
      <Reader />
      {ui.draft && <Composer key={JSON.stringify(ui.draft)} initial={ui.draft} />}
      {ui.addingAccount && <AddAccountDialog />}
      {ui.toast && (
        <div className="toast" role="status">
          {ui.toast}
        </div>
      )}
    </div>
  );
}
