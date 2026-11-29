// OpenAI-compatible chat completions: OpenAI, Gemini, OpenRouter, Ollama, LM Studio
// and any custom URL, including local bridges.

import { DIAGNOSTICS } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import { llmInstructions, llmPayload, markerToken, parseLlmScore } from "../core/score";
import type { AccessPoint, OutputCap } from "../core/types";
import { confirmSend, postJson, request, requestAddress, statusError } from "./http";
import type { FetchLike } from "./http";

export interface ModelOption {
  id: string;
  label: string;
}

/** No model id or name of a real service comes near this length. */
export const MODEL_TEXT_LIMIT = 200;
/** A model list holds at most this many models; the settings page shows fewer at a time, with a search. */
export const MODEL_LIST_LIMIT = 5000;

/**
 * The models of a list as the pages may show them: an id of at most MODEL_TEXT_LIMIT characters without control
 * characters, each once (the first wins), a name that is too long or empty replaced by the id, and at most
 * MODEL_LIST_LIMIT of them. A server that lists more, or longer ones, cannot make the settings page slow.
 */
export function boundedModels(options: readonly ModelOption[]): ModelOption[] {
  const seen = new Set<string>();
  const kept: ModelOption[] = [];
  for (const option of options) {
    if (kept.length >= MODEL_LIST_LIMIT) {
      break;
    }
    const id = option.id;
    if (id === "" || id.length > MODEL_TEXT_LIMIT || hasControl(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const label = option.label.trim();
    kept.push({ id, label: label === "" || label.length > MODEL_TEXT_LIMIT || hasControl(label) ? id : label });
  }
  return kept;
}

function hasControl(text: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text);
}

/** The address of the service without the trailing slashes, which the adapter adds its own path to. */
function baseUrl(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, "");
}

/**
 * The address a chat service posts the mail to, built once: <address>/chat/completions, the trailing slashes of the
 * address dropped. The consent dialog names it, the agreement holds it and the request goes to it. Null when the
 * address is not valid.
 */
export function chatRoute(endpoint: string): string | null {
  return requestAddress(`${baseUrl(endpoint)}/chat/completions`);
}

function authHeaders(point: AccessPoint): Record<string, string> {
  return point.apiKey === "" ? {} : { authorization: `Bearer ${point.apiKey}` };
}

/** The host of OpenAI's own API, whose requests carry the output cap below before the service learned its own. */
const OPENAI_API_HOST = "api.openai.com";
/**
 * A hard limit on billed output: room for a reasoning model's thinking plus the short answer, the value the Anthropic
 * requests use. A cut-off answer fails anyway.
 */
export const OPENAI_MAX_COMPLETION_TOKENS = 16000;
/** The lower cap for servers whose models cannot give 16,000 tokens. */
const LOWER_MAX_TOKENS = 8192;

/**
 * The fields of the output cap of a request. A service learns its form with the built-in sample (see OUTPUT_CAPS in
 * core/chain.ts); until it did, a request to OpenAI's own API carries `max_completion_tokens` and any other none,
 * because some servers refuse a cap above the output limit of their model.
 */
function capFields(cap: OutputCap | undefined, route: string): Record<string, number> {
  switch (cap ?? (toOpenAiApi(route) ? "completion-16000" : "none")) {
    case "completion-16000":
      return { max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS };
    case "tokens-16000":
      return { max_tokens: OPENAI_MAX_COMPLETION_TOKENS };
    case "tokens-8192":
      return { max_tokens: LOWER_MAX_TOKENS };
    case "none":
      return {};
  }
}

/** True when a chat route goes to OpenAI's own API, the OpenAI preset or any other service at that host. */
function toOpenAiApi(route: string): boolean {
  try {
    return new URL(route).hostname.replace(/\.$/, "") === OPENAI_API_HOST;
  } catch {
    return false;
  }
}

/** True for the type of an item, a content part or a block that is about a tool: a call, a use or its result. */
function isToolType(type: unknown): boolean {
  return typeof type === "string" && (type.includes("tool_call") || type.includes("function_call") || type.endsWith("tool_use") || type.endsWith("tool_result"));
}

/**
 * True when a choice of the answer asks for a tool or a function, in any of the forms compatible servers use: tool
 * calls, a legacy function call, a finish reason that says so, or a content part of a tool.
 */
function choiceUsesTool(choice: unknown): boolean {
  if (typeof choice !== "object" || choice === null) {
    return false;
  }
  const { message, finish_reason: finish } = choice as { message?: unknown; finish_reason?: unknown };
  if (finish === "tool_calls" || finish === "function_call") {
    return true;
  }
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const { tool_calls: toolCalls, function_call: functionCall, content } = message as Record<string, unknown>;
  // An empty list, which some servers send with every answer, is no call; a list with a call, or a single call, is.
  return (
    (Array.isArray(toolCalls) ? toolCalls.length > 0 : typeof toolCalls === "object" && toolCalls !== null) ||
    (typeof functionCall === "object" && functionCall !== null) ||
    (Array.isArray(content) && content.some((part) => typeof part === "object" && part !== null && isToolType((part as { type?: unknown }).type)))
  );
}

/**
 * Text of the first choice: content that is a string, or the text of its parts of the type "text", the only part of a
 * chat answer that carries text. Parts of other types (thinking, for example) are left out, whatever they hold. A
 * text part whose text is not a string, or content that is neither text nor a list, is a malformed answer: it fails,
 * and no score is read from it.
 */
function replyText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (content === null || content === undefined) {
    return "";
  }
  if (!Array.isArray(content)) {
    throw new AccessPointError("setup", DIAGNOSTICS.malformed);
  }
  let text = "";
  for (const part of content) {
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

/**
 * Scores the payload with a chat service. The output cap is the one the service learned (`outputCap`), or `cap` when
 * given: only the test of a service gives one, to learn the form the service accepts with the built-in sample.
 */
export async function scoreOpenAiChat(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { fetch: FetchLike; now: () => number; beforeSend?: () => Promise<boolean> },
  cap?: OutputCap,
): Promise<number> {
  if (point.model === "") {
    throw new AccessPointError("transient", DIAGNOSTICS.noModelSet);
  }
  // The address, the key and the model are read together, before anything is awaited.
  const url = chatRoute(point.endpoint);
  if (url === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.endpointInvalid);
  }
  const headers = authHeaders(point);
  const token = markerToken();
  const body = {
    model: point.model,
    messages: [
      { role: "system", content: llmInstructions(prompt, token) },
      { role: "user", content: llmPayload(payload, token) },
    ],
    ...capFields(cap ?? point.outputCap, url),
  };
  await confirmSend(deps.beforeSend);
  const response = await postJson(deps.fetch, url, headers, body);
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now());
  }
  const choices = (response.body as { choices?: unknown } | null)?.choices;
  // No request offers tools. A model that asks for one anyway was steered by the email or runs as an agent with tools
  // of its own: its answer never counts, whatever else it says. Every choice is looked at first, before a refusal, a
  // cut-off or the score of the first one, so that nothing else can hide a tool.
  if (Array.isArray(choices) && choices.some(choiceUsesTool)) {
    throw new AccessPointError("tool", DIAGNOSTICS.toolCall);
  }
  const choice = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined;
  const message = choice?.message as Record<string, unknown> | undefined;
  if (typeof message !== "object" || message === null) {
    throw new AccessPointError("setup", DIAGNOSTICS.answerMissing);
  }
  if ((typeof message.refusal === "string" && message.refusal !== "") || choice?.finish_reason === "content_filter") {
    throw new AccessPointError("transient", DIAGNOSTICS.refused);
  }
  // An answer the server says it cut off never counts, also when what came is a number.
  if (choice?.finish_reason === "length") {
    throw new AccessPointError("transient", DIAGNOSTICS.cutOff);
  }
  const score = parseLlmScore(replyText(message));
  if (score === null) {
    throw new AccessPointError("setup", DIAGNOSTICS.notNumber);
  }
  return score;
}

/** Models offered by an OpenAI-compatible endpoint (GET <base>/models). */
export async function listOpenAiChatModels(
  point: AccessPoint,
  deps: { fetch: FetchLike; now: () => number },
): Promise<ModelOption[]> {
  const response = await request(deps.fetch, `${baseUrl(point.endpoint)}/models`, {
    method: "GET",
    headers: { accept: "application/json", ...authHeaders(point) },
  });
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now());
  }
  const data = (response.body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    return [];
  }
  return boundedModels(
    data
      .map((item) => (typeof item === "object" && item !== null ? (item as { id?: unknown }).id : null))
      .filter((id): id is string => typeof id === "string" && id !== "")
      .map((id) => ({ id: id.replace(/^models\//, ""), label: id.replace(/^models\//, "") })),
  );
}
