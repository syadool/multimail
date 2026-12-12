import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { parseAddressList } from "../lib/address";
import { toOutgoing, type Draft } from "../lib/compose";
import { errorMessage } from "../lib/errors";
import { useAccounts } from "../hooks";
import { useUi } from "../state";

export function Composer({ initial }: { initial: Draft }) {
  const { t } = useTranslation();
  const ui = useUi();
  const accounts = useAccounts().data ?? [];
  const [d, setD] = useState<Draft>(initial);
  const [showCc, setShowCc] = useState(Boolean(initial.cc || initial.bcc));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          <button type="button" onClick={ui.closeComposer} disabled={sending}>
            {t("compose.discard")}
          </button>
          <button type="submit" className="primary" disabled={sending}>
            {sending ? t("compose.sending") : t("compose.send")}
          </button>
        </footer>
      </form>
    </div>
  );
}
