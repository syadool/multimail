import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import type { Account } from "../lib/types";
import { useUi } from "../state";

/** Enter credentials for an account that came from another device or was rejected. */
export function ReauthDialog({ account }: { account: Account }) {
  const { t } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const imap = account.kind === "imap";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.reauthAccount(account.id, imap ? password : undefined);
      await qc.invalidateQueries();
      ui.setReauth(null);
      ui.showToast(t("reauth.done", { email: account.email }));
    } catch (err) {
      setError(errorMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <form
        className="modal reauth-dialog"
        role="dialog"
        aria-label={t("reauth.title")}
        onSubmit={submit}
      >
        <header>
          <h2>{t("reauth.title")}</h2>
        </header>
        <p>{t("reauth.lead", { email: account.email })}</p>
        {imap ? (
          <>
            <label>
              {t("addAccount.password")}
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
                autoComplete="current-password"
              />
            </label>
            <p className="hint">{t("addAccount.passwordHint")}</p>
          </>
        ) : (
          <p className="hint">{t("addAccount.oauthHint")}</p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button type="button" onClick={() => ui.setReauth(null)} disabled={busy}>
            {t("addAccount.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy || (imap && !password)}>
            {busy
              ? imap
                ? t("addAccount.connecting")
                : t("addAccount.waiting")
              : t("reauth.submit")}
          </button>
        </footer>
      </form>
    </div>
  );
}
