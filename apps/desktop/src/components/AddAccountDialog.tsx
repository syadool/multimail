import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { guessSettings } from "../lib/presets";
import type { ImapSettings, Security, ServerSettings } from "../lib/types";
import { useUi } from "../state";

type Tab = "gmail" | "outlook" | "imap";

export function AddAccountDialog() {
  const { t } = useTranslation();
  const ui = useUi();
  const [tab, setTab] = useState<Tab>("gmail");
  const close = () => ui.setAddingAccount(false);

  return (
    <div className="modal-backdrop">
      <div className="modal add-account-dialog" role="dialog" aria-label={t("addAccount.title")}>
        <header>
          <h2>{t("addAccount.title")}</h2>
        </header>
        <div className="tabs" role="tablist">
          {(["gmail", "outlook", "imap"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              className={tab === k ? "tab active" : "tab"}
              onClick={() => setTab(k)}
            >
              {t(`addAccount.${k}`)}
            </button>
          ))}
        </div>
        {tab === "imap" ? <ImapForm onDone={close} /> : <OAuthPanel kind={tab} onDone={close} />}
      </div>
    </div>
  );
}

function OAuthPanel({ kind, onDone }: { kind: "gmail" | "outlook"; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.addOAuthAccount(kind);
      await qc.invalidateQueries();
      onDone();
    } catch (e) {
      setError(errorMessage(e, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      <p>{t("addAccount.oauthHint")}</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button type="button" onClick={onDone}>
          {t("addAccount.cancel")}
        </button>
        <button type="button" className="primary" onClick={signIn} disabled={busy}>
          {busy ? t("addAccount.waiting") : t("addAccount.signIn")}
        </button>
      </footer>
    </div>
  );
}

function ServerFields({
  value,
  onChange,
  label,
}: {
  value: ServerSettings;
  onChange: (v: ServerSettings) => void;
  label: string;
}) {
  const { t } = useTranslation();
  return (
    <fieldset>
      <legend>{label}</legend>
      <div className="server-row">
        <label className="grow">
          <span>{t("addAccount.host")}</span>
          <input
            value={value.host}
            onChange={(e) => onChange({ ...value, host: e.target.value })}
            required
          />
        </label>
        <label className="port">
          <span>{t("addAccount.port")}</span>
          <input
            type="number"
            min={1}
            max={65535}
            value={value.port}
            onChange={(e) => onChange({ ...value, port: Number(e.target.value) })}
            required
          />
        </label>
        <label>
          <span>{t("addAccount.security")}</span>
          <select
            value={value.security}
            onChange={(e) => onChange({ ...value, security: e.target.value as Security })}
          >
            <option value="tls">SSL/TLS</option>
            <option value="starttls">STARTTLS</option>
            <option value="none">None (localhost)</option>
          </select>
        </label>
      </div>
    </fieldset>
  );
}

function ImapForm({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [settings, setSettings] = useState<ImapSettings>(guessSettings("").settings);
  const [known, setKnown] = useState(false);
  const [touched, setTouched] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onEmail = (v: string) => {
    setEmail(v);
    if (!touched) {
      const g = guessSettings(v);
      setSettings(g.settings);
      setKnown(g.known);
    }
  };

  const edit = (s: ImapSettings) => {
    setTouched(true);
    setSettings(s);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.addImapAccount({
        email: email.trim(),
        displayName: displayName.trim() || null,
        settings,
        password,
      });
      await qc.invalidateQueries();
      onDone();
    } catch (err) {
      setError(errorMessage(err, t));
      setShowAdvanced(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel" onSubmit={submit}>
      <label>
        <span>{t("addAccount.email")}</span>
        <input
          type="email"
          value={email}
          onChange={(e) => onEmail(e.target.value)}
          required
          autoFocus
        />
      </label>
      <label>
        <span>{t("addAccount.displayName")}</span>
        <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <label>
        <span>{t("addAccount.password")}</span>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </label>
      <small className="hint">{t("addAccount.passwordHint")}</small>
      {known && !showAdvanced && <p className="hint">✓ {t("addAccount.knownProvider")}</p>}
      <button type="button" className="link" onClick={() => setShowAdvanced((v) => !v)}>
        {showAdvanced ? "▾" : "▸"} {t("addAccount.advanced")}
      </button>
      {showAdvanced && (
        <>
          <label>
            <span>{t("addAccount.username")}</span>
            <input
              value={settings.username}
              onChange={(e) => edit({ ...settings, username: e.target.value })}
              required
            />
          </label>
          <ServerFields
            label={t("addAccount.incoming")}
            value={settings.imap}
            onChange={(imap) => edit({ ...settings, imap })}
          />
          <ServerFields
            label={t("addAccount.outgoing")}
            value={settings.smtp}
            onChange={(smtp) => edit({ ...settings, smtp })}
          />
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <footer>
        <button type="button" onClick={onDone}>
          {t("addAccount.cancel")}
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? t("addAccount.connecting") : t("addAccount.add")}
        </button>
      </footer>
    </form>
  );
}
