import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supportedLocales, type SupportedLocale } from "../i18n";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { formatListDate } from "../lib/format";
import type { CloudStatus } from "../lib/types";
import { keys, useAiUsage, useCloudStatus, useSettings } from "../hooks";
import { useUi } from "../state";

type Tab = "account" | "general" | "ai";

/** Keep in sync with AUTO_CLASSIFY_RESERVE in src-tauri/src/ai.rs. */
const AUTO_CLASSIFY_RESERVE = 10;

export function SettingsDialog() {
  const { t } = useTranslation();
  const ui = useUi();
  const [tab, setTab] = useState<Tab>("account");
  const close = () => ui.setSettingsOpen(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <div className="modal-backdrop">
      <div className="modal settings-dialog" role="dialog" aria-label={t("settings.title")}>
        <header>
          <h2>{t("settings.title")}</h2>
        </header>
        <div className="tabs" role="tablist">
          {(["account", "general", "ai"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              className={tab === k ? "tab active" : "tab"}
              onClick={() => setTab(k)}
            >
              {t(`settings.tabs.${k}`)}
            </button>
          ))}
        </div>
        {tab === "account" ? <AccountPanel /> : tab === "general" ? <GeneralPanel /> : <AiPanel />}
        <footer>
          <button type="button" onClick={close}>
            {t("settings.close")}
          </button>
        </footer>
      </div>
    </div>
  );
}

function useRefreshCloud() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: keys.cloud });
}

function AccountPanel() {
  const status = useCloudStatus();
  if (!status.data) return <div className="panel" />;
  return status.data.signedIn && status.data.user ? (
    <SignedIn status={status.data} />
  ) : (
    <SignedOut />
  );
}

function SignedOut() {
  const { t } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const [waiting, setWaiting] = useState(false);

  const signIn = async () => {
    setWaiting(true);
    try {
      await api.cloudSignIn();
      await qc.invalidateQueries();
      ui.showToast(t("cloud.signedIn"));
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setWaiting(false);
    }
  };

  return (
    <div className="panel">
      <p>{t("cloud.pitch")}</p>
      <ul className="bullets">
        <li>{t("cloud.benefitSync")}</li>
        <li>{t("cloud.benefitAi")}</li>
        <li>{t("cloud.benefitPrivacy")}</li>
      </ul>
      <button type="button" className="primary" onClick={signIn} disabled={waiting}>
        {waiting ? t("cloud.waiting") : t("cloud.signIn")}
      </button>
      <p className="hint">{t("cloud.signInHint")}</p>
    </div>
  );
}

function SignedIn({ status }: { status: CloudStatus }) {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const refresh = useRefreshCloud();
  const user = status.user!;
  const [name, setName] = useState(user.displayName);
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await work();
      if (done) ui.showToast(done);
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setBusy(false);
    }
  };

  const saveName = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.cloudUpdateProfile(name.trim());
      await refresh();
    }, t("cloud.saved"));
  };

  const signOut = () =>
    run(async () => {
      await api.cloudSignOut();
      await qc.invalidateQueries();
    }, t("cloud.signedOut"));

  const deleteAccount = () => {
    if (!window.confirm(t("cloud.deleteConfirm"))) return;
    void run(async () => {
      await api.cloudDeleteAccount();
      await qc.invalidateQueries();
    }, t("cloud.deleted"));
  };

  return (
    <div className="panel">
      <form className="row" onSubmit={saveName}>
        <label className="grow">
          {t("cloud.displayName")}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
        </label>
        <button type="submit" disabled={busy || !name.trim() || name.trim() === user.displayName}>
          {t("cloud.save")}
        </button>
      </form>

      <div className="row sync-row">
        <span className="grow">
          {status.lastError ? (
            <span className="error">{t("cloud.syncError", { message: status.lastError })}</span>
          ) : status.lastSyncAt ? (
            t("cloud.lastSync", {
              when: formatListDate(new Date(status.lastSyncAt).toISOString(), i18n.language),
            })
          ) : (
            t("cloud.neverSynced")
          )}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await api.cloudSyncNow();
              await qc.invalidateQueries();
            })
          }
        >
          {t("cloud.syncNow")}
        </button>
      </div>
      <p className="hint">{t("cloud.whatSyncs")}</p>

      <Passkeys />
      <Devices />

      <div className="row danger-zone">
        <button type="button" onClick={signOut} disabled={busy}>
          {t("cloud.signOut")}
        </button>
        <button type="button" className="danger" onClick={deleteAccount} disabled={busy}>
          {t("cloud.deleteAccount")}
        </button>
      </div>
    </div>
  );
}

function Passkeys() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const passkeys = useQuery({ queryKey: keys.passkeys, queryFn: api.listPasskeys });
  const list = passkeys.data ?? [];

  const remove = async (id: string, name: string) => {
    if (!window.confirm(t("cloud.removePasskeyConfirm", { name }))) return;
    try {
      await api.removePasskey(id);
      await qc.invalidateQueries({ queryKey: keys.passkeys });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  const add = async () => {
    try {
      await api.addPasskey();
      ui.showToast(t("cloud.addPasskeyOpened"));
      // The new passkey shows up once the browser page finishes.
      window.setTimeout(() => void qc.invalidateQueries({ queryKey: keys.passkeys }), 15000);
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  return (
    <section aria-label={t("cloud.passkeys")}>
      <div className="section-head">
        <h3>{t("cloud.passkeys")}</h3>
        <button type="button" onClick={add}>
          + {t("cloud.addPasskey")}
        </button>
      </div>
      <ul className="plain-list">
        {list.map((k) => (
          <li key={k.id}>
            <span className="grow">
              {k.name}
              <span className="hint">
                {" · "}
                {t("cloud.created", {
                  when: formatListDate(new Date(k.createdAt).toISOString(), i18n.language),
                })}
              </span>
            </span>
            <button
              type="button"
              className="subtle"
              disabled={list.length <= 1}
              title={list.length <= 1 ? t("cloud.lastPasskey") : undefined}
              onClick={() => remove(k.id, k.name)}
            >
              {t("cloud.remove")}
            </button>
          </li>
        ))}
      </ul>
      <p className="hint">{t("cloud.passkeyHint")}</p>
    </section>
  );
}

function Devices() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const devices = useQuery({ queryKey: keys.devices, queryFn: api.listDevices });

  const revoke = async (id: string, name: string) => {
    if (!window.confirm(t("cloud.revokeConfirm", { name }))) return;
    try {
      await api.revokeDevice(id);
      await qc.invalidateQueries({ queryKey: keys.devices });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  return (
    <section aria-label={t("cloud.devices")}>
      <div className="section-head">
        <h3>{t("cloud.devices")}</h3>
      </div>
      <ul className="plain-list">
        {(devices.data ?? []).map((d) => (
          <li key={d.id}>
            <span className="grow">
              {d.name}
              {d.current ? (
                <span className="kind current">{t("cloud.thisDevice")}</span>
              ) : (
                <span className="hint">
                  {" · "}
                  {t("cloud.lastSeen", {
                    when: formatListDate(new Date(d.lastSeenAt).toISOString(), i18n.language),
                  })}
                </span>
              )}
            </span>
            {!d.current && (
              <button type="button" className="subtle" onClick={() => revoke(d.id, d.name)}>
                {t("cloud.revoke")}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function GeneralPanel() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const settings = useSettings().data ?? {};

  const update = async (patch: Record<string, unknown>) => {
    try {
      await api.updateSettings(patch);
      await qc.invalidateQueries({ queryKey: keys.settings });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  const changeLocale = (lng: SupportedLocale) => {
    localStorage.setItem("locale", lng);
    void i18n.changeLanguage(lng);
    void update({ locale: lng });
  };

  return (
    <div className="panel">
      <label>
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
      <label className="check">
        <input
          type="checkbox"
          checked={Boolean(settings.alwaysLoadImages)}
          onChange={(e) => void update({ alwaysLoadImages: e.target.checked })}
        />
        <span>{t("settings.alwaysLoadImages")}</span>
      </label>
      <p className="hint">{t("settings.alwaysLoadImagesHint")}</p>
      <p className="hint">{t("settings.synced")}</p>
    </div>
  );
}

function AiPanel() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const signedIn = useCloudStatus().data?.signedIn ?? false;
  const settings = useSettings().data ?? {};
  const usage = useAiUsage(signedIn);

  const setAuto = async (on: boolean) => {
    try {
      await api.updateSettings({ aiAutoClassify: on });
      await qc.invalidateQueries({ queryKey: keys.settings });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  const u = usage.data;
  return (
    <div className="panel">
      <h3>✦ {t("settings.aiTitle")}</h3>
      {!signedIn && <p className="hint">{t("settings.aiSignedOut")}</p>}
      {u && (
        <section className="ai-usage" aria-label={t("settings.aiTitle")}>
          <p>
            {t("settings.aiUsage", { used: u.used, limit: u.limit })}
            {" · "}
            {t("settings.aiPlan", {
              plan: u.plan === "pro" ? t("settings.aiPlanPro") : t("settings.aiPlanFree"),
            })}
          </p>
          <meter min={0} max={u.limit} value={u.used} />
          <p className="hint">
            {t("settings.aiReset", {
              time: new Date(u.resetAt).toLocaleString(i18n.language, {
                hour: "2-digit",
                minute: "2-digit",
              }),
            })}
          </p>
        </section>
      )}
      <label className="check">
        <input
          type="checkbox"
          disabled={!signedIn}
          checked={Boolean(settings.aiAutoClassify)}
          onChange={(e) => void setAuto(e.target.checked)}
        />
        <span>{t("settings.aiAutoClassify")}</span>
      </label>
      <p className="hint">{t("settings.aiAutoClassifyHint")}</p>
      <p className="hint">
        {t("settings.aiAutoClassifyReserve", { count: AUTO_CLASSIFY_RESERVE })}
      </p>
    </div>
  );
}
