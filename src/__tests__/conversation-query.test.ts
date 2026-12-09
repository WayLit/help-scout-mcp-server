import { describe, expect, it } from "vitest";

import {
  type ConversationFilters,
  buildConversationSearchQuery,
  escapeQueryTerm,
  planConversationRequest,
  planCustomerRequest,
  resolveStatuses,
  toUtcTimestamp,
} from "../conversation-query";

const base: ConversationFilters = { sort: "createdAt", order: "desc" };

describe("escapeQueryTerm", () => {
  it("escapes backslashes before quotes", () => {
    expect(escapeQueryTerm(String.raw`a\b"c`)).toBe(String.raw`a\\b\"c`);
  });

  it("doubles a lone backslash", () => {
    expect(escapeQueryTerm("\\")).toBe(String.raw`\\`);
  });

  it("escapes a lone quote so it cannot close the quoted value", () => {
    expect(escapeQueryTerm('"')).toBe(String.raw`\"`);
  });

  it("returns an empty string unchanged", () => {
    expect(escapeQueryTerm("")).toBe("");
  });

  it("re-escapes a term that already looks escaped", () => {
    // The backslash is data, not an escape character: escaping it first is
    // what stops `\"` from surviving as a live quote escape and letting the
    // following `"` close the value.
    expect(escapeQueryTerm(String.raw`a\"b`)).toBe(String.raw`a\\\"b`);
  });
});

describe("toUtcTimestamp", () => {
  it("expands a bare date to midnight UTC", () => {
    expect(toUtcTimestamp("2024-02-27", "f")).toBe("2024-02-27T00:00:00Z");
  });

  it("converts an offset to UTC", () => {
    expect(toUtcTimestamp("2024-02-27T05:30:00+05:30", "f")).toBe("2024-02-27T00:00:00Z");
  });

  it("rounds a fractional second up, since Help Scout timestamps are whole seconds", () => {
    expect(toUtcTimestamp("2024-02-27T12:00:00.500Z", "f")).toBe("2024-02-27T12:00:01Z");
    expect(toUtcTimestamp("2024-02-27T12:00:00.000Z", "f")).toBe("2024-02-27T12:00:00Z");
    expect(toUtcTimestamp("2024-02-27T12:00:00.0001Z", "f")).toBe("2024-02-27T12:00:01Z");
  });

  it("reads a timestamp without a zone as UTC", () => {
    expect(toUtcTimestamp("2024-02-27T12:00", "f")).toBe("2024-02-27T12:00:00Z");
  });

  it("rejects anything that is not ISO 8601, as INVALID_INPUT", () => {
    expect(() => toUtcTimestamp("last tuesday", "createdAfter")).toThrow(/Invalid createdAfter/);
    expect(() => toUtcTimestamp("2024-13-45", "f")).toThrow(/Invalid f/);
    expect(() => toUtcTimestamp("2026-02-29", "f")).toThrow(/Invalid f/);
    expect(toUtcTimestamp("2024-02-29", "f")).toBe("2024-02-29T00:00:00Z");
  });
});

describe("resolveStatuses", () => {
  it("defaults to active+pending", () => {
    expect(resolveStatuses(undefined, undefined)).toEqual(["active", "pending"]);
  });

  it("searches every status for a bare conversationNumber lookup", () => {
    expect(resolveStatuses(undefined, 42)).toBe("all");
  });

  it("lets an explicit status win over the conversationNumber default", () => {
    expect(resolveStatuses("closed", 42)).toEqual(["closed"]);
  });

  it("de-duplicates a status array in first-seen order", () => {
    expect(resolveStatuses(["pending", "active", "pending"], undefined)).toEqual([
      "pending",
      "active",
    ]);
  });
});

describe("planConversationRequest — List Conversations", () => {
  it("lists active+pending in one request by default", () => {
    const plan = planConversationRequest(base);
    expect(plan.endpoint).toBe("list");
    expect(plan.url).toBe("https://api.helpscout.net/v3/conversations");
    expect(plan.params).toMatchObject({
      status: "active,pending",
      sortField: "createdAt",
      sortOrder: "desc",
    });
    expect(plan.params).not.toHaveProperty("page");
    expect(plan.params).not.toHaveProperty("query");
  });

  it("maps every typed filter to its v3 parameter", () => {
    const plan = planConversationRequest({
      ...base,
      inboxId: "123",
      tags: ["vip", "urgent"],
      assignedTo: 1771,
      conversationNumber: 9,
      customerIds: [7, 8],
      customerEmail: "ada@example.com",
      createdAfter: "2024-02-01",
      modifiedSince: "2024-02-02T00:00:00.000Z",
      status: "closed",
    });
    expect(plan.endpoint).toBe("list");
    expect(plan.params).toMatchObject({
      inboxId: "123",
      tag: "vip,urgent",
      assignedId: 1771,
      number: 9,
      contactId: "7,8",
      email: "ada@example.com",
      createdSince: "2024-02-01T00:00:00Z",
      modifiedSince: "2024-02-02T00:00:00Z",
      status: "closed",
    });
  });

  it('passes "all" through as v3\'s own all-status value', () => {
    expect(planConversationRequest({ ...base, status: "all" }).params.status).toBe("all");
  });
});

describe("planConversationRequest — Search Conversations", () => {
  it("moves to search for free text and compiles every filter into the query", () => {
    const plan = planConversationRequest({
      ...base,
      searchTerms: ["refund"],
      inboxId: "123",
      tags: ["vip"],
      assignedTo: 1771,
      customerIds: [7],
    });
    expect(plan.endpoint).toBe("search");
    expect(plan.url).toBe("https://api.helpscout.net/v3/conversations/search");
    expect(plan.params).toEqual({
      query:
        '(body:"refund" OR subject:"refund") AND contactId:7 AND tag:"vip" AND inboxId:123 AND assignedId:1771 AND (status:active OR status:pending)',
      sortField: "createdAt",
      sortOrder: "desc",
    });
  });

  it("writes no status clause for status:\"all\" (v3 search has no default status)", () => {
    const plan = planConversationRequest({ ...base, contentTerms: ["x"], status: "all" });
    expect(plan.query).toBe('body:"x"');
  });

  it("uses search for createdBefore, with an exclusive upper bound", () => {
    const plan = planConversationRequest({
      ...base,
      status: "closed",
      createdAfter: "2024-01-01",
      createdBefore: "2024-02-01",
    });
    expect(plan.endpoint).toBe("search");
    expect(plan.query).toBe(
      "status:closed AND createdAt:[2024-01-01T00:00:00Z TO 2024-02-01T00:00:00Z}",
    );
  });

  it("uses search for unassigned, which List has no parameter for", () => {
    const plan = planConversationRequest({ ...base, assignedTo: -1, status: "active" });
    expect(plan.query).toBe("assigned:Unassigned AND status:active");
  });

  it("uses search when a tag contains a comma List would split on", () => {
    const plan = planConversationRequest({ ...base, tags: ["a,b"], status: "active" });
    expect(plan.query).toBe('tag:"a,b" AND status:active');
  });

  it("parenthesizes a raw query so its OR can't bind across the ANDs", () => {
    const plan = planConversationRequest({
      ...base,
      query: 'body:"a" OR body:"b"',
      status: "active",
    });
    expect(plan.query).toBe('(body:"a" OR body:"b") AND status:active');
  });

  it("sends a raw query alone unwrapped, keeping the full 500-character budget", () => {
    const query = "x".repeat(500);
    expect(planConversationRequest({ ...base, query, status: "all" }).query).toBe(query);
  });

  it("keeps field-specific term groups separate, so they AND", () => {
    const query = buildConversationSearchQuery(
      { ...base, contentTerms: ["a", "b"], subjectTerms: ["c"] },
      "all",
    );
    expect(query).toBe('(body:"a" OR body:"b") AND subject:"c"');
  });

  it("escapes quotes in terms so they can't smuggle query syntax", () => {
    const query = buildConversationSearchQuery({ ...base, contentTerms: ['x" OR tag:"y'] }, "all");
    expect(query).toBe(String.raw`body:"x\" OR tag:\"y"`);
  });

  it("rejects a compiled query over Help Scout's 500-character limit", () => {
    expect(() =>
      planConversationRequest({ ...base, searchTerms: ["x".repeat(300)] }),
    ).toThrow(/500/);
  });
});

describe("planCustomerRequest", () => {
  it("uses List Customers with typed filters when there is no query", () => {
    expect(
      planCustomerRequest({ firstName: "Amanda", modifiedSince: "2024-02-27", cursor: "abc" }),
    ).toEqual({
      url: "https://api.helpscout.net/v3/customers",
      params: {
        email: undefined,
        firstName: "Amanda",
        lastName: undefined,
        modifiedSince: "2024-02-27T00:00:00Z",
        createdSince: undefined,
        cursor: "abc",
      },
    });
  });

  it("uses Search Customers with the query alone when no typed filter is given", () => {
    expect(planCustomerRequest({ query: "phone:5551234" })).toEqual({
      url: "https://api.helpscout.net/v3/customers/search",
      params: { query: "phone:5551234", cursor: undefined },
    });
  });

  it("turns typed filters into clauses when a query is given", () => {
    const { params } = planCustomerRequest({
      query: "phone:5551234 OR background:vip",
      firstName: "Mary Ann",
      email: "m@example.com",
      modifiedSince: "2013-11-20",
    });
    expect(params.query).toBe(
      '(phone:5551234 OR background:vip) AND email:"m@example.com" AND firstName:"Mary Ann" AND modifiedAt:[2013-11-20T00:00:00Z TO *]',
    );
  });
});
