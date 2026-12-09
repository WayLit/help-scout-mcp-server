# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Optional error reporting to Sentry: set the `SENTRY_DSN` secret and
  uncaught errors and unexpected tool errors are reported, with PII redacted
  and no credentials or request content. Without it nothing is sent.

### Changed

- Conversation and customer listing and search now use Help Scout's v3 API.
  Help Scout retires the v2 `GET /v2/conversations` and `GET /v2/customers`
  endpoints on 2027-03-01, after which they return an error.
  - `searchConversations` uses v3 List Conversations for typed filters and
    v3 Search Conversations when it needs `searchTerms`, `contentTerms`,
    `subjectTerms`, `query`, `createdBefore` or `assignedTo: -1`. Several
    statuses are now one request (v3 takes a comma-separated `status`) instead
    of a client-side merge, and `createdBefore` is applied by Help Scout
    instead of filtering the fetched page.
  - `nextCursor` is a new opaque cursor. Page numbers, v2 page URLs and the
    old merged multi-status cursors are rejected; drop the cursor to start
    over. The cursor carries the search's filters, so other filter inputs are
    ignored while paging.
  - `pagination` is now `{ returned, hasMore }`. v3 has no total counts, so
    `totalAvailable` and `totalByStatus` are gone.
  - `sort` accepts only `createdAt`, `modifiedAt`, `number` and
    `waitingSince`, the fields v3 can sort by.
  - Raw `query` uses v3 search syntax: `inbox`/`inboxId` replace
    `mailbox`/`mailboxid`, and `contactId` replaces `customerIds`.
  - `inboxId` must be numeric.
  - `listCustomers` takes `email`, `createdSince` and `cursor` instead of
    `page`, `sortField` and `sortOrder`. A `page` above 1, or a sort other
    than v3's fixed newest-created-first, returns an error. Customer cursors
    are opaque too and carry their search's filters. A `query` uses v3 Search Customers, with the other filters
    AND-ed onto it.
  - `searchCustomersByEmail` with a `query` now uses v3 Search Customers.
    v3 List Customers rejects `query`, so these calls previously failed.
  - The `helpscout://conversations` resource reads v3: `inboxId` replaces
    `mailbox` (still accepted), and `cursor` (the previous read's
    `nextCursor`) replaces `page`.

- `OAUTH_ALLOWED_REDIRECT_HOSTS` is no longer set in `wrangler.jsonc` or
  `wrangler.custom.jsonc.example`. As a committed var, every deploy reset it to
  `claude.ai`, discarding hosts added in the dashboard, and it clashed with the
  `wrangler secret put` setup the docs describe. Deployments that relied on the
  committed `claude.ai` default must now set it themselves; without it, only
  loopback redirects are accepted.

### Removed

- `searchConversations` `folderId` and `emailDomain`, and `listCustomers`
  `mailbox`: v3 can't filter by folder, by email domain, or customers by
  inbox. Passing one returns an `INVALID_INPUT` error instead of being
  dropped silently, which would widen the results.

## [3.0.0] - 2026-08-25

Consolidates the mailbox conversation-search surface: four overlapping search
tools collapse into one `searchConversations`, and `searchInboxes` folds into
`listAllInboxes`. The mailbox connector goes from 24 tools to 20 (measured
serialized surface: ~3,220 approximate tokens).

The Docs connector (`/docs/mcp`) is unchanged.

### Removed

This is a breaking tool-surface change. Removed names are **not** aliased —
`2.0.0` set the precedent of dropping removed names rather than shimming them.

| Change | Migration |
|---|---|
| `advancedConversationSearch` removed | Use `searchConversations` with `contentTerms`/`subjectTerms`/`customerEmail`/`emailDomain`/`tags` |
| `comprehensiveConversationSearch` removed | Use `searchConversations` with `searchTerms` and `status` as an array. `searchTerms` matches the subject **or** the body, which is what the old `searchIn: ["both"]` default did; reach for `contentTerms`/`subjectTerms` only where `searchIn` narrowed to one field, since passing both AND-s them |
| `structuredConversationFilter` removed | Use `searchConversations` with `assignedTo`/`folderId`/`customerIds`/`conversationNumber` |
| `searchInboxes` removed | Use `listAllInboxes` with `query` |
| `resultsByStatus` output shape dropped | Flat `results` plus `pagination.totalByStatus` carries the same information |
| `timeframeDays` dropped | No implicit 60-day window; pass `createdAfter` explicitly |
| `limitPerStatus` dropped | `limit` caps the merged result set |
| `tag` (singular) dropped | Use `tags: ["urgent"]` |
| `sortBy`/`sortOrder` dropped | Use `sort`/`order`, which gain the full 9-value sort enum |
| `searchInboxes` output keys | `results`/`totalFound` → `inboxes`/`totalInboxes`; `totalAvailable` retained |

The `structuredConversationFilter` "must use at least one unique field" guard
is dropped: the merged tool always has a bounded default (active+pending,
sorted, `limit` 50), so an unfiltered structural scan is no longer reachable.

### Added

- **`searchTerms[]`** on `searchConversations` — matches a term in either the
  subject or the body, which is the right default for "find tickets mentioning
  X". `contentTerms`/`subjectTerms` remain for narrowing to one field, and AND
  with each other.
- **A `conversationNumber` lookup now searches every status automatically.**
  Looking up a ticket by number is an identity lookup, not a "what's open right
  now" browse — people reach for an old ticket number precisely when the ticket
  is closed. Passing `conversationNumber` without `status` resolves to `"all"`;
  an explicit `status` still wins.

### Changed

- Omitting `status` searches `active` and `pending` in parallel and merges the
  results, deliberately excluding `closed` as noise. Pass a status, an array of
  statuses to sweep and merge, or `"all"` to widen.
- On a multi-status search, `sort`/`order` apply across the merged window
  rather than globally: each status is paginated independently, so only the
  fetched rows can be ordered together. Rows whose payload omits the sort field
  keep a round-robin interleave of the per-status results, so no single status
  can consume the whole `limit`.
- A multi-status `searchConversations` now returns an **opaque** `nextCursor`
  instead of a page number, because one page number cannot describe several
  independently-paginated statuses. Pass it back unchanged; a plain page number
  still works and still means "page N of every status". Single-status searches
  are unaffected and keep returning Help Scout's own page URL. The cursor is
  tied to the search that issued it: replaying it with a different `limit`, or
  against a different set of statuses, is rejected as `INVALID_INPUT` rather
  than resuming at the wrong row or silently mixing a resumed status with a
  restarted one.

### Fixed

- **A multi-status search no longer drops the rows its merged window truncated
  away** ([#79]). Every status was advanced a full upstream page even though
  only part of each page fit inside `limit`, so the remainder was returned by
  no page at all — a default `limit: 50` sweep of `active`+`pending` could
  strand 50 conversations per page, with `pagination.totalAvailable` still
  reporting the full total. The cursor now records a resume position per
  status, so each one continues exactly where the previous response stopped.
- **Each status's final page is reachable again** on a multi-status search. The
  "is there another page" test compared `page.number + 1` against `totalPages`,
  but Help Scout's `page.number` is 1-based, so a status sitting on page N-1 of
  N reported itself finished and its last page was never fetched.

## [2.0.0] - 2026-08-24

Released as a GitHub release. See the release notes for details.

[#79]: https://github.com/WayLit/help-scout-mcp-server/issues/79

[3.0.0]: https://github.com/WayLit/help-scout-mcp-server/compare/v2.0.0...v3.0.0
[2.0.0]: https://github.com/WayLit/help-scout-mcp-server/releases/tag/v2.0.0
