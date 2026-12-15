import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternal } from "../lib/api";
import { buildEmailDocument, hasRemoteImages } from "../lib/html";
import { useSettings } from "../hooks";

/**
 * Renders untrusted HTML in a sandboxed iframe (no scripts, no forms, remote
 * images blocked by default). Falls back to preformatted plain text.
 */
export function EmailBody({ html, text }: { html: string | null; text: string | null }) {
  const { t } = useTranslation();
  const always = useSettings().data?.alwaysLoadImages === true;
  const [shown, setShown] = useState(false);
  const allowImages = always || shown;
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => setShown(false), [html]);

  const onLoad = () => {
    const doc = frame.current?.contentDocument;
    if (!doc || !frame.current) return;
    frame.current.style.height = `${doc.documentElement.scrollHeight + 16}px`;
    doc.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement | null)?.closest("a");
      const href = a?.getAttribute("href");
      if (href && /^(https?:|mailto:)/i.test(href)) {
        e.preventDefault();
        void openExternal(href);
      }
    });
  };

  if (!html) return <pre className="plain-body">{text ?? ""}</pre>;
  return (
    <>
      {!allowImages && hasRemoteImages(html) && (
        <div className="banner">
          <span>{t("reader.remoteImagesBlocked")}</span>
          <button type="button" onClick={() => setShown(true)}>
            {t("reader.showImages")}
          </button>
        </div>
      )}
      <iframe
        ref={frame}
        title="message"
        className="html-body"
        // allow-same-origin lets us size the frame and intercept link clicks;
        // scripts stay disabled, so the content cannot use that access.
        sandbox="allow-same-origin"
        srcDoc={buildEmailDocument(html, { allowRemoteImages: allowImages })}
        onLoad={onLoad}
      />
    </>
  );
}
