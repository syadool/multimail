import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { keys } from "../hooks";
import { useUi } from "../state";

/** Locale sent to the AI: the UI language, falling back to English. */
export function aiLocale(language: string): "ja" | "en" {
  return language.startsWith("ja") ? "ja" : "en";
}

/**
 * The thread summary card. Shows a summary made earlier on this device without
 * calling the server; `requested` asks for one (from the toolbar button).
 */
export function AiSummary({
  accountId,
  id,
  requested,
  onDone,
}: {
  accountId: string;
  id: string;
  requested: number;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const locale = aiLocale(i18n.language);
  const key = keys.summary(accountId, id, locale);
  const cached = useQuery({
    queryKey: key,
    queryFn: () => api.aiCachedSummary(accountId, id, locale),
    staleTime: Infinity,
  });
  const [loading, setLoading] = useState(false);
  const handled = useRef(0);

  const summarize = async (refresh: boolean) => {
    setLoading(true);
    try {
      const s = await api.aiSummarize(accountId, id, locale, refresh);
      qc.setQueryData(key, s);
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    } finally {
      setLoading(false);
      onDone();
      void qc.invalidateQueries({ queryKey: keys.aiUsage });
    }
  };

  // A new press of the toolbar button: summarize unless a summary is already shown.
  useEffect(() => {
    if (requested <= handled.current || !cached.isFetched) return;
    handled.current = requested;
    if (cached.data == null) void summarize(false);
    else onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requested, cached.isFetched]);

  const s = cached.data;
  if (loading && !s) {
    return (
      <section className="ai-card" aria-label={t("ai.summaryTitle")} aria-busy="true">
        <p className="muted">✦ {t("ai.summarizing")}</p>
      </section>
    );
  }
  if (!s) return null;
  return (
    <section className="ai-card" aria-label={t("ai.summaryTitle")}>
      <header>
        <h3>✦ {t("ai.summaryTitle")}</h3>
        <button
          type="button"
          className="subtle"
          disabled={loading}
          onClick={() => void summarize(true)}
        >
          {loading ? t("ai.summarizing") : t("ai.regenerate")}
        </button>
      </header>
      <p>{s.summary}</p>
      {s.actionItems.length > 0 && (
        <>
          <h4>{t("ai.actionItems")}</h4>
          <ul>
            {s.actionItems.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </>
      )}
      {s.deadline && (
        <p className="deadline">
          {t("ai.deadline")}: <strong>{s.deadline}</strong>
        </p>
      )}
      <p className="hint">{t("ai.disclaimer")}</p>
    </section>
  );
}
