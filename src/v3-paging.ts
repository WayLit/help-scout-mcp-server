/**
 * Cursor pagination over Help Scout's v3 list and search endpoints.
 *
 * v3 pages are a fixed size the caller can't change (25 conversations per
 * search page, for example) and are reached only by following
 * `_links.next.href`. Tools still take a `limit`, so a response can end part
 * way through an upstream page. The cursor handed back therefore records the
 * upstream page URL *and* how many of its rows were already returned; the next
 * call refetches that page and skips them. Nothing here does I/O on its own.
 */
import { HelpScoutApiError, type V3PageResponse } from "./helpscout-api";

/** Where a v3 walk resumes: an upstream page URL and the rows of it already returned. */
export interface V3Position {
  href: string;
  skip: number;
  /**
   * Optional tag for the lookup that issued the cursor, for a tool that must
   * not resume a page from another lookup under its own label.
   */
  scope?: string;
}

/** Marks a cursor minted by this module; anything else is from before v3 or forged. */
export const V3_CURSOR_PREFIX = "hsv3.";

/** Bounds a forged `skip`: no v3 page is anywhere near this long. */
const MAX_SKIP = 1_000;

/**
 * The upstream pages a cursor may point at. The href is fetched with the
 * caller's Help Scout OAuth token attached, and the cursor makes a round trip
 * through the caller, so the host, scheme and path are checked exactly to keep
 * a forged cursor from sending that token anywhere else (SSRF).
 */
export function isAllowedV3Href(href: string, allowedPaths: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "api.helpscout.net" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    allowedPaths.includes(url.pathname)
  );
}

/**
 * Encode a resume position as an opaque, URL-safe cursor. Opaque is not
 * secret: the href carries search terms and emails, so errors never echo a
 * cursor or an href back.
 */
export function encodeV3Cursor({ href, skip, scope }: V3Position): string {
  const packed = btoa(
    String.fromCodePoint(
      ...new TextEncoder().encode(JSON.stringify({ h: href, s: skip, c: scope })),
    ),
  );
  return V3_CURSOR_PREFIX + packed.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decode a cursor, or throw INVALID_INPUT. A page number or a v2 page URL —
 * the cursors this server issued before v3 — can't be resumed, so the message
 * says to start over rather than leaving the caller to guess.
 */
export function parseV3Cursor(cursor: string, allowedPaths: readonly string[]): V3Position {
  const invalid = () =>
    new HelpScoutApiError(
      "INVALID_INPUT",
      `Invalid cursor. Pass a previous response's nextCursor back unchanged, or drop the cursor to start over. (Page numbers and cursors issued before the move to Help Scout's v3 API can't be resumed.)`,
    );
  if (!cursor.startsWith(V3_CURSOR_PREFIX)) throw invalid();
  let decoded: unknown;
  try {
    const packed = cursor.slice(V3_CURSOR_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(packed), (ch) => ch.codePointAt(0) ?? 0);
    decoded = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw invalid();
  }
  if (typeof decoded !== "object" || decoded === null) throw invalid();
  const { h, s, c } = decoded as { h?: unknown; s?: unknown; c?: unknown };
  if (typeof h !== "string" || !isAllowedV3Href(h, allowedPaths)) throw invalid();
  if (!Number.isInteger(s) || (s as number) < 0 || (s as number) > MAX_SKIP) throw invalid();
  if (c !== undefined && typeof c !== "string") throw invalid();
  return { href: h, skip: s as number, ...(c !== undefined ? { scope: c } : {}) };
}

/**
 * Collect up to `limit` rows starting at `start`, following `_links.next.href`
 * as needed (at most `maxPages` upstream requests). Returns the rows and where
 * the next call should resume, or no position once the walk is exhausted.
 *
 * Resuming mid-page refetches that page (normally from the 5-minute response
 * cache). If the data changed in between, a row may repeat or shift, which is
 * the same tradeoff any offset into a live page makes.
 */
export async function collectV3Pages<T>(opts: {
  start: V3Position;
  limit: number;
  embeddedKey: string;
  fetchPage: (href: string) => Promise<V3PageResponse<T>>;
  /** Paths a next link may point at; checked before it is followed or handed back. */
  allowedPaths: readonly string[];
  maxPages?: number;
}): Promise<{ items: T[]; next?: V3Position }> {
  const maxPages = opts.maxPages ?? 10;
  const items: T[] = [];
  let { href, skip } = opts.start;
  for (let fetched = 1; ; fetched++) {
    const page = await opts.fetchPage(href);
    const rows = page._embedded?.[opts.embeddedKey] ?? [];
    const taken = rows.slice(skip, skip + (opts.limit - items.length));
    items.push(...taken);
    const consumed = skip + taken.length;
    if (consumed < rows.length) return { items, next: { href, skip: consumed } };
    const rawNext = page._links?.next?.href;
    if (!rawNext) return { items };
    // Resolved against the page it came from, in case it is ever relative.
    const nextHref = new URL(rawNext, href).toString();
    // Followed with the caller's token attached, so held to the same rules
    // as a cursor even though it came from Help Scout.
    if (!isAllowedV3Href(nextHref, opts.allowedPaths)) {
      throw new HelpScoutApiError(
        "UPSTREAM_ERROR",
        "Help Scout returned a next-page link outside its v3 API; stopping rather than following it.",
      );
    }
    if (items.length >= opts.limit || fetched >= maxPages) {
      return { items, next: { href: nextHref, skip: 0 } };
    }
    href = nextHref;
    skip = 0;
  }
}
