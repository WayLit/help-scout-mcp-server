/**
 * Help Scout API client used inside MCP session Durable Objects.
 *
 * Token state (access + refresh + single-flight refresh) lives in the *user*
 * DO (named by email — see `HelpScoutMCP.#handleInternal` in `index.ts`), not
 * here. Session DOs are named by transport session ID by `McpAgent.serve()`,
 * so the session storage we hold a reference to here is per-session and only
 * used for response caching. Token operations RPC into the email-named user
 * DO so concurrent sessions share one refresh promise — Help Scout refresh
 * tokens are single-use, and a parallel refresh would burn one with
 * `invalid_grant`.
 */
import type { DurableObjectStorage } from "@cloudflare/workers-types";

import { logger } from "./logger";
import type { Env } from "./types";

const HELPSCOUT_API_BASE = "https://api.helpscout.net/v2";

/**
 * Base URL of Help Scout's v3 Mailbox API. Only the list and search endpoints
 * live here (v2 `GET /conversations` and `GET /customers` retire on
 * 2027-03-01); every other call stays on v2. `HelpScoutAPI.get` takes an
 * absolute URL, so v3 calls pass `${HELPSCOUT_API_V3_BASE}/...`.
 */
export const HELPSCOUT_API_V3_BASE = "https://api.helpscout.net/v3";

/**
 * Cache entries listed per round trip when invalidating. list() returns the
 * cached bodies too, so batches stay small to bound memory.
 */
const INVALIDATION_BATCH = 32;

/** Longer cache keys are hashed; Durable Object storage caps keys at 2 KiB. */
const MAX_PLAIN_CACHE_KEY_BYTES = 1024;

/**
 * One page of a v3 list or search response. v3 pages by cursor: the next page
 * is `_links.next.href`, absent on the last page. There is no total count and
 * no page number.
 */
export interface V3PageResponse<T> {
  _embedded?: Record<string, T[]>;
  _links?: {
    self?: { href: string };
    first?: { href: string };
    next?: { href: string };
  };
}

/** Matches the parts of Help Scout's v2 paginated response we care about. */
export interface PaginatedResponse<T> {
  _embedded?: Record<string, T[]>;
  _links?: {
    next?: { href: string };
    prev?: { href: string };
  };
  page?: {
    size: number;
    totalElements: number;
    totalPages: number;
    number: number;
  };
}

export type HelpScoutErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "UNAUTHORIZED"
  | "REAUTH_REQUIRED"
  | "RATE_LIMIT"
  | "UPSTREAM_ERROR";

/** Normalized API error — mirrors the stdio server's ApiError shape. */
export class HelpScoutApiError extends Error {
  constructor(
    public readonly code: HelpScoutErrorCode,
    message: string,
    public readonly status?: number,
    public readonly retryAfter?: number,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HelpScoutApiError";
  }
}

export function isHelpScoutApiError(err: unknown): err is HelpScoutApiError {
  return err instanceof HelpScoutApiError;
}

export class HelpScoutAPI {
  constructor(
    private readonly env: Env,
    private readonly storage: DurableObjectStorage,
    public readonly userEmail: string,
  ) {}

  // ── Token RPC into the user DO ─────────────────────────────────────────

  /**
   * Look up the user DO stub. The user DO is named by email and holds the
   * canonical token record + single-flight refresh; this session DO is named
   * by transport session ID and never reads/writes tokens directly.
   */
  private getUserDoStub(): { fetch: (input: string, init?: RequestInit) => Promise<Response> } {
    const id = this.env.MCP_OBJECT.idFromName(this.userEmail);
    return this.env.MCP_OBJECT.get(id);
  }

  /** True if the user DO has tokens with at least 60s of life left. */
  async hasValidTokens(): Promise<boolean> {
    const stub = this.getUserDoStub();
    const res = await stub.fetch("https://internal/has-valid-tokens");
    if (!res.ok) return false;
    const json = (await res.json()) as { valid: boolean };
    return Boolean(json.valid);
  }

  /**
   * Fetch a usable access token from the user DO. `forceRefresh: true` makes
   * the user DO refresh even if the stored token still looks live — used on a
   * 401 from Help Scout, in case the token was revoked early.
   */
  private async fetchAccessToken(forceRefresh: boolean): Promise<string> {
    const stub = this.getUserDoStub();
    const res = await stub.fetch("https://internal/get-access-token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ forceRefresh }),
    });
    if (res.status === 401) {
      throw new HelpScoutApiError(
        "REAUTH_REQUIRED",
        "Help Scout authentication required. Please re-authenticate.",
        401,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new HelpScoutApiError(
        "UPSTREAM_ERROR",
        `Failed to load Help Scout access token (${res.status}): ${text}`,
        res.status,
      );
    }
    const json = (await res.json()) as { accessToken: string };
    return json.accessToken;
  }

  // ── Request pipeline ───────────────────────────────────────────────────

  /**
   * Default cache TTL by endpoint family, mirroring stdio:
   *   /mailboxes  → 24h
   *   /conversations, /threads → 5min
   *   everything else → 5min
   * Pass `cacheOptions: { ttl: 0 }` to bypass cache for a single call.
   */
  private getDefaultCacheTtlSeconds(endpoint: string): number {
    if (endpoint.includes("/mailboxes")) return 86_400;
    if (endpoint.includes("/conversations")) return 300;
    if (endpoint.includes("/threads")) return 300;
    return 300;
  }

  private async getCached<T>(cacheKey: string): Promise<T | undefined> {
    const entry = await this.storage.get<{ value: T; expiresAt: number }>(cacheKey);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      await this.storage.delete(cacheKey);
      return undefined;
    }
    return entry.value;
  }

  private async setCached<T>(cacheKey: string, value: T, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    await this.storage.put(cacheKey, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  /**
   * Stable cache key per endpoint+params. Per-user is implicit (each user has
   * their own DO).
   *
   * A percent-encoded v3 search href can push a plain key past Durable Object
   * storage's 2 KiB key limit, and the failed cache write would fail the
   * request, so a long key's variable part (params and any query string) is
   * hashed. Short keys keep their plain form: changing it would strand every
   * existing entry, since expiry is only enforced when an exact key is read.
   * The path stays in clear either way, which is what lets
   * `invalidateEndpointCache` find every variant by prefix.
   */
  private async buildCacheKey(endpoint: string, params?: Record<string, unknown>): Promise<string> {
    const paramStr = params ? JSON.stringify(params, Object.keys(params).sort()) : "";
    const plain = `cache:GET:${endpoint}:${paramStr}`;
    if (new TextEncoder().encode(plain).length <= MAX_PLAIN_CACHE_KEY_BYTES) return plain;
    const q = endpoint.indexOf("?");
    const path = q === -1 ? endpoint : endpoint.slice(0, q);
    const variable = (q === -1 ? "" : endpoint.slice(q)) + paramStr;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(variable));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `cache:GET:${path}:#${hex}`;
  }

  /**
   * GET a Help Scout endpoint. `endpoint` may be a path relative to /v2
   * (e.g. "/conversations") or an absolute URL.
   */
  async get<T>(
    endpoint: string,
    params?: Record<string, unknown>,
    cacheOptions?: { ttl?: number },
  ): Promise<T> {
    const cacheKey = await this.buildCacheKey(endpoint, params);
    const cached = await this.getCached<T>(cacheKey);
    if (cached !== undefined) return cached;

    const url = this.buildUrl(endpoint, params);
    const { data } = await this.executeWithRetry<T>(url, { method: "GET" });

    const ttl = cacheOptions?.ttl ?? this.getDefaultCacheTtlSeconds(endpoint);
    await this.setCached(cacheKey, data, ttl);
    return data;
  }

  /**
   * PATCH a Help Scout endpoint with a JSON body. Used for writes (e.g. the
   * conversation JSONPatch endpoint). Responses are never cached, and we
   * invalidate any cached GET for the same endpoint so a follow-up read does
   * not return pre-write state. `endpoint` may be a /v2-relative path or an
   * absolute URL.
   */
  async patch<T = unknown>(endpoint: string, body: unknown): Promise<T> {
    const url = this.buildUrl(endpoint);
    const { data } = await this.executeWithRetry<T>(url, { method: "PATCH", body });
    await this.invalidateEndpointCache(endpoint);
    return data;
  }

  /**
   * POST a Help Scout endpoint with a JSON body. Used for creation endpoints
   * (new conversation, new reply thread) that return 201 with an empty body —
   * the created resource's ID comes back in response headers, so callers get
   * both the parsed body and the raw `Headers`. Invalidates the cache for
   * `endpoint` by default; pass `invalidate` when the write should evict a
   * different (e.g. parent) endpoint's cached GETs instead.
   */
  async post<T = unknown>(
    endpoint: string,
    body: unknown,
    opts?: { invalidate?: string[] },
  ): Promise<{ data: T; headers: Headers }> {
    const url = this.buildUrl(endpoint);
    const result = await this.executeWithRetry<T>(url, { method: "POST", body });
    // The write already happened upstream: a cache failure must not report it
    // as failed, or the caller retries and creates a duplicate. One family at
    // a time, so their batches never sit in memory together.
    for (const target of opts?.invalidate ?? [endpoint]) {
      try {
        await this.invalidateEndpointCache(target);
      } catch (err) {
        logger.warn("Cache invalidation after POST failed", {
          endpoint: target,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result;
  }

  /**
   * Drop every cached GET keyed to this endpoint (any param combination).
   * v3 next pages are fetched by absolute href, with their params in the URL,
   * so their plain keys are matched by the `endpoint?` prefix as well.
   */
  private async invalidateEndpointCache(endpoint: string): Promise<void> {
    for (const prefix of [`cache:GET:${endpoint}:`, `cache:GET:${endpoint}?`]) {
      // In batches: list() returns values too, and entries linger until their
      // exact key is read, so one unbounded list could load a lot of bodies.
      // Deleting each batch means the next list starts over from the front.
      while (true) {
        const batch = await this.storage.list({ prefix, limit: INVALIDATION_BATCH });
        if (batch.size === 0) break;
        await this.storage.delete([...batch.keys()]);
        if (batch.size < INVALIDATION_BATCH) break;
      }
    }
  }

  /**
   * Execute a GET with exponential backoff on transient errors (network, 5xx, 429).
   * Honors `Retry-After` for rate limits. After retries exhaust, throws a
   * normalized HelpScoutApiError.
   *
   * 401 handling: at most one forced refresh per request. If a second 401
   * arrives after a fresh token, fail with UNAUTHORIZED rather than spinning
   * the refresh loop and burning refresh tokens.
   */
  private async executeWithRetry<T>(
    url: string,
    init: { method: string; body?: unknown },
    maxRetries = 3,
  ): Promise<{ data: T; headers: Headers }> {
    const baseDelayMs = 1_000;
    const maxDelayMs = 10_000;
    const hasBody = init.body !== undefined;
    const serializedBody = hasBody ? JSON.stringify(init.body) : undefined;

    let attempt = 0;
    let forcedRefreshAttempted = false;
    while (true) {
      const token = await this.fetchAccessToken(false);
      let res: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        };
        if (hasBody) headers["Content-Type"] = "application/json";
        res = await fetch(url, {
          method: init.method,
          headers,
          body: serializedBody,
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        // Network error / timeout — retry if we have attempts left.
        if (attempt < maxRetries) {
          await this.sleep(this.calculateBackoff(attempt, baseDelayMs, maxDelayMs));
          attempt++;
          continue;
        }
        throw new HelpScoutApiError(
          "UPSTREAM_ERROR",
          `Help Scout request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // 401 — force a refresh and retry once. Bail on the second 401 so we
      // don't spin forever burning refresh tokens.
      if (res.status === 401) {
        if (forcedRefreshAttempted) {
          throw new HelpScoutApiError(
            "UNAUTHORIZED",
            "Help Scout rejected the access token after a forced refresh.",
            401,
          );
        }
        forcedRefreshAttempted = true;
        await this.fetchAccessToken(true);
        continue;
      }

      // Retryable: 429 or 5xx.
      if ((res.status === 429 || (res.status >= 500 && res.status < 600)) && attempt < maxRetries) {
        let delay: number;
        if (res.status === 429) {
          const retryAfter = parseInt(res.headers.get("Retry-After") ?? "60", 10);
          delay = Math.min(retryAfter * 1000, maxDelayMs);
        } else {
          delay = this.calculateBackoff(attempt, baseDelayMs, maxDelayMs);
        }
        await this.sleep(delay);
        attempt++;
        continue;
      }

      if (!res.ok) {
        throw await this.transformError(res);
      }

      const text = await res.text();
      if (!text) return { data: {} as T, headers: res.headers };
      try {
        return { data: JSON.parse(text) as T, headers: res.headers };
      } catch {
        throw new HelpScoutApiError(
          "UPSTREAM_ERROR",
          "Help Scout returned a non-JSON response",
          res.status,
        );
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  private calculateBackoff(attempt: number, baseDelay: number, maxDelay: number): number {
    const exp = baseDelay * Math.pow(2, attempt);
    const jitter = Math.random() * 0.1 * exp;
    return Math.min(exp + jitter, maxDelay);
  }

  private buildUrl(endpoint: string, params?: Record<string, unknown>): string {
    return buildHelpScoutUrl(endpoint, params);
  }

  private async transformError(res: Response): Promise<HelpScoutApiError> {
    let bodyText = "";
    try {
      bodyText = await res.text();
    } catch {
      /* ignore */
    }
    const status = res.status;
    const message = bodyText || res.statusText || `HTTP ${status}`;
    if (status === 401 || status === 403) {
      return new HelpScoutApiError("UNAUTHORIZED", message, status);
    }
    if (status === 404) {
      return new HelpScoutApiError("NOT_FOUND", message, status);
    }
    if (status === 429) {
      const retryAfter = Number(res.headers.get("Retry-After") ?? "60");
      return new HelpScoutApiError("RATE_LIMIT", message, status, retryAfter);
    }
    if (status >= 400 && status < 500) {
      return new HelpScoutApiError("INVALID_INPUT", message, status);
    }
    return new HelpScoutApiError("UPSTREAM_ERROR", message, status);
  }
}

/**
 * Build a request URL: `endpoint` is a path relative to /v2 or an absolute URL.
 * Undefined, null and empty-string params are dropped (v3 rejects a blank
 * value with 400); arrays repeat the key.
 */
export function buildHelpScoutUrl(endpoint: string, params?: Record<string, unknown>): string {
  const base = endpoint.startsWith("http")
    ? endpoint
    : `${HELPSCOUT_API_BASE}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
  const url = new URL(base);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) url.searchParams.append(k, String(item));
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}
