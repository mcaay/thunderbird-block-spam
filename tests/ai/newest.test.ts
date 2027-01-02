// "Sonnet (newest)" and the effort: which model and which effort a request carries.

import { describe, expect, it } from "vitest";
import { createAi } from "../../src/ai";
import { ANTHROPIC_MESSAGES_URL, scoreAnthropic } from "../../src/ai/anthropic";
import { CHATGPT_MODELS_URL, CHATGPT_RESPONSES_URL } from "../../src/ai/chatgpt";
import { statusError } from "../../src/ai/http";
import { effortOf, effortsOf, exactModel, familiesOf, familyChoice, isFamily, nearestEffort, newestIn, newestKnown, recommendedOf } from "../../src/ai/newest";
import { listOpenAiChatModels, scoreOpenAiChat } from "../../src/ai/openaiChat";
import { AccessPointError, isAvailable, runChain } from "../../src/core/chain";
import { effortDiagnostic, modelDiagnostic } from "../../src/core/diagnostics";
import { withoutOldDefault } from "../../src/core/oldModels";
import type { AccessPoint, Effort } from "../../src/core/types";
import { accessPoint } from "../helpers/harness";
import { fakeFetch, jsonResponse, sseResponse } from "../helpers/http";

const NOW = 5_000_000;
const DAY = 24 * 60 * 60 * 1000;
const OPENAI = { type: "openai-chat", endpoint: "https://api.openai.com/v1" } as const;
const GEMINI = { type: "openai-chat", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai" } as const;
const OPENROUTER = { type: "openai-chat", endpoint: "https://openrouter.ai/api/v1" } as const;
const OLLAMA = { type: "openai-chat", endpoint: "http://localhost:11434/v1" } as const;
const ANTHROPIC = { type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL } as const;
const CLAUDE_CODE = { type: "claude-code", endpoint: "" } as const;
const CHATGPT = { type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL } as const;
const DECISIONS = { type: "openai-decisions", endpoint: "" } as const;

describe("the newest model of a family", () => {
  it("is the highest version in the list, never a dated snapshot, a preview or a variant", () => {
    const point = accessPoint({ ...ANTHROPIC, model: "newest:sonnet" });
    expect(newestIn(point, point.model, ["claude-sonnet-5-6", "claude-sonnet-5-10", "claude-sonnet-5-9", "claude-opus-9-9", "claude-sonnet-6-20270101", "claude-sonnet-7-preview"])).toBe("claude-sonnet-5-10");
    expect(newestIn(point, point.model, ["claude-sonnet-5-6", "claude-sonnet-6"])).toBe("claude-sonnet-6");
    expect(newestIn(point, point.model, ["claude-opus-9-9"])).toBeNull();
    const gpt = accessPoint({ ...OPENAI, model: "newest:luna" });
    expect(newestIn(gpt, gpt.model, ["gpt-6-luna", "gpt-6.4-luna", "gpt-6.10-luna", "gpt-7-luna-mini", "gpt-9-sol"])).toBe("gpt-6.10-luna");
  });

  it("is the built-in one until the list was read, and what is known of another family counts for nothing", () => {
    const point = accessPoint({ ...OPENAI, model: "newest:luna" });
    expect(exactModel(point)).toBe("gpt-6-luna");
    expect(exactModel({ ...point, newest: newestKnown(point.model, "gpt-6.4-luna", NOW) })).toBe("gpt-6.4-luna");
    expect(exactModel({ ...point, newest: newestKnown("newest:sol", "gpt-6.4-sol", NOW) })).toBe("gpt-6-luna");
    expect(exactModel({ ...point, model: "gpt-5" })).toBe("gpt-5");
    expect(familyChoice(CHATGPT, "gpt-6.9-terra")).toBe("newest:terra");
    expect(familyChoice(CHATGPT, "gpt-oss")).toBe("gpt-oss");
    expect(familyChoice(CLAUDE_CODE, "claude-opus-5-6")).toBe("opus");
  });

  it("offers Terra among the GPT families, and recommends Luna and Sonnet with the effort Medium", () => {
    for (const service of [OPENAI, CHATGPT]) {
      expect(familiesOf(service)?.map((family) => family.name)).toEqual(["Astra", "Sol", "Terra", "Luna"]);
      expect(recommendedOf(service)).toEqual({ model: "newest:luna", effort: "medium" });
    }
    expect(recommendedOf(ANTHROPIC)).toEqual({ model: "newest:sonnet", effort: "medium" });
    expect(recommendedOf(CLAUDE_CODE)).toEqual({ model: "sonnet", effort: "medium" });
    expect(recommendedOf(GEMINI)).toBeNull();
    expect(familiesOf(OPENROUTER)).toBeNull();
  });

  const ai = (fetch: ReturnType<typeof fakeFetch>["fetch"], stored: { count: number }) =>
    createAi({
      fetch,
      askClaude: async () => Promise.reject(new Error("not asked here")),
      now: () => NOW,
      answerSeconds: () => 15,
      persist: async () => void (stored.count += 1),
      hasHostPermission: async () => true,
      maySendMail: async () => true,
      destinationApproved: () => true,
    });
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

  it("is looked up after a request, at most once a day, and the next request names it with the effort of the service", async () => {
    const http = fakeFetch((request) =>
      request.url.endsWith("/models") ? jsonResponse({ data: [{ id: "gpt-6-luna" }, { id: "gpt-6.4-luna" }] }) : jsonResponse({ choices: [{ message: { content: "0.2" } }] }),
    );
    const stored = { count: 0 };
    const service = ai(http.fetch, stored);
    const point = accessPoint({ ...OPENAI, model: "newest:luna", effort: "max" });
    await service.score(point, "p", "m");
    await settled();
    expect(point.newest).toMatchObject({ family: "luna", id: "gpt-6.4-luna", at: NOW, last: "gpt-6-luna" });
    await service.score(point, "p", "m");
    await settled();
    const sent = http.requests.filter((request) => !request.url.endsWith("/models")).map((request) => request.json as Record<string, unknown>);
    // Max is not among the efforts of the family with a key: the nearest lower one goes, and so the settings page says.
    expect(sent.map(({ model, reasoning_effort }) => [model, reasoning_effort])).toEqual([["gpt-6-luna", "xhigh"], ["gpt-6.4-luna", "xhigh"]]);
    expect(http.requests.filter((request) => request.url.endsWith("/models"))).toHaveLength(1);
    expect(stored.count).toBeGreaterThan(0);
  });

  it("is looked for again after an hour when the list does not name the family", async () => {
    const http = fakeFetch((request) => (request.url.endsWith("/models") ? jsonResponse({ data: [{ id: "other" }] }) : jsonResponse({ choices: [{ message: { content: "0.2" } }] })));
    const point = accessPoint({ ...OPENAI, model: "newest:luna" });
    await ai(http.fetch, { count: 0 }).score(point, "p", "m");
    await settled();
    expect(point.newest).toMatchObject({ id: "gpt-6-luna", at: NOW - DAY + 60 * 60 * 1000 });
  });

  it("is not looked for, and nothing is stored, while a ChatGPT service has no sign-in: it may be taken out for a moment", async () => {
    const http = fakeFetch({ [CHATGPT_MODELS_URL]: () => jsonResponse({ models: [] }), [CHATGPT_RESPONSES_URL]: () => sseResponse([]) });
    const stored = { count: 0 };
    const point = accessPoint({ ...CHATGPT, model: "newest:luna", auth: null });
    await expect(ai(http.fetch, stored).score(point, "p", "m")).rejects.toBeInstanceOf(AccessPointError);
    await settled();
    expect(http.requests).toEqual([]);
    expect(stored.count).toBe(0);
    expect(point.newest).toBeUndefined();
  });

  it("asks once more with a model of the list when the one Block Spam knows is refused and the list was never read", async () => {
    const http = fakeFetch((request) => {
      if (request.url.endsWith("/models")) {
        return jsonResponse({ data: [{ id: "gpt-5-luna" }] });
      }
      return (request.json as { model: string }).model === "gpt-5-luna" ? jsonResponse({ choices: [{ message: { content: "0.3" } }] }) : jsonResponse({ error: { code: "model_not_found" } }, 404);
    });
    const point = accessPoint({ ...OPENAI, model: "newest:luna" });
    expect(await ai(http.fetch, { count: 0 }).score(point, "p", "m")).toBe(0.3);
    expect(exactModel(point)).toBe("gpt-5-luna");
    expect(isAvailable(point, NOW)).toBe(true);
  });

  /** A service whose list answers once the test lets it, and that knows only `known`. */
  function listedLater(known: string, listed: readonly string[]) {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const http = fakeFetch(async (request) => {
      if (request.url.endsWith("/models")) {
        await opened;
        return jsonResponse({ data: listed.map((id) => ({ id })) });
      }
      return (request.json as { model: string }).model === known ? jsonResponse({ choices: [{ message: { content: "0.3" } }] }) : jsonResponse({ error: { code: "model_not_found" } }, 404);
    });
    return { http, open: () => open(), count: (model: string) => http.requests.filter((request) => (request.json as { model?: string } | null)?.model === model).length };
  }

  it("is looked up once for messages that are asked about at the same time, and each goes on with what was found", async () => {
    const { http, open, count } = listedLater("gpt-5-luna", ["gpt-5-luna"]);
    const service = ai(http.fetch, { count: 0 });
    const point = accessPoint({ ...OPENAI, model: "newest:luna" });
    const decide = () => runChain([point], (item) => service.score(item, "p", "m"), () => NOW, { probe: (item) => service.score(item, "p", "sample") });
    const both = [decide(), decide()];
    await settled();
    // Both were refused, and nothing is decided about the service while its list is read.
    expect([count("gpt-6-luna"), point.needsAttention]).toEqual([2, false]);
    open();
    expect((await Promise.all(both)).map((result) => result.verdict?.score)).toEqual([0.3, 0.3]);
    expect(point).toMatchObject({ needsAttention: false, lastError: "" });
    expect(point.hold).toBeUndefined();
    expect(http.requests.filter((request) => request.url.endsWith("/models"))).toHaveLength(1);
    expect(count("gpt-5-luna")).toBe(2);
  });

  it("that does not answer gives way to the last one that worked for every message asked about at the same time", async () => {
    const { http, open, count } = listedLater("gpt-6-luna", ["gpt-6-luna"]);
    open();
    const service = ai(http.fetch, { count: 0 });
    const point = accessPoint({ ...OPENAI, model: "newest:luna", newest: { family: "luna", id: "gpt-7-luna", at: NOW, last: "gpt-6-luna" } });
    expect(await Promise.all([service.score(point, "p", "m"), service.score(point, "p", "m")])).toEqual([0.3, 0.3]);
    expect([count("gpt-7-luna"), count("gpt-6-luna")]).toEqual([2, 2]);
  });

  it("is not asked with what was found when the service was edited meanwhile", async () => {
    const { http, open, count } = listedLater("gpt-5-luna", ["gpt-5-luna"]);
    const point = accessPoint({ ...OPENAI, model: "newest:luna" });
    const scoring = ai(http.fetch, { count: 0 }).score(point, "p", "m");
    scoring.catch(() => undefined);
    await settled();
    point.model = "gpt-5-luna";
    open();
    await expect(scoring).rejects.toBeInstanceOf(AccessPointError);
    expect(count("gpt-5-luna")).toBe(0);
  });
});

describe("the effort", () => {
  it("is the chosen one or the nearest lower one the model takes, for a family without a choice its maker's default, and for an exact model nothing", () => {
    const of = (service: Pick<AccessPoint, "type" | "endpoint">, model: string, effort?: Effort): Effort | undefined => effortOf({ ...service, model, ...(effort === undefined ? {} : { effort }) });
    expect(of(ANTHROPIC, "newest:sonnet")).toBe("medium");
    expect(of(CLAUDE_CODE, "sonnet")).toBe("medium");
    expect(of(GEMINI, "newest:hydrogen")).toBe("high");
    expect(of(GEMINI, "newest:carbon")).toBe("medium");
    expect(of(ANTHROPIC, "claude-sonnet-5-6")).toBeUndefined();
    expect(of(OLLAMA, "qwen3:8b")).toBeUndefined();
    expect(of(ANTHROPIC, "newest:fable", "max")).toBe("max");
    expect(of(OPENAI, "newest:luna", "max")).toBe("xhigh");
    expect(of(CHATGPT, "newest:luna", "max")).toBe("max");
    expect(of(GEMINI, "newest:carbon", "max")).toBe("high");
    // "None" is nothing Astra and Claude take: the lowest one instead.
    expect(of(OPENAI, "newest:astra", "none")).toBe("low");
    expect(of(OPENAI, "newest:terra", "none")).toBe("none");
    expect(of(ANTHROPIC, "claude-haiku-5-5", "minimal")).toBe("low");
  });

  it("is offered where a service takes one, for every kind of service", () => {
    expect(effortsOf(DECISIONS, "gpt-6-luna")).toEqual([]);
    expect(effortsOf({ type: "systemone", endpoint: "https://a.example" }, "")).toEqual([]);
    expect(effortsOf(OPENROUTER, "any")).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(effortsOf(OLLAMA, "qwen3:8b")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    for (const service of [ANTHROPIC, CLAUDE_CODE, CHATGPT, OPENAI, GEMINI]) {
      for (const family of familiesOf(service) ?? []) {
        expect(isFamily(service, family.value)).toBe(true);
        expect(effortsOf(service, family.value), family.name).toEqual(expect.arrayContaining(["low", "medium", "high"]));
        // The exact id of the family takes the same.
        expect(effortsOf(service, family.builtIn)).toEqual(effortsOf(service, family.value));
      }
    }
    expect(nearestEffort([], "high")).toBeUndefined();
  });

  it("goes to OpenRouter in its own form and to every other chat service in OpenAI's, with room for the answer that fits it", async () => {
    const sent = async (point: AccessPoint): Promise<Record<string, unknown>> => {
      const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }] }));
      await scoreOpenAiChat(point, "p", "m", { fetch: http.fetch, now: () => NOW });
      return http.requests[0]?.json as Record<string, unknown>;
    };
    expect(await sent(accessPoint({ ...OPENROUTER, effort: "high" }))).toMatchObject({ reasoning: { effort: "high" } });
    expect(await sent(accessPoint({ ...OPENROUTER, effort: "high" }))).not.toHaveProperty("reasoning_effort");
    expect(await sent(accessPoint({ ...OLLAMA, effort: "high" }))).toMatchObject({ reasoning_effort: "high" });
    const plain = await sent(accessPoint({ ...OLLAMA }));
    expect("reasoning_effort" in plain || "reasoning" in plain).toBe(false);
    // OpenAI documents more than the largest room: the form it learned always has the room of the effort.
    expect(await sent(accessPoint({ ...OPENAI, effort: "high" }))).toMatchObject({ max_completion_tokens: 32_000 });
    expect(await sent(accessPoint({ ...OPENAI, effort: "xhigh", outputCap: "completion-16000" }))).toMatchObject({ max_completion_tokens: 64_000 });
    // Any other server has it only once its test learned that it takes that much.
    expect(await sent(accessPoint({ ...OLLAMA, effort: "max", outputCap: "tokens-16000" }))).toMatchObject({ max_tokens: 16_000 });
    expect(await sent(accessPoint({ ...OLLAMA, effort: "max", outputCap: "tokens-large" }))).toMatchObject({ max_tokens: 64_000 });
  });

  it("of OpenRouter's list is read per model: all, some, or none", async () => {
    const http = fakeFetch(() =>
      jsonResponse({ data: [{ id: "a/all", reasoning: { supported_efforts: null } }, { id: "a/some", reasoning: { supported_efforts: ["high", "low", "odd"] } }, { id: "a/none" }] }),
    );
    const deps = { fetch: http.fetch, now: () => NOW };
    const models = await listOpenAiChatModels(accessPoint({ ...OPENROUTER }), deps);
    expect(models.map(({ id, efforts }) => [id, efforts])).toEqual([["a/all", undefined], ["a/some", ["low", "high"]], ["a/none", []]]);
    expect((await listOpenAiChatModels(accessPoint({ ...OLLAMA }), deps)).every((model) => model.efforts === undefined)).toBe(true);
  });
});

describe("a refused model and a refused effort", () => {
  const refusal = (status: number, body: unknown, effort?: string): AccessPointError => statusError(status, body, null, NOW, effort);

  it("are told apart in the add-on's own words, whatever form the service says it in, and its words are not kept", () => {
    for (const [status, body] of [
      [404, { error: { code: "model_not_found", message: "The model x does not exist or you do not have access to it." } }],
      [403, { error: { message: "The model gpt-9 is not available on your plan", param: "model" } }],
      [400, [{ error: { message: "models/gemini-9 is not found: model not found" } }]],
      [400, { detail: "The 'gpt-6.3-astra' model is not supported when using this account." }],
      [400, { error: { message: "foo/bar is not a valid model ID" } }],
    ] as const) {
      expect(refusal(status, body), JSON.stringify(body)).toMatchObject({ kind: "setup", message: modelDiagnostic(status), status });
    }
    for (const body of [{ error: { message: "Unsupported value: 'max' is not supported with this model.", param: "reasoning_effort" } }, { error: { message: "output_config.effort: this model does not support effort" } }]) {
      expect(refusal(400, body, "max"), JSON.stringify(body)).toMatchObject({ kind: "setup", message: effortDiagnostic("max") });
    }
    // A wrong key stays one, and so does a request in which something else is wrong.
    expect(refusal(403, { error: { message: "You do not have permission" } })).toMatchObject({ kind: "auth", message: "HTTP 403" });
    expect(refusal(400, { error: { message: "max_tokens is not supported with this model. Use max_completion_tokens.", param: "max_tokens" } })).toMatchObject({ message: "HTTP 400", notTheCap: false });
    expect(refusal(400, { error: { message: "Invalid value", param: "messages" } })).toMatchObject({ notTheCap: true });
  });

  it("of Claude names the effort that was asked for", async () => {
    const http = fakeFetch(() => jsonResponse({ error: { type: "invalid_request_error", message: "This model does not support the effort parameter." } }, 400));
    await expect(scoreAnthropic(accessPoint({ ...ANTHROPIC, model: "claude-3", effort: "high" }), "p", "m", { fetch: http.fetch, now: () => NOW })).rejects.toMatchObject({ message: effortDiagnostic("high") });
  });
});

describe("the default models of earlier versions", () => {
  it("become the newest of their family, and any other id stays what somebody typed", () => {
    const now = (service: Pick<AccessPoint, "type" | "endpoint">, model: string): string => withoutOldDefault({ ...service, model });
    expect(now(OPENAI, "gpt-6-luna")).toBe("newest:luna");
    expect(now(GEMINI, "gemini-4-hydrogen")).toBe("newest:hydrogen");
    expect(now(ANTHROPIC, "claude-sonnet-5-5")).toBe("newest:sonnet");
    expect(now(ANTHROPIC, "claude-sonnet-5-6")).toBe("newest:sonnet");
    expect(now(CLAUDE_CODE, "claude-sonnet-5-6")).toBe("sonnet");
    expect(now(CHATGPT, "")).toBe("newest:luna");
    expect(now(CHATGPT, "gpt-6.2-sol")).toBe("newest:sol");
    for (const [service, model] of [[OPENAI, "gpt-6.2-sol"], [OPENROUTER, "gpt-6-luna"], [OLLAMA, "gpt-6-luna"], [ANTHROPIC, "claude-haiku-5-5"], [CHATGPT, "gpt-oss"], [DECISIONS, "gpt-6-luna"], [ANTHROPIC, ""]] as const) {
      expect(now(service, model), model).toBe(model);
    }
  });
});
