import { describe, expect, it } from "vitest";
import { formatAddress, parseAddressList } from "./address";

describe("parseAddressList", () => {
  it("handles names, quotes, and mixed separators", () => {
    const r = parseAddressList(
      '山田 <taro@example.jp>, "Doe, Jane" <jane@example.com>; bob@example.com、x@localhost',
    );
    expect(r.invalid).toEqual([]);
    expect(r.addresses).toEqual([
      { name: "山田", email: "taro@example.jp" },
      { name: "Doe, Jane", email: "jane@example.com" },
      { name: null, email: "bob@example.com" },
      { name: null, email: "x@localhost" },
    ]);
  });

  it("reports invalid tokens and ignores empties", () => {
    const r = parseAddressList("good@example.com, , nope, <bad>");
    expect(r.addresses).toHaveLength(1);
    expect(r.invalid).toEqual(["nope", "<bad>"]);
  });

  it("round-trips through formatAddress", () => {
    const a = { name: "Doe, Jane", email: "jane@example.com" };
    expect(parseAddressList(formatAddress(a)).addresses).toEqual([a]);
  });
});
