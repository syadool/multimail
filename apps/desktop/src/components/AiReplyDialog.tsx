import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import type { DraftIntent, Formality } from "../lib/types";
import { keys } from "../hooks";
import { useUi } from "../state";
import { aiLocale } from "./AiSummary";

const INTENTS: DraftIntent[] = ["accept", "decline", "schedule", "thank", "ask", "custom"];
const FORMALITIES: Formality[] = ["casual", "neutral", "formal"];

/** Asks what the reply should say, then hands the AI's text to `onDraft`. */
export function AiReplyDialog({
  accountId,
  id,
  onDraft,
  onClose,
}: {
  accountId: string;
  id: string;
  onDraft: (body: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const [intent, setIntent] = useState<DraftIntent>("accept");
  const [formality, setFormality] = useState<Formality>("neutral");
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const body = await api.aiDraft(accountId, id, aiLocale(i18n.language), {
        intent,
        formality,
        instructions: instructions.trim() || undefined,
      });
      onDraft(body);
    } catch (err) {
      ui.showToast(errorMessage(err, t));
      setBusy(false);
    } finally {
      void qc.invalidateQueries({ queryKey: keys.aiUsage });
    }
  };

  const needsInstructions = intent === "custom" && !instructions.trim();
  return (
    <div className="modal-backdrop">
      <form
        className="modal ai-reply"
        role="dialog"
        aria-label={t("ai.replyTitle")}
        onSubmit={submit}
      >
        <header>
          <h2>✦ {t("ai.replyTitle")}</h2>
        </header>
        <fieldset className="intents">
          <legend>{t("ai.intentLabel")}</legend>
          {INTENTS.map((k) => (
            <label key={k} className={intent === k ? "chip active" : "chip"}>
              <input
                type="radio"
                name="intent"
                value={k}
                checked={intent === k}
                onChange={() => setIntent(k)}
              />
              {t(`ai.intent.${k}`)}
            </label>
          ))}
        </fieldset>
        <label>
          {t("ai.formalityLabel")}
          <select value={formality} onChange={(e) => setFormality(e.target.value as Formality)}>
            {FORMALITIES.map((f) => (
              <option key={f} value={f}>
                {t(`ai.formality.${f}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("ai.instructionsLabel")}
          <textarea
            rows={3}
            maxLength={2000}
            placeholder={t("ai.instructionsPlaceholder")}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>
        <p className="hint">{t("ai.sendsThread")}</p>
        <footer>
          <button type="button" onClick={onClose} disabled={busy}>
            {t("ai.cancel")}
          </button>
          <button type="submit" className="primary" disabled={busy || needsInstructions}>
            {busy ? t("ai.drafting") : t("ai.createDraft")}
          </button>
        </footer>
      </form>
    </div>
  );
}
