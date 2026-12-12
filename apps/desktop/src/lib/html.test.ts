import { describe, expect, it } from "vitest";
import { buildEmailDocument, hasRemoteImages } from "./html";

const evil =
  '<p onclick="x()">Hi</p><script>alert(1)</script><img src="https://t.example/p.gif"><form><input></form>';

describe("buildEmailDocument", () => {
  it("strips scripts, handlers and forms", () => {
    const doc = buildEmailDocument(evil, { allowRemoteImages: false });
    expect(doc).not.toMatch(/<script/i);
    expect(doc).not.toMatch(/onclick/i);
    expect(doc).not.toMatch(/<form|<input/i);
    expect(doc).toContain("<p>Hi</p>");
  });

  it("blocks remote images unless allowed", () => {
    expect(buildEmailDocument(evil, { allowRemoteImages: false })).toContain("img-src data: cid:;");
    expect(buildEmailDocument(evil, { allowRemoteImages: true })).toContain(
      "img-src data: cid: https: http:;",
    );
  });

  it("detects remote images", () => {
    expect(hasRemoteImages(evil)).toBe(true);
    expect(hasRemoteImages('<img src="data:image/png;base64,AA">')).toBe(false);
  });
});
