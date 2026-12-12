import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { displayName, formatAddress } from "../lib/address";
import { draftFrom, type ComposeMode } from "../lib/compose";
import { errorMessage } from "../lib/errors";
import { formatFullDate, formatSize } from "../lib/format";
import { keys, useAccounts, useCloudStatus, useInvalidateMail, useMessage } from "../hooks";
import { useUi } from "../state";
import { EmailBody } from "./EmailBody";
import { AiSummary } from "./AiSummary";
import { AiReplyDialog } from "./AiReplyDialog";

export function Reader() {
  const { t } = useTranslation();
  const ui = useUi();
  if (!ui.selected) {
    return (
      <main className="reader">
        <p className="empty">{t("reader.noSelection")}</p>
      </main>
    );
  }
  return <ReaderInner key={`${ui.selected.accountId}/${ui.selected.id}`} {...ui.selected} />;
}

function ReaderInner({ accountId, id }: { accountId: string; id: string }) {
  const { t, i18n } = useTranslation();
  const ui = useUi();
  const qc = useQueryClient();
  const invalidate = useInvalidateMail();
  const accounts = useAccounts().data ?? [];
  const account = accounts.find((a) => a.id === accountId);
  const q = useMessage(accountId, id);
  const m = q.data;
  const fromFolder = ui.view.kind === "folder" ? ui.view.folderId : undefined;
  const signedIn = useCloudStatus().data?.signedIn ?? false;
  const [summaryRequests, setSummaryRequests] = useState(0);
  const [summarizing, setSummarizing] = useState(false);
  const [replying, setReplying] = useState(false);

  /** AI needs a multimail account: send signed-out users to sign in. */
  const withAi = (fn: () => void) => {
    if (signedIn) return fn();
    ui.showToast(t("ai.signInRequired"));
    ui.setSettingsOpen(true);
  };

  const replyWithAi = (body: string) => {
    if (!m || !account) return;
    const base = draftFrom("reply", m, account, {
      wrote: (who, date) => t("reader.wrote", { who, date }),
      forwarded: t("reader.forwarded"),
    });
    setReplying(false);
    ui.openComposer({ ...base, body: `${body.trim()}\n${base.body}` });
    ui.showToast(t("ai.draftInserted"));
  };

  // Mark as read on open.
  useEffect(() => {
    if (m?.summary.unread) {
      api
        .setFlags(accountId, id, { unread: false })
        .then(() => {
          qc.setQueryData(keys.message(accountId, id), {
            ...m,
            summary: { ...m.summary, unread: false },
          });
          return invalidate();
        })
        .catch((e) => ui.showToast(errorMessage(e, t)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m?.summary.unread]);

  const run = async (fn: () => Promise<void>, deselect = false) => {
    try {
      await fn();
      if (deselect) ui.select(null);
      await invalidate();
      await qc.invalidateQueries({ queryKey: keys.message(accountId, id) });
    } catch (e) {
      ui.showToast(errorMessage(e, t));
    }
  };

  const compose = (mode: Exclude<ComposeMode, "new">) => {
    if (!m || !account) return;
    ui.openComposer(
      draftFrom(mode, m, account, {
        wrote: (who, date) => t("reader.wrote", { who, date }),
        forwarded: t("reader.forwarded"),
      }),
    );
  };

  if (q.isLoading)
    return (
      <main className="reader">
        <p className="empty">{t("reader.loading")}</p>
      </main>
    );
  if (q.error || !m)
    return (
      <main className="reader">
        <p className="empty">{errorMessage(q.error, t)}</p>
      </main>
    );

  const p = m.parsed;
  const from = p.from ?? m.summary.from;
  return (
    <main className="reader">
      <div className="toolbar" role="toolbar">
        <button type="button" onClick={() => compose("reply")}>
          {t("reader.reply")}
        </button>
        <button type="button" onClick={() => compose("replyAll")}>
          {t("reader.replyAll")}
        </button>
        <button type="button" onClick={() => compose("forward")}>
          {t("reader.forward")}
        </button>
        <span className="sep" />
        <button
          type="button"
          onClick={() => run(() => api.archive(accountId, id, fromFolder), true)}
        >
          {t("reader.archive")}
        </button>
        <button type="button" onClick={() => run(() => api.trash(accountId, id, fromFolder), true)}>
          {t("reader.trash")}
        </button>
        <button
          type="button"
          aria-pressed={m.summary.flagged}
          onClick={() => run(() => api.setFlags(accountId, id, { flagged: !m.summary.flagged }))}
        >
          {m.summary.flagged ? `★ ${t("reader.unstar")}` : `☆ ${t("reader.star")}`}
        </button>
        <button
          type="button"
          onClick={() => run(() => api.setFlags(accountId, id, { unread: true }), true)}
        >
          {t("reader.markUnread")}
        </button>
        <span className="sep" />
        <button
          type="button"
          className="ai"
          disabled={summarizing}
          onClick={() =>
            withAi(() => {
              setSummarizing(true);
              setSummaryRequests((n) => n + 1);
            })
          }
        >
          ✦ {t("ai.summarize")}
        </button>
        <button type="button" className="ai" onClick={() => withAi(() => setReplying(true))}>
          ✦ {t("ai.draftReply")}
        </button>
      </div>
      {replying && (
        <AiReplyDialog
          accountId={accountId}
          id={id}
          onDraft={replyWithAi}
          onClose={() => setReplying(false)}
        />
      )}
      <article className="message">
        <h2 className="subject">{p.subject || m.summary.subject}</h2>
        <dl className="headers">
          <dt>{t("reader.from")}</dt>
          <dd>
            <strong>{displayName(from)}</strong> <span className="muted">&lt;{from.email}&gt;</span>
            <span className="date">{formatFullDate(p.date ?? m.summary.date, i18n.language)}</span>
          </dd>
          {p.to.length > 0 && (
            <>
              <dt>{t("reader.to")}</dt>
              <dd>{p.to.map(formatAddress).join(", ")}</dd>
            </>
          )}
          {p.cc.length > 0 && (
            <>
              <dt>{t("reader.cc")}</dt>
              <dd>{p.cc.map(formatAddress).join(", ")}</dd>
            </>
          )}
        </dl>
        {signedIn && (
          <AiSummary
            accountId={accountId}
            id={id}
            requested={summaryRequests}
            onDone={() => setSummarizing(false)}
          />
        )}
        <EmailBody html={p.html} text={p.text} />
        {p.attachments.length > 0 && (
          <section className="attachments">
            <h3>{t("reader.attachments")}</h3>
            <ul>
              {p.attachments.map((a) => (
                <li key={a.index}>
                  📎 {a.filename} <span className="muted">({formatSize(a.size)})</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </article>
    </main>
  );
}
