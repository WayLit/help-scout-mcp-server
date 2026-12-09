import { describe, expect, it, vi } from "vitest";

import type { V3PageResponse } from "../helpscout-api";
import { V3_CURSOR_PREFIX, collectV3Pages, encodeV3Cursor, parseV3Cursor } from "../v3-paging";

const PATHS = ["/v3/conversations", "/v3/conversations/search"];
const HREF = "https://api.helpscout.net/v3/conversations?status=active";

describe("v3 cursor", () => {
  it("round-trips a position", () => {
    const cursor = encodeV3Cursor({ href: HREF, skip: 5 });
    expect(cursor.startsWith(V3_CURSOR_PREFIX)).toBe(true);
    expect(cursor).not.toMatch(/[+/=]/);
    expect(parseV3Cursor(cursor, PATHS)).toEqual({ href: HREF, skip: 5 });
  });

  it("round-trips a scope, including non-ASCII text", () => {
    const cursor = encodeV3Cursor({ href: HREF, skip: 0, scope: "lookup:josé" });
    expect(parseV3Cursor(cursor, PATHS)).toEqual({ href: HREF, skip: 0, scope: "lookup:josé" });
  });

  it.each([
    ["a page number", "2"],
    ["a v2 page URL", "https://api.helpscout.net/v2/conversations?page=2"],
    ["garbage", `${V3_CURSOR_PREFIX}!!!`],
    ["another host", encodeV3Cursor({ href: "https://evil.example/v3/conversations", skip: 0 })],
    [
      "a lookalike host",
      encodeV3Cursor({ href: "https://api.helpscout.net.evil.example/v3/conversations", skip: 0 }),
    ],
    ["http", encodeV3Cursor({ href: "http://api.helpscout.net/v3/conversations", skip: 0 })],
    [
      "credentials in the URL",
      encodeV3Cursor({ href: "https://x@api.helpscout.net/v3/conversations", skip: 0 }),
    ],
    ["another path", encodeV3Cursor({ href: "https://api.helpscout.net/v2/users/me", skip: 0 })],
    ["a negative skip", encodeV3Cursor({ href: HREF, skip: -1 })],
    ["a huge skip", encodeV3Cursor({ href: HREF, skip: 1_000_000 })],
  ])("rejects %s", (_label, cursor) => {
    expect(() => parseV3Cursor(cursor, PATHS)).toThrow(/Invalid cursor/);
  });
});

function pages(...defs: Array<{ ids: number[]; next?: string }>) {
  const byHref = new Map<string, V3PageResponse<{ id: number }>>();
  defs.forEach((d, i) => {
    byHref.set(`https://api.helpscout.net/v3/conversations?p=${i}`, {
      _embedded: { conversations: d.ids.map((id) => ({ id })) },
      _links: d.next ? { next: { href: d.next } } : {},
    });
  });
  return vi.fn(async (href: string) => {
    const page = byHref.get(href);
    if (!page) throw new Error(`unexpected fetch ${href}`);
    return page;
  });
}

const P0 = "https://api.helpscout.net/v3/conversations?p=0";
const P1 = "https://api.helpscout.net/v3/conversations?p=1";

describe("collectV3Pages", () => {
  it("follows next links until the limit, then resumes mid-page", async () => {
    const fetchPage = pages({ ids: [1, 2, 3], next: P1 }, { ids: [4, 5, 6] });
    const first = await collectV3Pages({
      start: { href: P0, skip: 0 },
      limit: 4,
      embeddedKey: "conversations",
      allowedPaths: PATHS,
      fetchPage,
    });
    expect(first.items.map((c) => c.id)).toEqual([1, 2, 3, 4]);
    expect(first.next).toEqual({ href: P1, skip: 1 });

    const second = await collectV3Pages({
      start: first.next!,
      limit: 4,
      embeddedKey: "conversations",
      allowedPaths: PATHS,
      fetchPage,
    });
    expect(second.items.map((c) => c.id)).toEqual([5, 6]);
    expect(second.next).toBeUndefined();
  });

  it("hands back the next link, not a re-read, when a page ends exactly at the limit", async () => {
    const fetchPage = pages({ ids: [1, 2], next: P1 }, { ids: [3] });
    const r = await collectV3Pages({
      start: { href: P0, skip: 0 },
      limit: 2,
      embeddedKey: "conversations",
      allowedPaths: PATHS,
      fetchPage,
    });
    expect(r.items.map((c) => c.id)).toEqual([1, 2]);
    expect(r.next).toEqual({ href: P1, skip: 0 });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("resolves a relative next link against the page it came from", async () => {
    const fetchPage = pages({ ids: [1], next: "/v3/conversations?p=1" }, { ids: [2] });
    const r = await collectV3Pages({
      start: { href: P0, skip: 0 },
      limit: 5,
      embeddedKey: "conversations",
      allowedPaths: PATHS,
      fetchPage,
    });
    expect(r.items.map((c) => c.id)).toEqual([1, 2]);
  });

  it("refuses to follow a next link off api.helpscout.net/v3", async () => {
    const fetchPage = pages({ ids: [1], next: "https://evil.example/v3/conversations?p=1" });
    await expect(
      collectV3Pages({
        start: { href: P0, skip: 0 },
        limit: 5,
        embeddedKey: "conversations",
        allowedPaths: PATHS,
        fetchPage,
      }),
    ).rejects.toThrow(/next-page link outside its v3 API/);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("stops after maxPages and returns where to continue", async () => {
    const fetchPage = pages({ ids: [1], next: P1 }, { ids: [2] });
    const r = await collectV3Pages({
      start: { href: P0, skip: 0 },
      limit: 10,
      embeddedKey: "conversations",
      allowedPaths: PATHS,
      fetchPage,
      maxPages: 1,
    });
    expect(r.items.map((c) => c.id)).toEqual([1]);
    expect(r.next).toEqual({ href: P1, skip: 0 });
  });
});
