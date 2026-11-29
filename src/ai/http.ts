// HTTP helpers shared by the access point adapters: timeout, error classification
// and diagnostics that never hold the words of a provider.

import { DIAGNOSTICS, httpDiagnostic, networkDiagnostic, timeoutDiagnostic } from "../core/diagnostics";
import { AccessPointError, MAX_COOLDOWN_MS, REQUEST_TIMEOUT_MS, SETUP_STATUSES } from "../core/chain";
import { SendCancelled } from "../core/ports";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Retry-After as milliseconds from now: a number of seconds or an HTTP date, at
 * least a second and at most a day. Null when absent or invalid.
 */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null || value.trim() === "") {
    return null;
  }
  const seconds = Number(value);
  const wait = Number.isFinite(seconds) ? (seconds >= 0 ? seconds * 1000 : Number.NaN) : Date.parse(value) - now;
  if (Number.isNaN(wait)) {
    return null;
  }
  // A huge number of seconds overflows to Infinity, which could not be stored.
  return Math.min(MAX_COOLDOWN_MS, Math.max(1000, Math.round(wait)));
}

/** The machine-readable error code of a JSON error body, or "". */
export function errorCodeFromBody(body: unknown): string {
  if (typeof body !== "object" || body === null) {
    return "";
  }
  const record = body as Record<string, unknown>;
  if (typeof record.error === "string") {
    return record.error;
  }
  if (typeof record.error === "object" && record.error !== null) {
    const inner = record.error as Record<string, unknown>;
    if (typeof inner.code === "string") {
      return inner.code;
    }
    if (typeof inner.type === "string") {
      return inner.type;
    }
  }
  return "";
}

/** The documented error codes of the ChatGPT plan, each of which the plan adapter maps to a failure of its own. */
const PLAN_ERROR_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_unavailable",
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_invalid_user",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_unsupported_capability",
  "chatpass_v2_scope_not_authorized",
] as const;

/**
 * Error codes of the supported providers that may be kept with a failure. A provider's own text can quote the mail it
 * was sent, so what is kept of a failed request (the last error of the service, the log) is only the HTTP status, one
 * of these codes and the add-on's own words.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  // OpenAI and compatible servers.
  "invalid_api_key",
  "invalid_request_error",
  "insufficient_quota",
  "rate_limit_exceeded",
  "model_not_found",
  "context_length_exceeded",
  "billing_hard_limit_reached",
  "server_error",
  "unsupported_country_region_territory",
  // Anthropic.
  "authentication_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  "billing_error",
  // OAuth, for the ChatGPT sign-in: the token endpoint, and the authorization answer of the callback.
  "invalid_grant",
  "invalid_client",
  "invalid_request",
  "invalid_scope",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
  "temporarily_unavailable",
  "interaction_required",
  "login_required",
  "consent_required",
  "account_selection_required",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  // The ChatGPT plan.
  ...PLAN_ERROR_CODES,
]);

/** The provider's error code when it is exactly one the add-on knows, otherwise "". Never the provider's free text. */
export function knownErrorCode(code: string): string {
  return KNOWN_ERROR_CODES.has(code) ? code : "";
}

/**
 * Maps an HTTP error status to a chain failure (design section 8.2):
 * 401 and 403 need attention, 429 and 402 are quota errors, 400, 404 and 422 say that the request is wrong whatever it
 * carries (both kinds need attention when the built-in sample fails too), everything else moves on.
 * The diagnostic holds the status and a known error code of the provider, never its message.
 */
export function statusError(status: number, body: unknown, retryAfter: string | null, now: number): AccessPointError {
  const message = httpDiagnostic(status, knownErrorCode(errorCodeFromBody(body)));
  if (status === 401 || status === 403) {
    return new AccessPointError("auth", message, null, status);
  }
  if (status === 429 || status === 402) {
    return new AccessPointError("quota", message, parseRetryAfter(retryAfter, now), status);
  }
  if (SETUP_STATUSES.includes(status)) {
    return new AccessPointError("setup", message, null, status);
  }
  return new AccessPointError("transient", message, null, status);
}

interface HttpResult {
  status: number;
  ok: boolean;
  /** Parsed JSON, or the raw text when the body is not JSON. */
  body: unknown;
  retryAfter: string | null;
}

/** No answer that an access point or the sign-in needs comes near this size. */
export const RESPONSE_LIMIT_BYTES = 4 * 1024 * 1024;

/** Reads a response body as text. Fails as a transient error when it is larger than the limit. */
export async function readText(response: Response, limit: number = RESPONSE_LIMIT_BYTES): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return text + decoder.decode();
      }
      size += value.byteLength;
      if (size > limit) {
        throw new AccessPointError("transient", DIAGNOSTICS.tooLarge);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Reads a response body as JSON, or as the raw text when it is not JSON. */
export async function readBody(response: Response): Promise<unknown> {
  const text = await readText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The language every request asks for: the user's own list of languages is no business of an AI service. */
const REQUEST_LANGUAGE = "en";

/**
 * The User-Agent of a request to an AI service or the sign-in, made from Thunderbird's own: the name and the major
 * version only, for example "Mozilla/5.0 Thunderbird/153". The operating system and the exact version, which
 * Thunderbird's own User-Agent names, are no business of an AI service either.
 */
export function requestUserAgent(own: string): string {
  const major = /\bThunderbird\/(\d+)/.exec(own)?.[1] ?? /\brv:(\d+)/.exec(own)?.[1];
  return major === undefined ? "Mozilla/5.0 Thunderbird" : `Mozilla/5.0 Thunderbird/${major}`;
}

export const REQUEST_USER_AGENT = requestUserAgent(typeof navigator === "undefined" ? "" : navigator.userAgent);

/**
 * What every request to an AI service or the sign-in carries: no cookies or stored logins of Thunderbird
 * (`credentials: "omit"`), "en" in place of the user's list of languages, the User-Agent above in place of
 * Thunderbird's own, and no Referer (`referrerPolicy: "no-referrer"`). Plain header objects stay plain.
 */
export function privateInit(init: RequestInit = {}): RequestInit {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });
  headers["accept-language"] = REQUEST_LANGUAGE;
  headers["user-agent"] = REQUEST_USER_AGENT;
  return { ...init, headers, credentials: "omit", referrerPolicy: "no-referrer" };
}

/** Asked right before a request that carries the mail: when the answer is false, nothing is sent. */
export async function confirmSend(beforeSend: (() => Promise<boolean>) | undefined): Promise<void> {
  if (beforeSend !== undefined && !(await beforeSend())) {
    throw new SendCancelled();
  }
}

/**
 * Sends a request and reads the whole response within the timeout. Network errors
 * and timeouts become transient failures. A redirect fails too, unless the caller
 * asks for one: the address was checked, the place it redirects to was not.
 */
export async function request(
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<HttpResult> {
  return withTimeout(timeoutMs, async (signal) => {
    const response = await fetchFn(url, privateInit({ redirect: NO_REDIRECT, ...init, signal }));
    return {
      status: response.status,
      ok: response.ok,
      body: await readBody(response),
      retryAfter: response.headers.get("retry-after"),
    };
  });
}

/** Runs an operation with an abort signal that fires after the timeout. */
export async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (error instanceof AccessPointError || error instanceof SendCancelled) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new AccessPointError("transient", timeoutDiagnostic(Math.round(timeoutMs / 1000)));
    }
    throw new AccessPointError("transient", networkDiagnostic(error instanceof Error ? error.message : String(error)));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A POST carries the mail payload or a token. A redirect would send it again to an
 * address that was never checked against the https rule, the consent or the host
 * permission, so it fails as a network error instead.
 */
export const NO_REDIRECT: RequestRedirect = "error";

export function postJson(
  fetchFn: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs?: number,
): Promise<HttpResult> {
  return request(
    fetchFn,
    url,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: NO_REDIRECT,
    },
    timeoutMs,
  );
}

export function postForm(
  fetchFn: FetchLike,
  url: string,
  fields: Record<string, string>,
  timeoutMs?: number,
): Promise<HttpResult> {
  return request(
    fetchFn,
    url,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
      redirect: NO_REDIRECT,
    },
    timeoutMs,
  );
}

/**
 * Endpoints on loopback addresses may use http. All others must use https. An address with a user name or a
 * password is refused ("secret"): a key belongs in the key field, never in an address that is exported. An address
 * must name one server: a host with "*" (also written as %2A), which a host permission would read as every server of
 * a domain or every server at all, or with an empty label, is not valid.
 */
export function validateEndpoint(raw: string): { ok: true; url: URL } | { ok: false; reason: "invalid" | "insecure" | "secret" } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "secret" };
  }
  if (!isConcreteHost(url.hostname)) {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol === "https:") {
    return { ok: true, url };
  }
  if (url.protocol === "http:") {
    return isLoopbackHost(url.hostname) ? { ok: true, url } : { ok: false, reason: "insecure" };
  }
  return { ok: false, reason: "invalid" };
}

/**
 * True for a host name that names one server: not empty, no "*", which a match pattern reads as any host, and no empty
 * label (".example.com", "a..example.com"); the dot that ends a fully qualified name is one.
 */
export function isConcreteHost(hostname: string): boolean {
  return hostname !== "" && !hostname.includes("*") && !/^\.|\.\./.test(hostname);
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/**
 * The host permission pattern for an endpoint, for example https://api.openai.com/*. Only for one server: a host
 * that is not one is refused here too, so that no request for every host can be built from an address.
 */
export function originPattern(url: URL): string {
  if (!isConcreteHost(url.hostname)) {
    throw new TypeError("the address names no single server");
  }
  return `${url.protocol}//${url.hostname}/*`;
}

/**
 * True for the host permission of one AI service as the add-on builds it: https on one server, or a loopback address
 * over http. A pattern for many servers is never one.
 */
export function isServicePattern(origin: string): boolean {
  return /^https:\/\/[^*/?#@\s]+\/\*$/.test(origin) || origin === "http://localhost/*" || origin === "http://127.0.0.1/*";
}

/**
 * The address a request is posted to, as fetch sends it: valid by the rules above, with its fragment, which never
 * leaves the computer, dropped. Null when it is not valid. The consent dialog names this address, the agreement
 * holds it and the request goes to it.
 */
export function requestAddress(raw: string): string | null {
  const checked = validateEndpoint(raw);
  if (!checked.ok) {
    return null;
  }
  checked.url.hash = "";
  return checked.url.href;
}
