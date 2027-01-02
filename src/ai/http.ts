// HTTP helpers shared by the access point adapters: timeout, error classification,
// diagnostics that never hold the words of a provider, and the text of an answer.

import { DIAGNOSTICS, effortDiagnostic, httpDiagnostic, modelDiagnostic, networkDiagnostic, slowDiagnostic, timeoutDiagnostic } from "../core/diagnostics";
import { AccessPointError, MAX_COOLDOWN_MS, REQUEST_TIMEOUT_MS, SETUP_STATUSES } from "../core/chain";
import { SendCancelled } from "../core/ports";
import { DEFAULT_ANSWER_SECONDS } from "../core/settings";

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

/** The documented error codes of the ChatGPT plan: the plan adapter maps most of them to a failure of its own, the others fail by their status. */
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
  "unsupported_value",
  "unsupported_parameter",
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

/** How the services say that they do not have the model. Their words are only looked at and never kept. */
const NO_SUCH_MODEL = /\bnot a valid model\b|\bmodel\b.{0,120}\b(?:does not exist|not exist|not found|(?:is )?not (?:supported|available))\b/is;

/** What the service wrote about the failure, only to tell which one it is: it can quote the mail, so it is never kept. */
function errorWords(body: unknown): { message: string; param: string } {
  // Gemini puts the error in a list, and the ChatGPT plan says some in "detail" alone.
  const outer = (Array.isArray(body) ? body[0] : body) as { error?: unknown; detail?: unknown } | null | undefined;
  const inner = typeof outer === "object" && outer !== null ? (outer.error ?? outer.detail) : null;
  const record = typeof inner === "object" && inner !== null ? (inner as { message?: unknown; param?: unknown }) : {};
  const text = (value: unknown): string => (typeof value === "string" ? value.slice(0, 1000) : "");
  return { message: text(typeof inner === "string" ? inner : record.message), param: text(record.param) };
}

/** The refusal of the model or of the effort in the add-on's own words, or null for any other failure. */
function plainRefusal(status: number, body: unknown, effort: string | undefined): AccessPointError | null {
  if (!SETUP_STATUSES.includes(status) && status !== 403) {
    return null;
  }
  const { message, param } = errorWords(body);
  if (effort !== undefined && status !== 403 && (/effort/i.test(param) || /\beffort\b|reasoning_effort/i.test(message))) {
    return new AccessPointError("setup", effortDiagnostic(effort), null, status);
  }
  // A parameter that "this model" does not take is no missing model: the test tries another form of the output cap then.
  const aboutModel = (param === "" || param === "model") && !/token/i.test(message) && NO_SUCH_MODEL.test(message);
  return errorCodeFromBody(body) === "model_not_found" || (status !== 422 && aboutModel) ? new AccessPointError("setup", modelDiagnostic(status), null, status) : null;
}

/**
 * Maps an HTTP error status to a chain failure (design section 8.2):
 * 401 and 403 need attention, 429 and 402 are quota errors, 400, 404 and 422 say that the request is wrong whatever it
 * carries (both kinds need attention when the built-in sample fails too), everything else moves on.
 * The diagnostic holds the status and a known error code of the provider, never its message. A refusal of the model or
 * of the `effort` that was asked for is told apart, also with status 403: a key that works for other models is no wrong key.
 */
export function statusError(status: number, body: unknown, retryAfter: string | null, now: number, effort?: string): AccessPointError {
  const refusal = plainRefusal(status, body, effort);
  if (refusal !== null) {
    return refusal;
  }
  const message = httpDiagnostic(status, knownErrorCode(errorCodeFromBody(body)));
  if (status === 401 || status === 403) {
    return new AccessPointError("auth", message, null, status);
  }
  if (status === 429 || status === 402) {
    return new AccessPointError("quota", message, parseRetryAfter(retryAfter, now), status);
  }
  if (SETUP_STATUSES.includes(status)) {
    const failure = new AccessPointError("setup", message, null, status);
    const { param } = errorWords(body);
    failure.notTheCap = param !== "" && !/token/i.test(param);
    return failure;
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

/**
 * Reads a stream up to the limit and hands each piece of its text to `onText` (`done` with the last, which may be
 * empty) until that returns true. Fails as a transient error when the stream is larger than the limit. The stream is
 * cancelled however the reading ends.
 */
export async function readBounded(stream: ReadableStream<Uint8Array>, limit: number, onText: (text: string, done: boolean) => boolean): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > limit) {
        throw new AccessPointError("transient", DIAGNOSTICS.tooLarge);
      }
      if (onText(decoder.decode(value ?? new Uint8Array(), { stream: !done }), done) || done) {
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Reads a response body as text. Fails as a transient error when it is larger than the limit. */
export async function readText(response: Response, limit: number = RESPONSE_LIMIT_BYTES): Promise<string> {
  let text = "";
  if (response.body !== null) {
    await readBounded(response.body, limit, (piece) => {
      text += piece;
      return false;
    });
  }
  return text;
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
 * Thunderbird's own, and no Referer (`referrerPolicy: "no-referrer"`). Plain header objects stay plain. No request
 * follows a redirect (`redirect: "error"`): the address was checked against the https rule, the consent and the host
 * permission, the place it redirects to was not, and a POST would send the mail or a token there again. A server
 * that redirects fails like a network error.
 */
export function privateInit(init: RequestInit = {}): RequestInit {
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });
  headers["accept-language"] = REQUEST_LANGUAGE;
  headers["user-agent"] = REQUEST_USER_AGENT;
  return { ...init, headers, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" };
}

/** Asked right before a request that carries the mail: when the answer is false, nothing is sent. */
export async function confirmSend(beforeSend: (() => Promise<boolean>) | undefined): Promise<void> {
  if (beforeSend !== undefined && !(await beforeSend())) {
    throw new SendCancelled();
  }
}

/**
 * Sends a request and reads the whole response within the timeout. Network errors, timeouts and redirects (see
 * privateInit) become transient failures.
 */
export function request(fetchFn: FetchLike, url: string, init: RequestInit): Promise<HttpResult> {
  return withTimeout(REQUEST_TIMEOUT_MS, read(fetchFn, url, init));
}

/** The request of `request`, without its timeout. */
function read(fetchFn: FetchLike, url: string, init: RequestInit): (signal: AbortSignal) => Promise<HttpResult> {
  return async (signal) => {
    const response = await fetchFn(url, privateInit({ ...init, signal }));
    return {
      status: response.status,
      ok: response.ok,
      body: await readBody(response),
      retryAfter: response.headers.get("retry-after"),
    };
  };
}

/** Runs an operation with an abort signal that fires after the timeout. `said` is what is reported then. */
export async function withTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>, said: (seconds: number) => string = timeoutDiagnostic): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (error instanceof AccessPointError || error instanceof SendCancelled) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new AccessPointError("transient", said(Math.round(timeoutMs / 1000)));
    }
    throw new AccessPointError("transient", networkDiagnostic(error instanceof Error ? error.message : String(error)));
  } finally {
    clearTimeout(timer);
  }
}

/** How long the question about a message is waited for, in milliseconds. */
export function answerTime(deps: { answerMs?: number }): number {
  return deps.answerMs ?? DEFAULT_ANSWER_SECONDS * 1000;
}

/** That time (`whole`) is over, or too little of it is left. */
export function tooSlow(whole: number): AccessPointError {
  return new AccessPointError("transient", slowDiagnostic(Math.round(whole / 1000)));
}

/**
 * Runs the question about a message, which every service gets the same time for: the one the user set (`answerMs`, given
 * by createAi). Running out of it is reported as such, because the user can raise it. `spent` milliseconds of it were
 * waited for the same service before.
 */
export function withAnswerTime<T>(deps: { answerMs?: number }, run: (signal: AbortSignal) => Promise<T>, spent = 0): Promise<T> {
  const whole = answerTime(deps);
  return withTimeout(Math.max(0, whole - spent), run, () => slowDiagnostic(Math.round(whole / 1000)));
}

/**
 * Posts the mail to an AI service as JSON and returns the answer. `beforeSend` is asked right before, with nothing
 * awaited between its answer and the request; the answer is waited for as long as the user set (withAnswerTime). An HTTP
 * error status fails as statusError says, which is told the `effort` the request asks for.
 */
export async function postMail(
  deps: { fetch: FetchLike; now: () => number; answerMs?: number; beforeSend?: () => Promise<boolean> },
  url: string,
  headers: Record<string, string>,
  body: unknown,
  effort?: string,
): Promise<unknown> {
  await confirmSend(deps.beforeSend);
  const response = await withAnswerTime(deps, read(deps.fetch, url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now(), effort);
  }
  return response.body;
}

/**
 * The text of the parts of an answer: only text parts carry it, and their text must be a string. A part of another
 * type (thinking, for example) is left out; a text part with anything else is a malformed answer.
 */
export function textOfParts(parts: readonly unknown[]): string {
  let text = "";
  for (const part of parts) {
    if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
      const value = (part as { text?: unknown }).text;
      if (typeof value !== "string") {
        throw new AccessPointError("setup", DIAGNOSTICS.malformed);
      }
      text += value;
    }
  }
  return text;
}

export function postForm(
  fetchFn: FetchLike,
  url: string,
  fields: Record<string, string>,
): Promise<HttpResult> {
  return request(fetchFn, url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  });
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
