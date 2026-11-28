// HTTP helpers shared by the access point adapters: timeout, error classification
// and messages that never contain secrets.

import { DIAGNOSTICS, httpDiagnostic, networkDiagnostic, timeoutDiagnostic } from "../core/diagnostics";
import { AccessPointError, MAX_COOLDOWN_MS, REQUEST_TIMEOUT_MS } from "../core/chain";
import { SendCancelled } from "../core/ports";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const ERROR_MESSAGE_LIMIT = 300;

/** Removes secrets from a message and shortens it. */
export function safeMessage(message: string, secrets: readonly string[] = []): string {
  let text = message;
  for (const secret of secrets) {
    if (secret !== "") {
      text = text.split(secret).join("***");
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > ERROR_MESSAGE_LIMIT ? `${text.slice(0, ERROR_MESSAGE_LIMIT)}...` : text;
}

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

/** Finds a human-readable error message in the JSON bodies the supported providers return. */
export function errorMessageFromBody(body: unknown): string {
  if (typeof body === "string") {
    return body;
  }
  if (typeof body !== "object" || body === null) {
    return "";
  }
  const record = body as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "string") {
    const description = record.error_description;
    return typeof description === "string" ? `${error}: ${description}` : error;
  }
  if (typeof error === "object" && error !== null) {
    const inner = error as Record<string, unknown>;
    const parts = [inner.code, inner.type, inner.message].filter((part) => typeof part === "string" && part !== "");
    if (parts.length > 0) {
      return [...new Set(parts)].join(": ");
    }
  }
  if (typeof record.detail === "string") {
    return record.detail;
  }
  if (record.detail !== undefined) {
    return JSON.stringify(record.detail);
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    const first = record.errors[0] as Record<string, unknown> | string;
    return typeof first === "string" ? first : String(first?.message ?? JSON.stringify(first));
  }
  if (typeof record.message === "string") {
    return record.message;
  }
  return "";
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
export const PLAN_ERROR_CODES = [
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
 * 401 and 403 need attention, 429 and 402 are quota errors, everything else moves on.
 * The diagnostic holds the status and a known error code of the provider, never its message.
 */
export function statusError(status: number, body: unknown, retryAfter: string | null, now: number): AccessPointError {
  const message = httpDiagnostic(status, knownErrorCode(errorCodeFromBody(body)));
  if (status === 401 || status === 403) {
    return new AccessPointError("auth", message);
  }
  if (status === 429 || status === 402) {
    return new AccessPointError("quota", message, parseRetryAfter(retryAfter, now));
  }
  return new AccessPointError("transient", message);
}

export interface HttpResult {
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

async function readBody(response: Response): Promise<unknown> {
  const text = await readText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The language every request asks for: the user's own list of languages is no business of an AI service. */
export const REQUEST_LANGUAGE = "en";

/**
 * What every request to an AI service or the sign-in carries: no cookies or stored logins of Thunderbird
 * (`credentials: "omit"`), and "en" in place of the user's list of languages. Plain header objects stay plain.
 */
export function privateInit(init: RequestInit = {}): RequestInit {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });
  headers["accept-language"] = REQUEST_LANGUAGE;
  return { ...init, headers, credentials: "omit" };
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
 * password is refused ("secret"): a key belongs in the key field, never in an address that is exported.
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
  if (url.protocol === "https:") {
    return { ok: true, url };
  }
  if (url.protocol === "http:") {
    return isLoopbackHost(url.hostname) ? { ok: true, url } : { ok: false, reason: "insecure" };
  }
  return { ok: false, reason: "invalid" };
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

/** The host permission pattern for an endpoint, for example https://api.openai.com/*. */
export function originPattern(url: URL): string {
  return `${url.protocol}//${url.hostname}/*`;
}
