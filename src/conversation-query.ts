/**
 * Request planning for conversation search against Help Scout's v3 API.
 *
 * v3 splits v2's single `GET /conversations` in two: List Conversations takes
 * typed filters as URL parameters, and Search Conversations takes only a
 * `query` expression. `planConversationRequest` picks the endpoint a set of
 * filters needs and builds its parameters.
 *
 * Lives outside `tools.ts` so the planner can be unit-tested directly
 * without standing up an McpServer. Nothing here does I/O or touches MCP types.
 */

import { HELPSCOUT_API_V3_BASE, HelpScoutApiError } from "./helpscout-api";

/**
 * Escape Help Scout query syntax to prevent injection.
 *
 * Every user-supplied term below is interpolated into a double-quoted query
 * value. Without this, a term containing `"` closes the quote early and the
 * rest of it is parsed as query syntax — the caller's search silently becomes
 * whatever operators, fields, or boolean clauses the term smuggled in.
 * Backslashes are escaped first so an escape character in the term cannot
 * neutralize the quote escaping that follows.
 */
export function escapeQueryTerm(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export const V3_CONVERSATIONS_URL = `${HELPSCOUT_API_V3_BASE}/conversations`;
export const V3_CONVERSATIONS_SEARCH_URL = `${HELPSCOUT_API_V3_BASE}/conversations/search`;

/** Help Scout v3 rejects a longer `query` on its search endpoints. */
export const MAX_SEARCH_QUERY_LENGTH = 500;

export function queryTooLong(length: number): HelpScoutApiError {
  return new HelpScoutApiError(
    "INVALID_INPUT",
    `The compiled search query is ${length} characters; Help Scout allows ${MAX_SEARCH_QUERY_LENGTH}. Use fewer terms, tags or customer IDs.`,
  );
}

/** Paths a conversation cursor may point at (see `parseV3Cursor`). */
export const CONVERSATION_CURSOR_PATHS = ["/v3/conversations", "/v3/conversations/search"];

export interface ConversationFilters {
  query?: string;
  searchTerms?: string[];
  contentTerms?: string[];
  subjectTerms?: string[];
  customerEmail?: string;
  customerIds?: number[];
  assignedTo?: number;
  conversationNumber?: number;
  inboxId?: string;
  tags?: string[];
  status?: string | string[];
  createdAfter?: string;
  createdBefore?: string;
  modifiedSince?: string;
  sort: string;
  order: string;
}

export type ConversationRequestPlan = {
  endpoint: "list" | "search";
  url: string;
  params: Record<string, unknown>;
  /** The statuses searched, or "all". */
  statuses: string[] | "all";
  /** The compiled search expression, on the search endpoint only. */
  query?: string;
};

/**
 * Normalize an ISO 8601 date or timestamp to the full UTC timestamp v3
 * requires (`2024-02-27T00:00:00Z`). A bare date is midnight UTC; an offset is
 * converted to UTC.
 *
 * A fractional second is rounded *up*. Help Scout timestamps are whole
 * seconds, and every bound built from this is an inclusive lower bound or an
 * exclusive upper one, so rounding up keeps exactly the conversations the
 * fractional cutoff would: before 12:00:00.5 means up to and including
 * 12:00:00, which is `{... TO 12:00:01}`.
 */
export function toUtcTimestamp(value: string, field: string): string {
  const iso = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;
  const parsed = iso.test(value)
    ? new Date(/T/.test(value) && !/(Z|[+-]\d{2}:\d{2})$/.test(value) ? `${value}Z` : value)
    : undefined;
  // Date rolls an impossible day forward (Feb 29 2026 → Mar 1) rather than
  // failing, so check the calendar date as written.
  const [y, m, d] = value.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(y, m - 1, d));
  const realDate = calendar.getUTCMonth() === m - 1 && calendar.getUTCDate() === d;
  if (!parsed || Number.isNaN(parsed.getTime()) || !realDate) {
    throw new HelpScoutApiError(
      "INVALID_INPUT",
      `Invalid ${field}: ${value}. Expected an ISO 8601 date or timestamp, e.g. 2024-02-27 or 2024-02-27T12:00:00Z.`,
    );
  }
  // Read the fraction from the text: Date keeps only milliseconds, so
  // ".0001" would otherwise look like a whole second.
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? "";
  const seconds = Math.floor(parsed.getTime() / 1000) + (/[1-9]/.test(fraction) ? 1 : 0);
  const wholeSeconds = seconds * 1000;
  return new Date(wholeSeconds).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Resolve the `status` input. Omitted means active+pending: closed tickets
 * are usually noise for "what's open right now". A bare conversationNumber
 * lookup searches every status, because people look up old ticket numbers
 * precisely when those tickets are resolved; an explicit status always wins.
 * Arrays are de-duplicated in first-seen order.
 */
export function resolveStatuses(
  status: string | string[] | undefined,
  conversationNumber: number | undefined,
): string[] | "all" {
  if (status === undefined) {
    return conversationNumber !== undefined ? "all" : ["active", "pending"];
  }
  if (status === "all") return "all";
  return [...new Set(Array.isArray(status) ? status : [status])];
}

/** OR a list of clauses, parenthesized when there is more than one. */
function anyOf(clauses: string[]): string {
  return clauses.length === 1 ? clauses[0] : `(${clauses.join(" OR ")})`;
}

const quoted = (term: string) => `"${escapeQueryTerm(term)}"`;

/**
 * Compile every filter into a v3 Search Conversations expression: each group
 * is OR-ed internally, groups are AND-ed together. Search takes no typed
 * filters alongside `query`, so status, inbox, tags and dates become clauses
 * too. v3 Search has no default status, so the status clause is always
 * written unless every status was asked for.
 *
 * `searchTerms` matches either field, so it is the right default for "find
 * tickets mentioning X"; `contentTerms`/`subjectTerms` stay field-specific
 * and, being separate groups, AND with each other.
 */
export function buildConversationSearchQuery(
  input: ConversationFilters,
  statuses: string[] | "all",
): string {
  const parts: string[] = [];
  // A caller-supplied OR must not bind across the ANDs that follow, so the
  // raw query is always parenthesized. Every other group is self-contained.
  if (input.query) parts.push(`(${input.query})`);
  if (input.searchTerms?.length) {
    parts.push(anyOf(input.searchTerms.map((t) => `(body:${quoted(t)} OR subject:${quoted(t)})`)));
  }
  if (input.contentTerms?.length) {
    parts.push(anyOf(input.contentTerms.map((t) => `body:${quoted(t)}`)));
  }
  if (input.subjectTerms?.length) {
    parts.push(anyOf(input.subjectTerms.map((t) => `subject:${quoted(t)}`)));
  }
  if (input.customerEmail) parts.push(`email:${quoted(input.customerEmail)}`);
  if (input.customerIds?.length) {
    parts.push(anyOf(input.customerIds.map((id) => `contactId:${id}`)));
  }
  if (input.tags?.length) parts.push(anyOf(input.tags.map((t) => `tag:${quoted(t)}`)));
  if (input.inboxId) parts.push(`inboxId:${input.inboxId}`);
  if (input.assignedTo !== undefined) {
    parts.push(input.assignedTo === -1 ? "assigned:Unassigned" : `assignedId:${input.assignedTo}`);
  }
  if (input.conversationNumber !== undefined) parts.push(`number:${input.conversationNumber}`);
  if (statuses !== "all") parts.push(anyOf(statuses.map((s) => `status:${s}`)));
  if (input.createdAfter || input.createdBefore) {
    const from = input.createdAfter ? toUtcTimestamp(input.createdAfter, "createdAfter") : "*";
    const to = input.createdBefore ? toUtcTimestamp(input.createdBefore, "createdBefore") : "*";
    // createdBefore is exclusive: a conversation created at that instant is not "before" it.
    parts.push(`createdAt:[${from} TO ${to}}`);
  }
  if (input.modifiedSince) {
    parts.push(`modifiedAt:[${toUtcTimestamp(input.modifiedSince, "modifiedSince")} TO *]`);
  }
  // A raw query standing alone needs no parentheses, and they would count
  // toward the 500-character limit.
  if (parts.length === 1 && input.query) return input.query;
  return parts.join(" AND ");
}

/**
 * Whether the filters need Search Conversations: free text, a raw query, an
 * upper date bound, or "unassigned" have no List Conversations parameter, and
 * a tag containing a comma can't ride in List's comma-separated `tag`.
 */
function needsSearch(input: ConversationFilters): boolean {
  return Boolean(
    input.query ||
    input.searchTerms?.length ||
    input.contentTerms?.length ||
    input.subjectTerms?.length ||
    input.createdBefore ||
    input.assignedTo === -1 ||
    input.tags?.some((t) => t.includes(",")),
  );
}

/**
 * Plan the first request of a conversation search. List Conversations is
 * preferred: it is one rate-limit unit per page (Search counts as two) and
 * merges several statuses server-side from one comma-separated `status`.
 */
export function planConversationRequest(input: ConversationFilters): ConversationRequestPlan {
  const statuses = resolveStatuses(input.status, input.conversationNumber);
  const sorting = { sortField: input.sort, sortOrder: input.order };

  if (needsSearch(input)) {
    const query = buildConversationSearchQuery(input, statuses);
    if (query.length > MAX_SEARCH_QUERY_LENGTH) throw queryTooLong(query.length);
    return {
      endpoint: "search",
      url: V3_CONVERSATIONS_SEARCH_URL,
      params: { query, ...sorting },
      statuses,
      query,
    };
  }

  return {
    endpoint: "list",
    url: V3_CONVERSATIONS_URL,
    params: {
      status: statuses === "all" ? "all" : statuses.join(","),
      inboxId: input.inboxId,
      tag: input.tags?.join(","),
      assignedId: input.assignedTo,
      number: input.conversationNumber,
      contactId: input.customerIds?.join(","),
      email: input.customerEmail,
      createdSince: input.createdAfter && toUtcTimestamp(input.createdAfter, "createdAfter"),
      modifiedSince: input.modifiedSince && toUtcTimestamp(input.modifiedSince, "modifiedSince"),
      ...sorting,
    },
    statuses,
  };
}

// ── Customers ──────────────────────────────────────────────────────────────

export const V3_CUSTOMERS_URL = `${HELPSCOUT_API_V3_BASE}/customers`;
export const V3_CUSTOMERS_SEARCH_URL = `${HELPSCOUT_API_V3_BASE}/customers/search`;

/** Paths a customer cursor may point at (see `parseV3Cursor`). */
export const CUSTOMER_CURSOR_PATHS = ["/v3/customers", "/v3/customers/search"];

export interface CustomerFilters {
  email?: string;
  firstName?: string;
  lastName?: string;
  query?: string;
  modifiedSince?: string;
  createdSince?: string;
}

/**
 * Plan a v3 customer request. Without a `query` it is List Customers with
 * typed filters. With one it is Search Customers, which takes no other
 * parameter, so the typed filters become clauses AND-ed onto the query, the
 * way Help Scout's migration guide maps them (`modifiedSince` becomes a
 * `modifiedAt` range).
 */
export function planCustomerRequest(f: CustomerFilters): {
  url: string;
  params: Record<string, unknown>;
} {
  const modifiedSince = f.modifiedSince && toUtcTimestamp(f.modifiedSince, "modifiedSince");
  const createdSince = f.createdSince && toUtcTimestamp(f.createdSince, "createdSince");
  if (!f.query) {
    return {
      url: V3_CUSTOMERS_URL,
      params: {
        email: f.email,
        firstName: f.firstName,
        lastName: f.lastName,
        modifiedSince,
        createdSince,
      },
    };
  }
  const parts = [`(${f.query})`];
  if (f.email) parts.push(`email:${quoted(f.email)}`);
  if (f.firstName) parts.push(`firstName:${quoted(f.firstName)}`);
  if (f.lastName) parts.push(`lastName:${quoted(f.lastName)}`);
  if (modifiedSince) parts.push(`modifiedAt:[${modifiedSince} TO *]`);
  if (createdSince) parts.push(`createdAt:[${createdSince} TO *]`);
  const query = parts.length === 1 ? f.query : parts.join(" AND ");
  if (query.length > MAX_SEARCH_QUERY_LENGTH) throw queryTooLong(query.length);
  return { url: V3_CUSTOMERS_SEARCH_URL, params: { query } };
}
