// ChatGPT plan access point: the Responses API with an OAuth access token from
// "Sign in with ChatGPT". Requests set store: false and stream: true and are read
// until response.completed.

import { DIAGNOSTICS, httpDiagnostic, serviceDiagnostic, usageLimitDiagnostic } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import { SendCancelled } from "../core/ports";
import { llmInstructions, llmPayload, markerToken, parseLlmScore } from "../core/score";
import type { AccessPoint, ChatGptAuth } from "../core/types";
import { needsRefresh, PLAN_SCOPE, refreshTokens, RenewalKept, revokeSession } from "./chatgptAuth";
import {
  confirmSend,
  errorCodeFromBody,
  knownErrorCode,
  parseRetryAfter,
  privateInit,
  readBody,
  readBounded,
  request,
  RESPONSE_LIMIT_BYTES,
  statusError,
  withAnswerTime,
} from "./http";
import type { FetchLike } from "./http";
import { effortOf, exactModel } from "./newest";
import { boundedModels } from "./openaiChat";
import type { ModelOption } from "./openaiChat";

export const CHATGPT_RESPONSES_URL = "https://api.openai.com/v1/responses";
export const CHATGPT_MODELS_URL = "https://api.openai.com/v1/models";

interface ChatGptDeps {
  fetch: FetchLike;
  now: () => number;
  /** Stores the access points. Called after a token refresh, before the new token is used. */
  persist: () => Promise<void>;
  /** So long the answer is waited for, see withAnswerTime. */
  answerMs?: number;
  /** Asked right before each request that carries the mail, see AiPort.score. */
  beforeSend?: () => Promise<boolean>;
  /**
   * Ends a session that a renewal got after its sign-in had ended (signed out, removed, reset), and says whether OpenAI
   * confirmed that: the background keeps it until then, like the session signing out ended. Without it the session is
   * revoked here, once.
   */
  endSession?: (point: AccessPoint, session: Pick<ChatGptAuth, "clientId" | "refreshToken">) => Promise<boolean>;
  /**
   * Resolves once it is known whether the sign-ins are gone: a replacing import takes them out while it is stored, and
   * puts them back when that fails. Asked when a renewal has its answer, so that a token is never ended that is needed.
   */
  signInsKnown?: () => Promise<void>;
}

/** True when a sign-in names its scopes and plan use is not among them. A sign-in that names none keeps working. */
function lacksPlanScope(auth: ChatGptAuth): boolean {
  return auth.scopes.length > 0 && !auth.scopes.includes(PLAN_SCOPE);
}

/** One refresh at a time per access point, so a rotating refresh token is never used twice. */
const refreshes = new Map<string, Promise<void>>();

/**
 * A refresh renewed a sign-in that had ended while it ran (signed out, removed, reset): the session it got was ended
 * at once, and `sessionOpen` is true when OpenAI did not confirm that.
 */
class RenewedAfterEnd extends AccessPointError {
  readonly sessionOpen: boolean;

  constructor(sessionOpen: boolean) {
    super("auth", DIAGNOSTICS.notSignedIn);
    this.sessionOpen = sessionOpen;
  }
}

/**
 * Waits until no refresh runs any more, and names the access points (by id) of those that renewed a sign-in which had
 * ended meanwhile and whose new session OpenAI did not confirm as ended. Reset ends the sign-ins first, so that every
 * refresh still running ends the session it gets.
 */
export async function settleRefreshes(): Promise<string[]> {
  const open = new Set<string>();
  while (refreshes.size > 0) {
    await Promise.all(
      [...refreshes].map(([id, running]) =>
        running.catch((error: unknown) => {
          if (error instanceof RenewedAfterEnd && error.sessionOpen) {
            open.add(id);
          }
        }),
      ),
    );
  }
  return [...open];
}

/**
 * Waits for the refresh of one access point, if one runs, and says whether it renewed a sign-in that had ended
 * meanwhile without OpenAI confirming that the new session ended: signing out and removing the service say so then.
 */
export async function settleRefreshOf(id: string): Promise<boolean> {
  const running = refreshes.get(id);
  if (running === undefined) {
    return false;
  }
  return running.then(
    () => false,
    (error: unknown) => error instanceof RenewedAfterEnd && error.sessionOpen,
  );
}

/** The access token to use, renewed first when it is due, or always with renew. */
async function freshAccessToken(point: AccessPoint, deps: ChatGptDeps, renew = false): Promise<string> {
  if (point.auth === null || point.auth.refreshToken === "") {
    throw new AccessPointError("auth", DIAGNOSTICS.notSignedIn);
  }
  if (renew || needsRefresh(point.auth, deps.now())) {
    let running = refreshes.get(point.id);
    if (running === undefined) {
      const endSession = (session: Pick<ChatGptAuth, "clientId" | "refreshToken">): Promise<boolean> =>
        deps.endSession === undefined ? revokeSession(deps.fetch, session) : deps.endSession(point, session);
      running = (async () => {
        const current = point.auth;
        if (current === null) {
          throw new AccessPointError("auth", DIAGNOSTICS.notSignedIn);
        }
        let refreshed: ChatGptAuth;
        try {
          refreshed = await refreshTokens(deps.fetch, current, deps.now());
        } catch (error) {
          await deps.signInsKnown?.();
          if (error instanceof RenewalKept) {
            if (point.auth !== current) {
              // The sign-in ended while the renewal ran: the session the token holds is ended too.
              throw new RenewedAfterEnd(!(await endSession({ clientId: current.clientId, refreshToken: error.refreshToken })));
            }
            // A session that is still there, without a usable access token: its token is kept, so that it can be renewed
            // or ended later, by signing out, removing the service or Reset. What is thrown on is a new error with the
            // kind of the failure and its diagnostic alone: the one that carried the token goes no further.
            point.auth = { ...current, accessToken: "", refreshToken: error.refreshToken, expiresAt: 0, scopes: error.scopes ?? current.scopes };
            await deps.persist();
            throw new AccessPointError(error.kind, error.message);
          } else if (error instanceof AccessPointError && error.kind === "auth" && point.auth === current) {
            // The refresh token is unusable. Clear it and ask for a new sign-in.
            point.auth = { ...current, accessToken: "", refreshToken: "", expiresAt: 0 };
            await deps.persist();
          }
          throw error;
        }
        await deps.signInsKnown?.();
        if (point.auth !== current) {
          // Signed out, signed in again, removed or reset while the refresh ran: the session it
          // renewed is over, so the new tokens are never used and their session is ended.
          throw new RenewedAfterEnd(!(await endSession(refreshed)));
        }
        point.auth = refreshed;
        // Refresh tokens rotate: the replacement is stored before it is used.
        await deps.persist();
      })().finally(() => refreshes.delete(point.id));
      refreshes.set(point.id, running);
    }
    await running;
  }
  const token = point.auth?.accessToken ?? "";
  // A grant without plan use cannot score: no mail is posted for the API to refuse.
  if (token === "" || (point.auth !== null && lacksPlanScope(point.auth))) {
    throw new AccessPointError("auth", DIAGNOSTICS.notSignedIn);
  }
  return token;
}

/**
 * Maps the documented plan-usage error codes to chain failures. What is kept is one of those exact codes, never the
 * message of the server, which could quote the mail, nor a code the add-on does not know, which could too: another
 * code of the plan's sign-in family still needs attention, and is kept as the HTTP status alone.
 */
function planError(body: unknown, status: number, retryAfter: string | null, now: number, effort?: string): AccessPointError {
  const rawCode = errorCodeFromBody(body);
  const code = knownErrorCode(rawCode);
  if (code === "subscription_sharing_usage_limit_exceeded") {
    return new AccessPointError("quota", usageLimitDiagnostic(code), parseRetryAfter(retryAfter, now));
  }
  if (code === "subscription_sharing_usage_unavailable" || code === "subscription_sharing_user_unavailable") {
    return new AccessPointError("transient", serviceDiagnostic(code));
  }
  if (
    code === "subscription_sharing_user_not_eligible" ||
    code === "subscription_sharing_invalid_user" ||
    code === "subscription_sharing_route_not_supported" ||
    code === "chatpass_v2_scope_not_authorized"
  ) {
    return new AccessPointError("auth", serviceDiagnostic(code));
  }
  if (code === "" && rawCode.startsWith("chatpass_v2_")) {
    return new AccessPointError("auth", httpDiagnostic(status, ""));
  }
  return statusError(status, body, retryAfter, now, effort);
}

/** A score is a few characters: a longer answer can never be valid. */
const ANSWER_LIMIT = 10_000;

/**
 * Output items and stream events of a tool: a function, a custom tool, a hosted tool such as web or file search,
 * or an MCP server ("function_call", "web_search_call", "mcp_list_tools", "response.function_call_arguments.delta",
 * "response.custom_tool_call_input.delta", "response.mcp_call.in_progress").
 */
function isToolType(type: unknown): boolean {
  if (typeof type !== "string") {
    return false;
  }
  const name = type.startsWith("response.") ? type.slice("response.".length).split(".")[0] ?? "" : type;
  return name.includes("_call") || name.startsWith("mcp_");
}

/** True when an event of the stream is about a tool, or carries an output item of one. */
function usesTool(event: Record<string, unknown>): boolean {
  if (isToolType(event.type)) {
    return true;
  }
  const item = event.item as { type?: unknown } | undefined;
  if (typeof item === "object" && item !== null && isToolType(item.type)) {
    return true;
  }
  const output = (event.response as { output?: unknown } | undefined)?.output;
  return Array.isArray(output) && output.some((entry) => typeof entry === "object" && entry !== null && isToolType((entry as { type?: unknown }).type));
}

/**
 * Parses a server-sent event stream and calls onEvent with each JSON payload, and with null for a data event that is
 * not a JSON object: the stream is damaged, and the caller fails the answer. Comments, the other fields and the
 * "[DONE]" marker are no events. Stops when onEvent returns true. Fails as a transient error when the stream is
 * larger than the limit.
 */
export async function readEventStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: Record<string, unknown> | null) => boolean,
  limit: number = RESPONSE_LIMIT_BYTES,
): Promise<void> {
  let buffer = "";
  const boundaries = /\r?\n\r?\n/g;
  // Each chunk is searched once: only the new text, plus the three characters a
  // boundary can reach back into what was searched before.
  let searchFrom = 0;
  const flush = (block: string): boolean => {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "" || data === "[DONE]") {
      return false;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      parsed = null;
    }
    return onEvent(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
  };
  await readBounded(stream, limit, (piece, done) => {
    buffer += piece;
    for (;;) {
      boundaries.lastIndex = searchFrom;
      const boundary = boundaries.exec(buffer);
      if (boundary === null) {
        searchFrom = Math.max(0, buffer.length - 3);
        break;
      }
      const block = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      searchFrom = 0;
      if (flush(block)) {
        return true;
      }
    }
    if (done && buffer.trim() !== "") {
      flush(buffer);
    }
    return false;
  });
}

export async function scoreChatGpt(point: AccessPoint, prompt: string, payload: string, deps: ChatGptDeps): Promise<number> {
  // The model is read once, before anything is awaited; the sign-in is the service's own and is renewed in place.
  const model = exactModel(point);
  if (model === "") {
    throw new AccessPointError("setup", DIAGNOSTICS.noModelSelected);
  }
  let text = await requestAnswer(point, model, prompt, payload, await freshAccessToken(point, deps), deps, true);
  if (text === null) {
    // An access token can end before its stored expiry (revoked early, or a local clock
    // that runs behind). It is renewed once before the access point needs attention. The
    // resend carries the mail again, so it is asked about again too.
    text = await requestAnswer(point, model, prompt, payload, await freshAccessToken(point, deps, true), deps, false);
  }
  const score = text === null ? null : parseLlmScore(text);
  if (score === null) {
    throw new AccessPointError("setup", DIAGNOSTICS.notNumber);
  }
  return score;
}

/** The answer text, or null after HTTP 401 when the caller may renew the token and ask again. */
async function requestAnswer(
  point: AccessPoint,
  model: string,
  prompt: string,
  payload: string,
  token: string,
  deps: ChatGptDeps,
  renewable: boolean,
): Promise<string | null> {
  const marker = markerToken();
  await confirmSend(deps.beforeSend);
  // Signing out, removing the service and Reset take the sign-in out of the service before anything else: a request
  // prepared before them never starts after them. Checked with nothing awaited before the request goes.
  if (point.auth === null || point.auth.accessToken !== token) {
    throw new SendCancelled();
  }
  const effort = effortOf(point);
  return withAnswerTime(deps, async (signal) => {
    const response = await deps.fetch(
      CHATGPT_RESPONSES_URL,
      privateInit({
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({
          model,
          instructions: llmInstructions(prompt, marker),
          input: [{ role: "user", content: llmPayload(payload, marker) }],
          store: false,
          stream: true,
          ...(effort === undefined ? {} : { reasoning: { effort } }),
        }),
        signal,
      }),
    );
    if (response.status === 401 && renewable) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok) {
      throw planError(await readBody(response), response.status, response.headers.get("retry-after"), deps.now(), effort);
    }
    if (response.body === null) {
      throw new AccessPointError("setup", DIAGNOSTICS.answerEmpty);
    }
    let output = "";
    let completed = false;
    let tool = false;
    /** The first failure of the answer. A refusal or an answer too long to be a score is read on to its end, because a tool in it wins. */
    let failure: AccessPointError | null = null;
    await readEventStream(response.body, (event) => {
      if (event === null) {
        // A data event that cannot be read: the stream is damaged, and what came of it is no answer, also when the
        // answer completes after it. Read on, because a tool in it wins.
        failure ??= new AccessPointError("setup", DIAGNOSTICS.malformed);
        return false;
      }
      if (usesTool(event)) {
        // No request offers tools. An answer that uses one never counts, whatever else it says, and the service needs
        // attention: its model is steered by the mail or runs with tools of its own.
        tool = true;
        return true;
      }
      if (typeof event.type === "string" && event.type.startsWith("response.refusal.")) {
        // A refusal is about this one message: the next service is tried, and this one stays in use.
        failure ??= new AccessPointError("transient", DIAGNOSTICS.refused);
        return false;
      }
      if (event.type === "response.output_text.delta") {
        if (typeof event.delta !== "string") {
          // The text of the answer comes only as strings: anything else is a malformed answer, from which no score is read.
          failure ??= new AccessPointError("setup", DIAGNOSTICS.malformed);
        } else if (failure === null) {
          output += event.delta;
          if (output.length > ANSWER_LIMIT) {
            // Cut off like an answer at the output cap: no other service gets the message.
            failure = new AccessPointError("cut-off", DIAGNOSTICS.tooLong);
          }
        }
        return false;
      }
      if (event.type === "response.completed") {
        completed = true;
        return true;
      }
      if (event.type === "response.failed" || event.type === "error") {
        const error = (event.type === "error" ? event : (event.response as { error?: unknown } | undefined)?.error) as
          | { code?: unknown }
          | undefined;
        failure ??= planError({ error: { code: typeof error?.code === "string" ? error.code : "" } }, 500, null, deps.now());
        return true;
      }
      if (event.type === "response.incomplete") {
        // Incomplete at the output limit of the model is a cut-off, after which no other service gets the message; by
        // the content filter it is a refusal of this one message, as in a chat answer.
        const reason = (event.response as { incomplete_details?: { reason?: unknown } | null } | undefined)?.incomplete_details?.reason;
        failure ??= reason === "content_filter" ? new AccessPointError("transient", DIAGNOSTICS.refused) : new AccessPointError("cut-off", DIAGNOSTICS.incomplete);
        return true;
      }
      return false;
    }).catch((error: unknown) => {
      // A stream larger than the limit is an answer far too long to be a score, as one that is cut off: no other service
      // gets the message. A tool ends the reading before, and wins.
      throw error instanceof AccessPointError && error.message === DIAGNOSTICS.tooLarge ? new AccessPointError("cut-off", DIAGNOSTICS.tooLarge) : error;
    });
    if (tool) {
      throw new AccessPointError("tool", DIAGNOSTICS.toolCall);
    }
    if (failure !== null) {
      throw failure as AccessPointError;
    }
    if (!completed) {
      throw new AccessPointError("transient", DIAGNOSTICS.endedEarly);
    }
    return output;
  });
}

/** The model catalog of the signed-in account: models meant for display, in the server's order. */
export async function listChatGptModels(point: AccessPoint, deps: ChatGptDeps): Promise<ModelOption[]> {
  const token = await freshAccessToken(point, deps);
  const response = await request(deps.fetch, CHATGPT_MODELS_URL, {
    method: "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (!response.ok) {
    throw planError(response.body, response.status, response.retryAfter, deps.now());
  }
  const body = response.body as { models?: unknown; data?: unknown } | null;
  if (Array.isArray(body?.models)) {
    return boundedModels(
      body.models
        .filter((model): model is { slug: string; display_name?: unknown; visibility?: unknown } =>
          typeof model === "object" && model !== null && typeof (model as { slug?: unknown }).slug === "string",
        )
        .filter((model) => model.visibility === "list")
        .map((model) => ({
          id: model.slug,
          label: typeof model.display_name === "string" && model.display_name !== "" ? model.display_name : model.slug,
        })),
    );
  }
  if (Array.isArray(body?.data)) {
    return boundedModels(
      body.data
        .map((model) => (typeof model === "object" && model !== null ? (model as { id?: unknown }).id : null))
        .filter((id): id is string => typeof id === "string" && id !== "")
        .map((id) => ({ id, label: id })),
    );
  }
  return [];
}
