// "Sign in with ChatGPT" plan usage for open-source local apps: authorization code
// flow with PKCE and a dynamically registered client.
//
// Follows https://developers.openai.com/siwc/token-sharing-open-source and its
// sign-in, accounts-and-sessions and token-reference pages.

import { DIAGNOSTICS, httpDiagnostic, renewDiagnostic } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import type { FailureKind } from "../core/chain";
import type { ChatGptAuth } from "../core/types";
import { errorCodeFromBody, knownErrorCode, postForm, request } from "./http";
import type { FetchLike } from "./http";

export const ISSUER = "https://auth.openai.com";
export const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
export const JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
export const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const RESOURCE = "https://api.openai.com/v1";
export const REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
/**
 * The match patterns of the sign-in listener: the path of the callback alone and with its query, so that no other
 * address on this computer reaches the add-on. A match pattern names no port: isCallbackUrl checks the exact origin, and
 * parseCallback the state.
 */
export const CALLBACK_PATTERNS: readonly string[] = (() => {
  const callback = new URL(REDIRECT_URI);
  const path = `${callback.protocol}//${callback.hostname}${callback.pathname}`;
  return [path, `${path}?*`];
})();
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const PLAN_SCOPE = "chatgpt.tokens.use.direct";
/** The first-time registration entry point. Never saved and never used for a token exchange. */
const REGISTRATION_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME = "Block Spam";
export const USAGE_URL = "https://chatgpt.com/settings/usage";
/** The hosts a ChatGPT plan access point talks to: sign-in and refresh, and the API. */
export const CHATGPT_ORIGINS: readonly string[] = ["https://auth.openai.com/*", "https://api.openai.com/*"];

/** How long a started sign-in stays valid. */
export const SIGN_IN_TIMEOUT_MS = 15 * 60 * 1000;
const CLOCK_SKEW_MS = 5000;
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** A longer token lifetime from the server is shortened to this. */
export const MAX_TOKEN_LIFETIME_S = 30 * 24 * 60 * 60;

type SignInErrorCode =
  | "state-mismatch"
  | "wrong-address"
  | "denied"
  | "provider-error"
  | "provider-unknown"
  | "no-code"
  | "registration-incomplete"
  | "client-mismatch"
  | "exchange-failed"
  | "invalid-token"
  | "account-mismatch"
  | "plan-not-enabled";

/** A failed sign-in. The code is translated for the user; the detail comes from the provider. */
export class SignInError extends Error {
  readonly code: SignInErrorCode;
  readonly detail: string;
  /**
   * True when the sign-in was refused after OpenAI had issued a session and OpenAI did not confirm that the session
   * ended: the page then says so, as it does when a service is removed.
   */
  readonly sessionOpen: boolean;

  constructor(code: SignInErrorCode, detail = "", sessionOpen = false) {
    super(detail === "" ? code : `${code}: ${detail}`);
    this.name = "SignInError";
    this.code = code;
    this.detail = detail;
    this.sessionOpen = sessionOpen;
  }
}

/** Everything about one authorization attempt that must survive until the callback. */
export interface PendingSignIn {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  /** Issued client id of a returning account. Null for a new registration. */
  clientId: string | null;
  /** Subject of the returning account. The new ID token must match it. */
  expectedSubject: string | null;
  /** Access point being signed in again. Null when a new one is created. */
  accessPointId: string | null;
  startedAt: number;
  /** Thunderbird tab showing the authorization page, when one was opened. */
  tabId: number | null;
  /** The ext_agent_host_id of this attempt: the service's own, or a new one for a first sign-in. */
  hostId: string;
}

/** A new random host id, for the first sign-in of a ChatGPT service. */
export function newHostId(): string {
  return `urn:uuid:${crypto.randomUUID()}`;
}

/**
 * A started sign-in read back from storage after a restart, checked in full: the fixed redirect, an authorization
 * address of the issuer that carries the same state, nonce and host id, the field types, and a start that is neither
 * in the future nor older than the timeout. Anything else is null and is discarded.
 */
export function restoredSignIn(value: unknown, now: number): (PendingSignIn & { url: string }) | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const text = (item: unknown): item is string => typeof item === "string" && item !== "";
  const textOrNull = (item: unknown): item is string | null => item === null || text(item);
  const { state, nonce, verifier, redirectUri, clientId, expectedSubject, accessPointId, startedAt, tabId, url } = record;
  if (
    !text(state) ||
    !text(nonce) ||
    !text(verifier) ||
    redirectUri !== REDIRECT_URI ||
    !textOrNull(clientId) ||
    !textOrNull(expectedSubject) ||
    !textOrNull(accessPointId) ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    startedAt > now + CLOCK_SKEW_MS ||
    now - startedAt >= SIGN_IN_TIMEOUT_MS ||
    !(tabId === null || (typeof tabId === "number" && Number.isInteger(tabId))) ||
    !text(url)
  ) {
    return null;
  }
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return null;
  }
  const params = address.searchParams;
  // A sign-in stored by an earlier version has no host id of its own: its address carries the one it used.
  const hostId = record.hostId === undefined ? params.get("ext_agent_host_id") : record.hostId;
  if (
    `${address.origin}${address.pathname}` !== AUTHORIZE_URL ||
    address.protocol !== "https:" ||
    params.get("state") !== state ||
    params.get("nonce") !== nonce ||
    params.get("redirect_uri") !== REDIRECT_URI ||
    !text(hostId) ||
    params.get("ext_agent_host_id") !== hostId
  ) {
    return null;
  }
  // An attempt stored by an earlier version kept the hints that name the account: they are not handed out again.
  params.delete("id_token_hint");
  params.delete("login_hint");
  return { state, nonce, verifier, redirectUri, clientId, expectedSubject, accessPointId, startedAt, tabId, hostId, url: address.toString() };
}

interface ReturningAccount {
  clientId: string;
  subject: string;
  email: string;
  /** Retained ID token, sent as id_token_hint. Empty after signing out. */
  idToken: string;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function randomToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/**
 * Starts an authorization attempt with fresh state, nonce and PKCE values. A new
 * account registers through dynamic_agent_client; a returning account reuses its
 * issued client id and sends no agent name.
 */
export async function beginSignIn(options: {
  hostId: string;
  returning: ReturningAccount | null;
  accessPointId: string | null;
  now: number;
}): Promise<{ url: string; shareUrl: string; pending: PendingSignIn }> {
  const pending: PendingSignIn = {
    state: randomToken(),
    nonce: randomToken(),
    verifier: randomToken(),
    redirectUri: REDIRECT_URI,
    clientId: options.returning?.clientId ?? null,
    expectedSubject: options.returning?.subject ?? null,
    accessPointId: options.accessPointId,
    startedAt: options.now,
    tabId: null,
    hostId: options.hostId,
  };
  const params = new URLSearchParams();
  const hints = new URLSearchParams();
  if (options.returning === null) {
    params.set("client_id", REGISTRATION_CLIENT_ID);
    params.set("agent_name_hint", AGENT_NAME);
  } else {
    params.set("client_id", options.returning.clientId);
    if (options.returning.idToken !== "") {
      hints.set("id_token_hint", options.returning.idToken);
    }
    if (options.returning.email !== "") {
      hints.set("login_hint", options.returning.email);
    }
  }
  params.set("ext_agent_host_id", options.hostId);
  params.set("response_type", "code");
  params.set("redirect_uri", pending.redirectUri);
  params.set("scope", SCOPES);
  params.set("resource", RESOURCE);
  params.set("state", pending.state);
  params.set("nonce", pending.nonce);
  params.set("code_challenge_method", "S256");
  params.set("code_challenge", await pkceChallenge(pending.verifier));
  // The hints only spare a returning account typing on the page of OpenAI. They name the account and carry its signed
  // ID token, so only the tab of the add-on gets them; the address that is copied or opened in another browser, and the
  // one that is stored and shown, has neither. The client id, state, nonce, PKCE and the account check stay the same.
  const shareUrl = `${AUTHORIZE_URL}?${params.toString()}`;
  return { url: hints.size === 0 ? shareUrl : `${shareUrl}&${hints.toString()}`, shareUrl, pending };
}

/** True when a URL is the loopback callback of this attempt, whatever its query. */
export function isCallbackUrl(candidate: string, pending: PendingSignIn): boolean {
  try {
    const url = new URL(candidate);
    const expected = new URL(pending.redirectUri);
    return url.origin === expected.origin && url.pathname === expected.pathname;
  } catch {
    return false;
  }
}

/**
 * Validates the callback and returns the authorization code with the client id to
 * use for the exchange. The state is checked before anything else is trusted.
 */
export function parseCallback(callbackUrl: string, pending: PendingSignIn): { code: string; clientId: string } {
  if (!isCallbackUrl(callbackUrl.trim(), pending)) {
    throw new SignInError("wrong-address");
  }
  const params = new URL(callbackUrl.trim()).searchParams;
  if (params.get("state") !== pending.state) {
    throw new SignInError("state-mismatch");
  }
  const error = params.get("error");
  if (error !== null) {
    if (error === "access_denied") {
      throw new SignInError("denied");
    }
    // Only an error code the add-on knows is kept: the provider's description, or a code it made up, could carry anything.
    const known = knownErrorCode(error);
    throw known === "" ? new SignInError("provider-unknown") : new SignInError("provider-error", known);
  }
  const code = params.get("code");
  if (code === null || code === "") {
    throw new SignInError("no-code");
  }
  const issued = params.get("client_id");
  if (pending.clientId === null) {
    if (issued === null || issued === "" || issued === REGISTRATION_CLIENT_ID) {
      throw new SignInError("registration-incomplete");
    }
    return { code, clientId: issued };
  }
  if (issued !== null && issued !== pending.clientId) {
    throw new SignInError("client-mismatch");
  }
  return { code, clientId: pending.clientId };
}

interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  idToken: string;
  expiresIn: number;
  scopes: string[];
  earliestRefreshAt: number;
}

/**
 * The refresh token an answer of the token endpoint holds, read apart from the access token: an answer without a
 * usable access token can still have opened a session, which is then ended or kept so that it can be. Empty without one.
 */
function returnedRefreshToken(body: unknown): string {
  const token = typeof body === "object" && body !== null ? (body as { refresh_token?: unknown }).refresh_token : undefined;
  return typeof token === "string" ? token : "";
}

/**
 * A renewal that left no usable access token but a session to end: the refresh token it returned without an access
 * token (rotation may have spent the old one), or the one whose end OpenAI did not confirm after the answer lost plan
 * use. The caller keeps it in place of the old one, so that signing out, removing the service and Reset can still end
 * that session and say when OpenAI does not confirm it.
 */
export class RenewalKept extends AccessPointError {
  readonly refreshToken: string;
  /** The scopes of the answer, or null to keep those of the sign-in. */
  readonly scopes: string[] | null;

  constructor(kind: FailureKind, message: string, refreshToken: string, scopes: string[] | null) {
    super(kind, message);
    this.refreshToken = refreshToken;
    this.scopes = scopes;
  }
}

function readTokenResponse(body: unknown): TokenResponse | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (typeof record.access_token !== "string" || record.access_token === "") {
    return null;
  }
  // JSON can hold a lifetime that overflows to Infinity, which could not be stored.
  const expiresIn =
    typeof record.expires_in === "number" && Number.isFinite(record.expires_in) && record.expires_in > 0
      ? Math.min(record.expires_in, MAX_TOKEN_LIFETIME_S)
      : 3600;
  return {
    accessToken: record.access_token,
    refreshToken: typeof record.refresh_token === "string" ? record.refresh_token : "",
    idToken: typeof record.id_token === "string" ? record.id_token : "",
    expiresIn,
    scopes: typeof record.scope === "string" ? record.scope.split(/\s+/).filter((scope) => scope !== "") : [],
    earliestRefreshAt: readTimestamp(record.earliest_refresh_at),
  };
}

/** Accepts Unix seconds, epoch milliseconds or a date string. Returns epoch milliseconds, 0 when absent. */
function readTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return readTimestamp(numeric);
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  [name: string]: unknown;
}

function decodeJson(part: string): Record<string, unknown> {
  const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(part))) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("not an object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Verifies the ID token: signature against the published JWKS, issuer, audience
 * (the issued client id), the authorized party (`azp`, which may only name that
 * client, and must with several audiences), expiry and the nonce of this attempt.
 * Returns the validated subject and the email claim.
 */
export async function verifyIdToken(
  fetchFn: FetchLike,
  idToken: string,
  expected: { clientId: string; nonce: string; now: number },
): Promise<{ subject: string; email: string }> {
  const invalid = (why: string): SignInError => new SignInError("invalid-token", why);
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw invalid("wrong format");
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJson(headerPart);
    payload = decodeJson(payloadPart);
  } catch {
    throw invalid("it cannot be decoded");
  }

  const algorithm =
    header.alg === "RS256"
      ? { importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyParams: { name: "RSASSA-PKCS1-v1_5" } }
      : header.alg === "ES256"
        ? { importParams: { name: "ECDSA", namedCurve: "P-256" }, verifyParams: { name: "ECDSA", hash: "SHA-256" } }
        : null;
  if (algorithm === null) {
    throw invalid("unsupported signature algorithm");
  }

  const jwks = await request(fetchFn, JWKS_URL, { method: "GET", headers: { accept: "application/json" } });
  const keys = (jwks.ok && typeof jwks.body === "object" && jwks.body !== null
    ? (jwks.body as { keys?: unknown }).keys
    : null) as Jwk[] | null;
  if (!Array.isArray(keys)) {
    throw invalid("the signing keys could not be loaded");
  }
  const candidates = keys.filter((key) => (typeof header.kid === "string" ? key.kid === header.kid : true));
  let verified = false;
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, algorithm.importParams, false, ["verify"]);
      verified = await crypto.subtle.verify(
        algorithm.verifyParams,
        key,
        base64UrlDecode(signaturePart),
        new TextEncoder().encode(`${headerPart}.${payloadPart}`),
      );
    } catch {
      verified = false;
    }
    if (verified) {
      break;
    }
  }
  if (!verified) {
    throw invalid("the signature does not match");
  }

  if (payload.iss !== ISSUER) {
    throw invalid("wrong issuer");
  }
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audience.includes(expected.clientId)) {
    throw invalid("wrong audience");
  }
  // The party the token was issued to is this client: a token that names another one is not for this sign-in, and a
  // token for several audiences has to name this client as the one it was issued to.
  if ((payload.azp !== undefined || audience.length > 1) && payload.azp !== expected.clientId) {
    throw invalid("wrong authorized party");
  }
  if (typeof payload.exp !== "number" || payload.exp * 1000 < expected.now - CLOCK_SKEW_MS) {
    throw invalid("it has expired");
  }
  if (payload.nonce !== expected.nonce) {
    throw invalid("the nonce does not match");
  }
  if (typeof payload.sub !== "string" || payload.sub === "") {
    throw invalid("it has no subject");
  }
  return { subject: payload.sub, email: typeof payload.email === "string" ? payload.email : "" };
}

/**
 * Finishes a sign-in from the callback address: validates the callback, exchanges
 * the code, validates the ID token and checks that ChatGPT plan use was granted.
 * A sign-in that fails these checks after OpenAI issued a session ends that session
 * at once, so that no renewable grant stays behind without a service to remove it.
 * `endSession` ends it and answers whether OpenAI confirmed that: the background keeps
 * a session OpenAI did not confirm to try it again, and the error only says so.
 */
export async function completeSignIn(
  fetchFn: FetchLike,
  callbackUrl: string,
  pending: PendingSignIn,
  now: number,
  endSession: (session: Pick<ChatGptAuth, "clientId" | "refreshToken">) => Promise<boolean> = (session) => revokeSession(fetchFn, session),
): Promise<ChatGptAuth> {
  const { code, clientId } = parseCallback(callbackUrl, pending);
  const response = await postForm(fetchFn, TOKEN_URL, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: pending.verifier,
    redirect_uri: pending.redirectUri,
    resource: RESOURCE,
  });
  const tokens = response.ok ? readTokenResponse(response.body) : null;
  /**
   * Refuses the sign-in, ending the session OpenAI issued, through the issuer-checked revocation: also the session of
   * an answer that holds a refresh token without an access token.
   */
  const refuse = async (error: SignInError): Promise<never> => {
    const refreshToken = returnedRefreshToken(response.body);
    const ended = refreshToken === "" ? true : await endSession({ clientId, refreshToken }).catch(() => false);
    throw ended ? error : new SignInError(error.code, error.detail, true);
  };
  if (tokens === null || tokens.refreshToken === "" || tokens.idToken === "") {
    // The status and a code the add-on knows, never the words of the server.
    const code = knownErrorCode(errorCodeFromBody(response.body));
    return refuse(new SignInError("exchange-failed", code === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${code}`));
  }
  let identity: { subject: string; email: string };
  try {
    identity = await verifyIdToken(fetchFn, tokens.idToken, { clientId, nonce: pending.nonce, now });
  } catch (error) {
    // Its only request is the one for the signing keys.
    return refuse(error instanceof SignInError ? error : new SignInError("invalid-token", "the signing keys could not be loaded"));
  }
  if (pending.expectedSubject !== null && identity.subject !== pending.expectedSubject) {
    return refuse(new SignInError("account-mismatch"));
  }
  if (!tokens.scopes.includes(PLAN_SCOPE)) {
    return refuse(new SignInError("plan-not-enabled"));
  }
  return {
    clientId,
    subject: identity.subject,
    email: identity.email,
    idToken: tokens.idToken,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: now + tokens.expiresIn * 1000,
    earliestRefreshAt: tokens.earliestRefreshAt,
    scopes: tokens.scopes,
    hostId: pending.hostId,
  };
}

const UNUSABLE_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_client",
]);

/** True when the access token should be renewed before it is used. */
export function needsRefresh(auth: ChatGptAuth, now: number): boolean {
  if (now >= auth.expiresAt) {
    return true;
  }
  return now >= auth.expiresAt - REFRESH_MARGIN_MS && now >= auth.earliestRefreshAt;
}

/**
 * Standard OAuth refresh. Returns the replacement credentials: the caller stores
 * them before using them, because refresh tokens rotate. An unusable refresh token
 * needs a new sign-in and is reported as an auth failure.
 */
export async function refreshTokens(fetchFn: FetchLike, auth: ChatGptAuth, now: number): Promise<ChatGptAuth> {
  if (auth.refreshToken === "") {
    throw new AccessPointError("auth", DIAGNOSTICS.notSignedIn);
  }
  const response = await postForm(fetchFn, TOKEN_URL, {
    grant_type: "refresh_token",
    client_id: auth.clientId,
    refresh_token: auth.refreshToken,
    resource: RESOURCE,
  });
  if (!response.ok) {
    const code = errorCodeFromBody(response.body);
    // The code of the server is kept, never its message.
    const message = renewDiagnostic(knownErrorCode(code) || httpDiagnostic(response.status, ""));
    if (UNUSABLE_REFRESH_CODES.has(code) || response.status === 401 || response.status === 403) {
      throw new AccessPointError("auth", message);
    }
    throw new AccessPointError(response.status === 429 ? "quota" : "transient", message);
  }
  const tokens = readTokenResponse(response.body);
  if (tokens === null) {
    // No access token. A new refresh token in the answer replaces the old one, which rotation may have spent, so that
    // the sign-in can be renewed again, or ended.
    const returned = returnedRefreshToken(response.body);
    if (returned !== "" && returned !== auth.refreshToken) {
      throw new RenewalKept("transient", renewDiagnostic("unexpected answer"), returned, null);
    }
    throw new AccessPointError("transient", renewDiagnostic("unexpected answer"));
  }
  // An answer that names its scopes without plan use leaves nothing that may score: the renewable session it holds is
  // ended and the service needs a new sign-in, before any mail is posted. An answer without scopes keeps the earlier ones.
  if (tokens.scopes.length > 0 && !tokens.scopes.includes(PLAN_SCOPE)) {
    const session = tokens.refreshToken !== "" ? tokens.refreshToken : auth.refreshToken;
    if (!(await revokeSession(fetchFn, { clientId: auth.clientId, refreshToken: session }))) {
      // OpenAI did not confirm the end: the token stays, without plan use, until signing out, removing the service or
      // Reset ends the session, and they say so when OpenAI does not confirm it then either.
      throw new RenewalKept("auth", renewDiagnostic("invalid_scope"), session, tokens.scopes);
    }
    throw new AccessPointError("auth", renewDiagnostic("invalid_scope"));
  }
  return {
    ...auth,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken !== "" ? tokens.refreshToken : auth.refreshToken,
    idToken: tokens.idToken !== "" ? tokens.idToken : auth.idToken,
    expiresAt: now + tokens.expiresIn * 1000,
    earliestRefreshAt: tokens.earliestRefreshAt,
    scopes: tokens.scopes.length > 0 ? tokens.scopes : auth.scopes,
  };
}

/**
 * Ends the renewable session at the revocation endpoint. Returns true when the
 * revocation was confirmed. An empty HTTP 200 is success, also for a token that
 * was already invalid.
 */
export async function revokeSession(fetchFn: FetchLike, auth: Pick<ChatGptAuth, "clientId" | "refreshToken">): Promise<boolean> {
  if (auth.refreshToken === "") {
    return true;
  }
  try {
    // The discovery document follows no redirect, must be the issuer's own, and may name a revocation endpoint only
    // on the issuer's origin: the refresh token goes nowhere else.
    const discovery = await request(fetchFn, DISCOVERY_URL, { method: "GET", headers: { accept: "application/json" } });
    const document = discovery.ok && typeof discovery.body === "object" && discovery.body !== null ? (discovery.body as Record<string, unknown>) : null;
    const endpoint = document?.issuer === ISSUER ? document.revocation_endpoint : null;
    if (typeof endpoint !== "string" || !onIssuerOrigin(endpoint)) {
      return false;
    }
    const response = await postForm(fetchFn, endpoint, {
      token: auth.refreshToken,
      token_type_hint: "refresh_token",
      client_id: auth.clientId,
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** True for an https address on the issuer's own origin. */
function onIssuerOrigin(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === "https:" && url.origin === new URL(ISSUER).origin;
  } catch {
    return false;
  }
}

/** Credentials after signing out: tokens cleared, the account and client mapping kept. */
export function signedOut(auth: ChatGptAuth): ChatGptAuth {
  return { ...auth, idToken: "", accessToken: "", refreshToken: "", expiresAt: 0, earliestRefreshAt: 0, scopes: [] };
}
