// OpenAI-compatible chat completions: OpenAI, Gemini, OpenRouter, Ollama, LM Studio
// and any custom URL, including local bridges.

import { DIAGNOSTICS } from "../core/diagnostics";
import { AccessPointError, answerTimeout, outputRoom } from "../core/chain";
import { llmInstructions, llmPayload, markerToken, parseLlmScore } from "../core/score";
import { EFFORTS } from "../core/types";
import type { AccessPoint, Effort, OutputCap } from "../core/types";
import { postMail, request, requestAddress, statusError, textOfParts } from "./http";
import type { FetchLike } from "./http";

export interface ModelOption {
  id: string;
  label: string;
  /** The efforts the model takes, where the service says so (OpenRouter): none at all for an empty list. Missing when it does not say. */
  efforts?: Effort[];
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
    kept.push({ id, label: label === "" || label.length > MODEL_TEXT_LIMIT || hasControl(label) ? id : label, ...(option.efforts === undefined ? {} : { efforts: option.efforts }) });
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
const GEMINI_API_HOST = "generativelanguage.googleapis.com";
const OPENROUTER_HOST = "openrouter.ai";
/**
 * A hard limit on billed output: room for a reasoning model's thinking plus the short answer, the value the Anthropic
 * requests use. A cut-off answer fails anyway. A high effort gets more, see outputRoom in core/chain.ts.
 */
export const OPENAI_MAX_COMPLETION_TOKENS = outputRoom(undefined);
/** The lower cap for servers whose models cannot give 16,000 tokens. */
const LOWER_MAX_TOKENS = 8192;

/**
 * The fields of the output cap of a request. A service learns its form with the built-in sample (see OUTPUT_CAPS in
 * core/chain.ts); until it did, a request to OpenAI's own API carries `max_completion_tokens` and any other none,
 * because some servers refuse a cap above the output limit of their model. OpenAI and Gemini document more than the
 * largest room, so there the learned form always has the room of the effort.
 */
function capFields(cap: OutputCap | undefined, route: string, effort: Effort | undefined): Record<string, number> {
  const room = outputRoom(effort);
  const documented = goesTo(route, OPENAI_API_HOST) || goesTo(route, GEMINI_API_HOST);
  switch (cap ?? (goesTo(route, OPENAI_API_HOST) ? "completion-16000" : "none")) {
    case "completion-large":
      return { max_completion_tokens: room };
    case "tokens-large":
      return { max_tokens: room };
    case "completion-16000":
      return { max_completion_tokens: documented ? room : OPENAI_MAX_COMPLETION_TOKENS };
    case "tokens-16000":
      return { max_tokens: documented ? room : OPENAI_MAX_COMPLETION_TOKENS };
    case "tokens-8192":
      return { max_tokens: LOWER_MAX_TOKENS };
    case "none":
      return {};
  }
}

/** True when a chat route goes to this host, from its preset or any other service at that host. */
function goesTo(route: string, host: string): boolean {
  try {
    return new URL(route).hostname.replace(/\.$/, "") === host;
  } catch {
    return false;
  }
}

/** True for the type of an item, a content part or a block that is about a tool: a call, a use or its result. */
function isToolType(type: unknown): boolean {
  return typeof type === "string" && (type.includes("tool_call") || type.includes("function_call") || type.endsWith("tool_use") || type.endsWith("tool_result"));
}

/**
 * The role a message of the answer declares, in lower case: "" when it declares none (some compatible servers leave
 * it out), null when it is not text at all.
 */
function declaredRole(message: Record<string, unknown>): string | null {
  const role = message.role;
  if (role === undefined || role === null) {
    return "";
  }
  return typeof role === "string" ? role.trim().toLowerCase() : null;
}

/** The roles of a message that a tool or a function wrote: such a message is tool activity, whatever it holds. */
const TOOL_ROLES: ReadonlySet<string> = new Set(["tool", "function"]);

/**
 * True when a choice of the answer asks for a tool or a function, in any of the forms compatible servers use: tool
 * calls, a legacy function call, a finish reason that says so, a content part of a tool, or a message in the role of a
 * tool or a function.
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
    TOOL_ROLES.has(declaredRole(message as Record<string, unknown>) ?? "") ||
    (Array.isArray(toolCalls) ? toolCalls.length > 0 : typeof toolCalls === "object" && toolCalls !== null) ||
    (typeof functionCall === "object" && functionCall !== null) ||
    (Array.isArray(content) && content.some((part) => typeof part === "object" && part !== null && isToolType((part as { type?: unknown }).type)))
  );
}

/** True for a finish reason that says the answer failed (OpenRouter and other compatible servers send "error"). */
function finishedWithError(finish: unknown): boolean {
  return typeof finish === "string" && finish.toLowerCase().includes("error");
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
  return textOfParts(content);
}

/**
 * Scores the payload with a chat service. The output cap is the one the service learned (`outputCap`), or `cap` when
 * given: only the test of a service gives one, to learn the form the service accepts with the built-in sample. The
 * answer is waited for as its effort asks, or for `timeoutMs`.
 */
export async function scoreOpenAiChat(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { fetch: FetchLike; now: () => number; beforeSend?: () => Promise<boolean> },
  cap?: OutputCap,
  timeoutMs: number = answerTimeout(point.effort),
): Promise<number> {
  if (point.model === "") {
    throw new AccessPointError("setup", DIAGNOSTICS.noModelSet);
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
    ...capFields(cap ?? point.outputCap, url, point.effort),
    // Only where one is set, see effortOf in newest.ts. OpenRouter has a form of its own, every other service takes OpenAI's.
    ...(point.effort === undefined ? {} : goesTo(url, OPENROUTER_HOST) ? { reasoning: { effort: point.effort } } : { reasoning_effort: point.effort }),
  };
  const choices = ((await postMail(deps, url, headers, body, timeoutMs, point.effort)) as { choices?: unknown } | null)?.choices;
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
  // Only the model's own message carries a score. A message in another role (the user's, the system's) is no answer
  // of the model, and an answer the server says failed counts for nothing either, whatever text came with it. A
  // message that declares no role, as some compatible servers send it, is the model's.
  const role = declaredRole(message);
  if (role !== "" && role !== "assistant") {
    throw new AccessPointError("setup", DIAGNOSTICS.malformed);
  }
  if (finishedWithError(choice?.finish_reason)) {
    throw new AccessPointError("transient", DIAGNOSTICS.answerError);
  }
  if ((typeof message.refusal === "string" && message.refusal !== "") || choice?.finish_reason === "content_filter") {
    throw new AccessPointError("transient", DIAGNOSTICS.refused);
  }
  // An answer the server says it cut off never counts, also when what came is a number, and no other service gets the
  // message: it would most likely be billed to its cap too.
  if (choice?.finish_reason === "length") {
    throw new AccessPointError("cut-off", DIAGNOSTICS.cutOff);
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
  const says = goesTo(point.endpoint.trim(), OPENROUTER_HOST);
  return boundedModels(
    data.flatMap((item): ModelOption[] => {
      const { id, reasoning } = (typeof item === "object" && item !== null ? item : {}) as { id?: unknown; reasoning?: unknown };
      if (typeof id !== "string" || id === "") {
        return [];
      }
      const plain = id.replace(/^models\//, "");
      const efforts = says ? effortsIn(reasoning) : undefined;
      return [{ id: plain, label: plain, ...(efforts === undefined ? {} : { efforts }) }];
    }),
  );
}

/**
 * The efforts OpenRouter's list names for a model (openrouter.ai/docs/use-cases/reasoning-tokens): all when
 * `supported_efforts` is null (undefined here), none when the model has no such field.
 */
function effortsIn(reasoning: unknown): Effort[] | undefined {
  const taken = typeof reasoning === "object" && reasoning !== null ? (reasoning as { supported_efforts?: unknown }).supported_efforts : undefined;
  return taken === null ? undefined : Array.isArray(taken) ? EFFORTS.filter((effort) => taken.includes(effort)) : [];
}
