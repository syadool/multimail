import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { parseAddressList } from "../lib/address";
import { isBlank, toOutgoing, type Draft } from "../lib/compose";
import { errorMessage } from "../lib/errors";
import { keys, useAccounts, useDrafts } from "../hooks";
import { useUi } from "../state";

const AUTOSAVE_MS = 1000;

/**
 * Autosaves the draft a second after the last edit (synced across devices
 * when signed in). Blank drafts are not kept.
 */
function useAutosave(d: Draft) {
  const qc = useQueryClient();
  const stored = useDrafts().data?.some((r) => r.id === d.id) ?? false;
  const savedJson = useRef(JSON.stringify(d));
  const everSaved = useRef(false);
  const closed = useRef(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const flush = useCallback(
    async (draft: Draft) => {
      if (closed.current) return;
      const json = JSON.stringify(draft);
      if (json === savedJson.current) return;
      savedJson.current = json;
      if (isBlank(draft)) {
        if (everSaved.current || stored) await api.deleteDraft(draft.id);
      } else {
        await api.saveDraft(draft);
        everSaved.current = true;
        setSavedAt(Date.now());
      }
      void qc.invalidateQueries({ queryKey: keys.drafts });
    },
    [qc, stored],
  );

  useEffect(() => {
    const h = window.setTimeout(() => void flush(d).catch(() => {}), AUTOSAVE_MS);
    return () => window.clearTimeout(h);
  }, [d, flush]);

  /** Stops autosaving; removes the saved copy when `discard` is set. */
  const finish = async (discard: boolean) => {
    if (!discard) await flush(d);
    closed.current = true;
    if (discard && (everSaved.current || stored)) {
      await api.deleteDraft(d.id);
      void qc.invalidateQueries({ queryKey: keys.drafts });
    }
  };
  return { savedAt, finish };
}

export function Composer({ initial }: { initial: Draft }) {
  const { t } = useTranslation();
  const ui = useUi();
  const accounts = useAccounts().data ?? [];
  const [d, setD] = useState<Draft>(initial);
  const [showCc, setShowCc] = useState(Boolean(initial.cc || initial.bcc));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autosave = useAutosave(d);

  const close = async (discard: boolean) => {
    try {
      await autosave.finish(discard);
    } catch (err) {
      ui.showToast(errorMessage(err, t));
    }
    ui.closeComposer();
  };

  const set = (k: keyof Draft) => (e: { target: { value: string } }) =>
    setD((cur) => ({ ...cur, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const to = parseAddressList(d.to);
    const cc = parseAddressList(d.cc);
    const bcc = parseAddressList(d.bcc);
    const invalid = [...to.invalid, ...cc.invalid, ...bcc.invalid];
    if (invalid.length)
      return setError(t("compose.invalidAddresses", { list: invalid.join(", ") }));
    if (to.addresses.length + cc.addresses.length + bcc.addresses.length === 0)
      return setError(t("compose.noRecipients"));
    setError(null);
    setSending(true);
    try {
      await api.send(
        d.accountId,
        toOutgoing(d, { to: to.addresses, cc: cc.addresses, bcc: bcc.addresses }),
      );
      await autosave.finish(true);
      ui.closeComposer();
      ui.showToast(t("compose.sent"));
    } catch (err) {
      setError(errorMessage(err, t));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <form className="modal composer" onSubmit={submit} aria-label={t("compose.title")}>
        <header>
          <h2>{d.subject || t("compose.title")}</h2>
        </header>
        <label>
          <span>{t("compose.from")}</span>
          <select value={d.accountId} onChange={set("accountId")}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name ? `${a.display_name} <${a.email}>` : a.email}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("compose.to")}</span>
          <input value={d.to} onChange={set("to")} autoFocus={!d.to} />
          {!showCc && (
            <button type="button" className="link" onClick={() => setShowCc(true)}>
              {t("compose.showCcBcc")}
            </button>
          )}
        </label>
        {showCc && (
          <>
            <label>
              <span>{t("compose.cc")}</span>
              <input value={d.cc} onChange={set("cc")} />
            </label>
            <label>
              <span>{t("compose.bcc")}</span>
              <input value={d.bcc} onChange={set("bcc")} />
            </label>
          </>
        )}
        <label>
          <span>{t("compose.subject")}</span>
          <input value={d.subject} onChange={set("subject")} />
        </label>
        <textarea
          aria-label={t("compose.body")}
          value={d.body}
          onChange={set("body")}
          autoFocus={Boolean(d.to)}
          ref={(el) => {
            // Put the caret above the quoted text for replies.
            if (
              el &&
              d.inReplyTo &&
              document.activeElement === el &&
              el.selectionStart === el.value.length
            ) {
              el.setSelectionRange(0, 0);
            }
          }}
        />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <footer>
          {autosave.savedAt && <span className="hint saved">{t("compose.draftSaved")}</span>}
          <button type="button" onClick={() => void close(true)} disabled={sending}>
            {t("compose.discard")}
          </button>
          <button
            type="button"
            onClick={() => void close(false)}
            disabled={sending}
            title={t("compose.closeHint")}
          >
            {t("compose.close")}
          </button>
          <button type="submit" className="primary" disabled={sending}>
            {sending ? t("compose.sending") : t("compose.send")}
          </button>
        </footer>
      </form>
    </div>
  );
}
