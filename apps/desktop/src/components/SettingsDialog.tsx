import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supportedLocales, type SupportedLocale } from "../i18n";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { formatListDate } from "../lib/format";
import type { BillingInterval, BillingStatus, CloudStatus, Price } from "../lib/types";
import { keys, useAiUsage, useBilling, useCloudStatus, useSettings } from "../hooks";
import { useUi, type SettingsTab as Tab } from "../state";

/** Keep in sync with AUTO_CLASSIFY_RESERVE in src-tauri/src/ai.rs. */
const AUTO_CLASSIFY_RESERVE = 10;

export function SettingsDialog() {
  const { t } = useTranslation();
  const ui = useUi();
  const [tab, setTab] = useState<Tab>(ui.settingsTab);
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
      {signedIn && <PlanSection />}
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

/** Formats an amount given in the currency's smallest unit. */
export function formatPrice(p: Price, locale: string) {
  const fmt = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: p.currency.toUpperCase(),
  });
  const digits = fmt.resolvedOptions().maximumFractionDigits ?? 0;
  return fmt.format(p.amount / 10 ** digits);
}

/** Whole months the yearly price saves over twelve monthly payments. */
function monthsSaved(b: BillingStatus) {
  const { month, year } = b.prices;
  if (!month || !year || month.currency !== year.currency || month.amount <= 0) return 0;
  return Math.floor((month.amount * 12 - year.amount) / month.amount);
}

const POLL_MS = 3000;
const POLL_FOR_MS = 120_000;

/** Current plan, and the way to Pro: Stripe pages open in the browser. */
function PlanSection() {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const billing = useBilling(true);
  const [busy, setBusy] = useState(false);
  // After a Stripe page opens, watch for the webhook to change the plan.
  const [watching, setWatching] = useState(false);

  useEffect(() => {
    if (!watching) return;
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: keys.billing });
      void qc.invalidateQueries({ queryKey: keys.aiUsage });
    };
    window.addEventListener("focus", refresh);
    const poll = window.setInterval(refresh, POLL_MS);
    const stop = window.setTimeout(() => setWatching(false), POLL_FOR_MS);
    return () => {
      window.removeEventListener("focus", refresh);
      window.clearInterval(poll);
      window.clearTimeout(stop);
    };
  }, [watching, qc]);

  const open = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
      ui.showToast(t("billing.opened"));
      setWatching(true);
      // The mock backend (and a fast webhook) may have changed things already.
      void qc.invalidateQueries({ queryKey: keys.billing });
      void qc.invalidateQueries({ queryKey: keys.aiUsage });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setBusy(false);
    }
  };

  const b = billing.data;
  if (!b) return null;
  const date = (ms: number | null) =>
    ms == null ? "" : new Date(ms).toLocaleDateString(i18n.language, { dateStyle: "medium" });
  const price = (interval: BillingInterval) => {
    const p = b.prices[interval];
    return p ? formatPrice(p, i18n.language) : null;
  };
  const portal = () => open(() => api.billingPortal());

  if (b.plan === "pro") {
    const amount = b.interval ? price(b.interval) : null;
    return (
      <section className="plan pro" aria-label={t("billing.title")}>
        <h3>{t("billing.title")}</h3>
        <p className="plan-name">
          <span className="plan-badge">Pro</span>
          {b.interval && (
            <span>
              {t(`billing.interval.${b.interval}`)}
              {amount && ` · ${t(`billing.per.${b.interval}`, { price: amount })}`}
            </span>
          )}
        </p>
        <p>{t("billing.proLimit", { count: b.limits.pro })}</p>
        {b.status === "past_due" ? (
          <p className="error">{t("billing.pastDue")}</p>
        ) : b.status === "trialing" ? (
          <p>
            {b.cancelAtPeriodEnd
              ? t("billing.trialEndsCancel", { date: date(b.trialEnd) })
              : t("billing.trialEnds", { date: date(b.trialEnd) })}
          </p>
        ) : b.cancelAtPeriodEnd ? (
          <p>{t("billing.cancelsOn", { date: date(b.currentPeriodEnd) })}</p>
        ) : (
          b.currentPeriodEnd && <p>{t("billing.renewsOn", { date: date(b.currentPeriodEnd) })}</p>
        )}
        <div className="row">
          <button type="button" onClick={portal} disabled={busy}>
            {t("billing.manage")}
          </button>
        </div>
        <p className="hint">{t("billing.manageHint")}</p>
      </section>
    );
  }

  const saved = monthsSaved(b);
  return (
    <section className="plan" aria-label={t("billing.title")}>
      <h3>{t("billing.title")}</h3>
      <p className="plan-name">
        <span className="plan-badge free">{t("settings.aiPlanFree")}</span>
        <span>{t("billing.freeLimit", { count: b.limits.free })}</span>
      </p>
      <div className="upgrade">
        <p className="upgrade-pitch">{t("billing.pitch", { count: b.limits.pro })}</p>
        {b.trialAvailable && <p className="trial">{t("billing.trial", { count: b.trialDays })}</p>}
        <div className="plan-options">
          {(["month", "year"] as const).map((interval) => (
            <button
              key={interval}
              type="button"
              className={interval === "year" ? "plan-option primary" : "plan-option"}
              disabled={busy || !b.available || !b.prices[interval]}
              onClick={() => open(() => api.billingCheckout(interval))}
            >
              <span className="plan-option-name">{t(`billing.interval.${interval}`)}</span>
              {price(interval) && (
                <span className="plan-option-price">
                  {t(`billing.per.${interval}`, { price: price(interval) })}
                </span>
              )}
              {interval === "year" && saved > 0 && (
                <span className="plan-option-save">{t("billing.save", { count: saved })}</span>
              )}
            </button>
          ))}
        </div>
        {!b.available && <p className="hint">{t("billing.unavailable")}</p>}
        <p className="hint">
          {b.trialAvailable ? t("billing.trialHint", { count: b.trialDays }) : null}
          {t("billing.stripeHint")}
        </p>
      </div>
      {b.status !== "none" && (
        <button type="button" className="subtle" onClick={portal} disabled={busy}>
          {t("billing.history")}
        </button>
      )}
    </section>
  );
}
