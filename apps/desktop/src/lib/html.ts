import DOMPurify from "dompurify";

/**
 * Sanitize untrusted email HTML and wrap it in a standalone document for a
 * sandboxed iframe. Remote resources are blocked by a CSP unless the user
 * opts in, which prevents tracking pixels from firing on open.
 */
export function buildEmailDocument(html: string, opts: { allowRemoteImages: boolean }): string {
  const clean = DOMPurify.sanitize(html, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: [
      "style",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "iframe",
      "object",
      "embed",
    ],
    FORBID_ATTR: ["srcset"],
  });
  const img = opts.allowRemoteImages ? "data: cid: https: http:" : "data: cid:";
  const csp = `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:;`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
<style>
  html,body{margin:0;padding:0}
  body{font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;font-size:14px;line-height:1.6;color:#1f2328;word-wrap:break-word;padding:4px 2px}
  img{max-width:100%;height:auto}
  pre{white-space:pre-wrap}
  blockquote{margin:0 0 0 8px;padding-left:8px;border-left:3px solid #d0d7de;color:#57606a}
</style></head><body>${clean}</body></html>`;
}

/** True when the HTML references remote images that the CSP will block. */
export function hasRemoteImages(html: string): boolean {
  return /<img\b[^>]*\bsrc\s*=\s*["']?\s*https?:/i.test(html);
}
