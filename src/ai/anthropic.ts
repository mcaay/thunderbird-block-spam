// Anthropic Messages API: Claude with an API key.
//
// Raw HTTP on purpose: the add-on has one runtime dependency (tldts) and bundles no
// SDK. The request is the documented Messages API shape.

import { DIAGNOSTICS } from "../core/diagnostics";
import { AccessPointError, answerTimeout } from "../core/chain";
import { llmInstructions, llmPayload, markerToken, parseLlmScore } from "../core/score";
import type { AccessPoint } from "../core/types";
import { postMail, request as httpRequest, statusError, textOfParts } from "./http";
import type { FetchLike } from "./http";

export const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_MODELS_URL = "https://api.anthropic.com/v1/models?limit=1000";
const ANTHROPIC_VERSION = "2026-10-21";
/** Room for the model's thinking plus the short answer. A hard limit on total output. */
const MAX_TOKENS = 16000;
/**
 * Thinking cannot be switched off on current models, so its depth is set by the effort.
 * Medium is the owner's choice, until the user makes another.
 */
const EFFORT = "medium";
/**
 * Models whose safety classifiers can decline a request (stop reason "refusal") and that
 * accept the server-side fallback: the API then runs the same request on another model
 * inside the same call. Spam is often phishing or a malware lure, which is what such
 * classifiers look for. Other models are sent the plain request.
 */
const FALLBACK_MODELS: ReadonlySet<string> = new Set([
  "claude-sonnet-5-6",
  "claude-sonnet-5-5",
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-fable-5-2",
  "claude-fable-5-1",
]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export async function scoreAnthropic(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { fetch: FetchLike; now: () => number; beforeSend?: () => Promise<boolean> },
): Promise<number> {
  // The key and the model are read together, before anything is awaited.
  const withFallback = FALLBACK_MODELS.has(point.model);
  const token = markerToken();
  const headers = {
    "x-api-key": point.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
    // The request comes from an add-on page and carries an Origin header. The API
    // accepts such requests only with this header.
    "anthropic-dangerous-direct-browser-access": "true",
    ...(withFallback ? { "anthropic-beta": FALLBACK_BETA } : {}),
  };
  const request = {
    model: point.model,
    max_tokens: MAX_TOKENS,
    system: llmInstructions(prompt, token),
    messages: [{ role: "user", content: llmPayload(payload, token) }],
    output_config: { effort: point.effort ?? EFFORT },
    // "default" lets the API choose the fallback model by the kind of refusal.
    ...(withFallback ? { fallbacks: "default" } : {}),
  };
  const body = (await postMail(deps, ANTHROPIC_MESSAGES_URL, headers, request, answerTimeout(point.effort))) as { stop_reason?: unknown; content?: unknown; role?: unknown } | null;
  const blocks = Array.isArray(body?.content) ? body.content : [];
  // No request offers tools. An answer that uses one (a client tool, a server tool or an MCP connector, or the result of
  // one) never counts, whatever else it says. Every block is looked at first, before a refusal or a cut-off.
  const usesTool = blocks.some((block) => {
    const type = typeof block === "object" && block !== null ? (block as { type?: unknown }).type : null;
    return typeof type === "string" && (type.endsWith("tool_use") || type.endsWith("tool_result"));
  });
  if (body?.stop_reason === "tool_use" || usesTool) {
    throw new AccessPointError("tool", DIAGNOSTICS.toolCall);
  }
  // Only the model's own message carries a score: an answer that declares another role is malformed.
  if (body?.role !== undefined && body.role !== "assistant") {
    throw new AccessPointError("setup", DIAGNOSTICS.malformed);
  }
  // Then the stop reason, before the text is read. A refusal here means that the model and, where one was asked for,
  // its fallback both declined.
  if (body?.stop_reason === "refusal") {
    throw new AccessPointError("transient", DIAGNOSTICS.refused);
  }
  // An answer that stopped before its end never counts, also when what came is a number, and no other service gets the
  // message: it would most likely be billed to its cap too.
  if (body?.stop_reason === "max_tokens" || body?.stop_reason === "pause_turn" || body?.stop_reason === "model_context_window_exceeded") {
    throw new AccessPointError("cut-off", DIAGNOSTICS.cutOff);
  }
  // Only text blocks carry the answer (a thinking block is left out); one with anything but text gives no score.
  const score = parseLlmScore(textOfParts(blocks));
  if (score === null) {
    throw new AccessPointError("setup", DIAGNOSTICS.notNumber);
  }
  return score;
}

/** The ids of the models the key can use. Sends nothing but the key. */
export async function listAnthropicModels(point: AccessPoint, deps: { fetch: FetchLike; now: () => number }): Promise<string[]> {
  const response = await httpRequest(deps.fetch, ANTHROPIC_MODELS_URL, {
    method: "GET",
    headers: { accept: "application/json", "x-api-key": point.apiKey, "anthropic-version": ANTHROPIC_VERSION, "anthropic-dangerous-direct-browser-access": "true" },
  });
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now());
  }
  const data = (response.body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data.map((item) => (item as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === "string") : [];
}
