import { describe, expect, it, vi } from "vitest";
import { createAi as createAiWith } from "../../src/ai";
import { ANTHROPIC_MESSAGES_URL, scoreAnthropic } from "../../src/ai/anthropic";
import { CHATGPT_RESPONSES_URL } from "../../src/ai/chatgpt";
import { TOKEN_URL } from "../../src/ai/chatgptAuth";
import {
  errorCodeFromBody,
  isConcreteHost,
  isLoopbackHost,
  isServicePattern,
  originPattern,
  parseRetryAfter,
  postForm,
  privateInit,
  readText,
  request,
  REQUEST_USER_AGENT,
  requestUserAgent,
  RESPONSE_LIMIT_BYTES,
  statusError,
  validateEndpoint,
} from "../../src/ai/http";
import { boundedModels, listOpenAiChatModels, MODEL_LIST_LIMIT, MODEL_TEXT_LIMIT, OPENAI_MAX_COMPLETION_TOKENS, scoreOpenAiChat } from "../../src/ai/openaiChat";
import { OPENAI_DECISIONS_URL, scoreOpenAiDecisions } from "../../src/ai/openaiDecisions";
import {
  checkDefinition,
  checkImportedDefinition,
  destinationLabel,
  destinationOf,
  FIXED_ENDPOINTS,
  newAccessPoint,
  normalizeDefinition,
  PRESET_GROUPS,
  PRESETS,
  requiredOrigins,
  routeOf,
} from "../../src/ai/presets";
import { sha256Hex } from "../../src/ai/digest";
import { readSystemOneAnswer, scoreSystemOne } from "../../src/ai/systemOne";
import { AccessPointError, runChain } from "../../src/core/chain";
import { SendCancelled } from "../../src/core/ports";
import { FIXED_INSTRUCTIONS, fixedInstructions } from "../../src/core/score";
import type { AccessPoint } from "../../src/core/types";
import { accessPoint } from "../helpers/harness";
import { fakeFetch, jsonResponse, tokenOf } from "../helpers/http";
import type { Handler } from "../helpers/http";

const NOW = 5_000_000;
const PROMPT = "Is this email spam for its recipient?";
const PAYLOAD = "From: a@b.example\nTo: me@c.example\nSubject: Hi\nDate: \n\nBody";

type AiDeps = Parameters<typeof createAiWith>[0];
/** The add-on for the Claude subscription is not there, unless a test says so: see claudeCode.test.ts. */
const createAi = (deps: Omit<AiDeps, "askClaude" | "answerSeconds"> & Partial<Pick<AiDeps, "answerSeconds">>) =>
  createAiWith({ askClaude: async () => Promise.reject(new Error("not asked here")), answerSeconds: () => 15, ...deps });

function deps(handler: Handler) {
  const http = fakeFetch(handler);
  return { http, deps: { fetch: http.fetch, now: () => NOW } };
}

async function failure(run: Promise<unknown>): Promise<AccessPointError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof AccessPointError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a failure");
}

describe("HTTP helpers", () => {
  it("classifies status codes as the chain expects", () => {
    expect(statusError(401, {}, null, NOW).kind).toBe("auth");
    expect(statusError(403, {}, null, NOW).kind).toBe("auth");
    expect(statusError(429, {}, null, NOW)).toMatchObject({ kind: "quota", retryAfterMs: null });
    expect(statusError(429, {}, "120", NOW)).toMatchObject({ kind: "quota", retryAfterMs: 120_000 });
    expect(statusError(402, {}, null, NOW).kind).toBe("quota");
    // A request that is wrong whatever it carries: probed with the sample, and the service needs attention when it fails too.
    for (const status of [400, 404, 422]) {
      expect(statusError(status, {}, null, NOW).kind, String(status)).toBe("setup");
    }
    for (const status of [408, 413, 500, 502, 503, 529]) {
      expect(statusError(status, {}, null, NOW).kind, String(status)).toBe("transient");
    }
  });

  it("reads Retry-After as seconds or as a date", () => {
    expect(parseRetryAfter("30", NOW)).toBe(30_000);
    expect(parseRetryAfter("0", NOW)).toBe(1000);
    expect(parseRetryAfter(new Date(NOW + 45_000).toUTCString(), NOW)).toBeGreaterThan(40_000);
    expect(parseRetryAfter(null, NOW)).toBeNull();
    expect(parseRetryAfter("soon", NOW)).toBeNull();
    expect(parseRetryAfter("-5", NOW)).toBeNull();
  });

  it("refuses redirects for every request, and sends no cookies, no list of languages and no operating system", async () => {
    const { http, deps: context } = deps(() => jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } }));
    await scoreSystemOne(accessPoint({ type: "systemone", endpoint: "http://localhost:8000/v1/systemone" }), PROMPT, PAYLOAD, context);
    await postForm(http.fetch, "https://auth.example/token", { grant_type: "refresh_token" });
    await request(http.fetch, "https://api.example.com/v1/models", { method: "GET" });
    // A request that asks to follow a redirect does not follow one either.
    await request(http.fetch, "https://api.example.com/v1/other", { method: "GET", redirect: "follow" });
    expect(http.requests.map((sent) => [sent.credentials, sent.headers["accept-language"], sent.headers["user-agent"]])).toEqual(
      Array(4).fill(["omit", "en", REQUEST_USER_AGENT]),
    );
    expect(privateInit({ headers: new Headers({ Authorization: "Bearer k", "Accept-Language": "pl", "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) Thunderbird/153.7.1" }) })).toEqual({
      headers: { authorization: "Bearer k", "accept-language": "en", "user-agent": REQUEST_USER_AGENT },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    expect(http.requests.map((sent) => [sent.method, sent.redirect])).toEqual([
      ["POST", "error"],
      ["POST", "error"],
      ["GET", "error"],
      ["GET", "error"],
    ]);
  });

  it("names Thunderbird and its major version in the User-Agent, never the operating system or the exact version", () => {
    for (const own of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:153.0) Gecko/20100101 Thunderbird/153.7.0",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Thunderbird/153.7.1",
      "Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Thunderbird/153.10.2",
    ]) {
      expect(requestUserAgent(own), own).toBe("Mozilla/5.0 Thunderbird/153");
    }
    expect(requestUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:154.0) Gecko/20100101 Firefox/154.0")).toBe("Mozilla/5.0 Thunderbird/154");
    expect(requestUserAgent("")).toBe("Mozilla/5.0 Thunderbird");
    expect(REQUEST_USER_AGENT).toMatch(/^Mozilla\/5\.0 Thunderbird(\/\d+)?$/);
  });

  it("reads at most 4 MB of an answer", async () => {
    const megabyte = new TextEncoder().encode(" ".repeat(1024 * 1024));
    const huge = (chunks: number): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < chunks; index += 1) {
              controller.enqueue(megabyte);
            }
            controller.enqueue(new TextEncoder().encode('{"answers":{"spam":{"type":"noul","noul":0.4}}}'));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const small = await request(async () => huge(3), "https://api.example.com/x", { method: "GET" });
    expect(small.body).toEqual({ answers: { spam: { type: "noul", noul: 0.4 } } });
    const refused = await failure(request(async () => huge(5), "https://api.example.com/x", { method: "GET" }));
    expect(refused).toMatchObject({ kind: "transient", message: "the answer is too large" });
    expect(RESPONSE_LIMIT_BYTES).toBe(4 * 1024 * 1024);
    expect(await readText(new Response("x".repeat(11)), 10).catch((error: unknown) => error)).toBeInstanceOf(AccessPointError);
    expect(await readText(new Response("x".repeat(10)), 10)).toBe("x".repeat(10));
  });

  it("caps Retry-After at a day, also when the number of seconds overflows", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(parseRetryAfter("1e306", NOW)).toBe(day);
    expect(parseRetryAfter(String(3 * 24 * 60 * 60), NOW)).toBe(day);
    expect(parseRetryAfter("Fri, 31 Dec 9999 23:59:59 GMT", NOW)).toBe(day);
    expect(parseRetryAfter("Infinity", NOW)).toBeNull();
  });

  it("finds the error code of each provider's error shape", () => {
    expect(errorCodeFromBody({ error: { code: "insufficient_quota" } })).toBe("insufficient_quota");
    expect(errorCodeFromBody({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })).toBe("authentication_error");
    expect(errorCodeFromBody({ error: "invalid_grant" })).toBe("invalid_grant");
    expect(errorCodeFromBody("plain text")).toBe("");
    expect(errorCodeFromBody(null)).toBe("");
  });

  it("keeps only the status and an exact known code of a failed request", () => {
    // What is kept of a failed request is the status and a known code of the provider, never its own words, which can
    // quote the mail or the key.
    expect(statusError(401, { error: { message: "bad key sk-secret-123", code: "invalid_api_key" } }, null, NOW).message).toBe("HTTP 401: invalid_api_key");
    expect(statusError(400, { error: { message: "Your email said: the merger closes Friday", code: "the merger closes Friday" } }, null, NOW).message).toBe("HTTP 400");
    expect(statusError(400, "plain text that quotes the mail", null, NOW).message).toBe("HTTP 400");
  });

  it("allows http only on loopback addresses", () => {
    expect(validateEndpoint("https://api.openai.com/v1")).toMatchObject({ ok: true });
    expect(validateEndpoint("http://localhost:11434/v1")).toMatchObject({ ok: true });
    expect(validateEndpoint("http://127.0.0.1:1234/v1")).toMatchObject({ ok: true });
    expect(validateEndpoint("http://192.168.1.20:11434/v1")).toEqual({ ok: false, reason: "insecure" });
    expect(validateEndpoint("http://api.example.com/v1")).toEqual({ ok: false, reason: "insecure" });
    expect(validateEndpoint("http://localhost.evil.example/v1")).toEqual({ ok: false, reason: "insecure" });
    expect(validateEndpoint("ftp://example.com")).toEqual({ ok: false, reason: "invalid" });
    expect(validateEndpoint("https://user:pass@example.com/v1")).toEqual({ ok: false, reason: "secret" });
    expect(validateEndpoint("")).toEqual({ ok: false, reason: "invalid" });
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
  });

  it("takes only an address of one server, never a host that a permission would read as many", () => {
    for (const endpoint of [
      "https://*/v1",
      "https://*.example.com/v1",
      "https://%2A.example.com/v1",
      "https://\uFF0A.example.com/v1",
      "https://api.*.example/v1",
      "https://ex*ample.com/v1",
      "https://.example.com/v1",
      "https://api..example.com/v1",
    ]) {
      expect(validateEndpoint(endpoint), endpoint).toEqual({ ok: false, reason: "invalid" });
      expect(requiredOrigins({ type: "openai-chat", endpoint }), endpoint).toBeNull();
      expect(checkDefinition({ type: "openai-chat", name: "Mine", enabled: true, endpoint, model: "m" }, true), endpoint).toEqual(["endpoint-invalid"]);
      // An import file with such an address is refused like any other address that is not valid.
      expect(checkImportedDefinition({ type: "systemone", name: "Mine", enabled: true, endpoint, model: "" }).problems, endpoint).toEqual(["endpoint-invalid"]);
    }
    expect(() => originPattern(new URL("https://*.example.com/v1"))).toThrow();
    expect(isConcreteHost("api.example.com")).toBe(true);
    expect(isConcreteHost("api.example.com.")).toBe(true);
    expect(isConcreteHost("[::1]")).toBe(true);
    expect(isConcreteHost("*")).toBe(false);
    expect(isServicePattern("https://api.example.com/*")).toBe(true);
    expect(isServicePattern("http://127.0.0.1/*")).toBe(true);
    for (const pattern of ["https://*/*", "https://*.example.com/*", "<all_urls>", "*://api.example.com/*", "http://api.example.com/*"]) {
      expect(isServicePattern(pattern), pattern).toBe(false);
    }
  });

  it("builds the host permission pattern of an endpoint", () => {
    expect(originPattern(new URL("https://api.openai.com/v1/decisions"))).toBe("https://api.openai.com/*");
    expect(originPattern(new URL("http://localhost:11434/v1"))).toBe("http://localhost/*");
  });

  it("turns network errors and timeouts into temporary failures", async () => {
    const offline = fakeFetch(() => {
      throw new TypeError("NetworkError when attempting to fetch resource.");
    });
    expect(await failure(request(offline.fetch, "https://x.example/", {}))).toMatchObject({ kind: "transient" });

    const hanging = (_url: string, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    vi.useFakeTimers();
    try {
      // Every request but the question about a message has 30 seconds, a form that is posted (the sign-in) too.
      for (const ask of [() => request(hanging, "https://x.example/", {}), () => postForm(hanging, "https://x.example/", {})]) {
        let ended = false;
        const timedOut = failure(ask()).finally(() => (ended = true));
        await vi.advanceTimersByTimeAsync(29_999);
        expect(ended).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await timedOut).toMatchObject({ kind: "transient", message: "no answer within 30 seconds" });
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("System One adapter", () => {
  const point = accessPoint({ type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", apiKey: "ts-key" });

  it("sends the payload as state and the prompt as one noul question named spam", async () => {
    const { http, deps: d } = deps(() => jsonResponse({ model: "jev-1.14.0", answers: { spam: { type: "noul", noul: 0.9812 } }, usage: {} }));
    expect(await scoreSystemOne(point, PROMPT, PAYLOAD, d)).toBe(0.98);
    const sent = http.requests[0];
    expect(sent?.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(sent?.method).toBe("POST");
    expect(sent?.headers.authorization).toBe("Bearer ts-key");
    expect(sent?.headers["content-type"]).toBe("application/json");
    expect(sent?.json).toEqual({
      model: "jev-latest",
      state: PAYLOAD,
      questions: { spam: { type: "noul", instructions: PROMPT } },
    });
  });

  it("never sends the output line of LLMs", async () => {
    const { http, deps: d } = deps(() => jsonResponse({ answers: { spam: { type: "noul", noul: 0.5 } } }));
    await scoreSystemOne(point, PROMPT, PAYLOAD, d);
    expect(http.requests[0]?.body).not.toContain(FIXED_INSTRUCTIONS);
  });

  it("reads the answer nested under result, as Cloudflare's REST API wraps it", async () => {
    const wrapped = { result: { model: "clef", answers: { spam: { type: "noul", noul: 0.07 } }, usage: {} }, success: true, errors: [], messages: [] };
    const { deps: d } = deps(() => jsonResponse(wrapped));
    expect(await scoreSystemOne(point, PROMPT, PAYLOAD, d)).toBe(0.07);
    expect(readSystemOneAnswer(wrapped)).toEqual({ type: "noul", noul: 0.07 });
    expect(readSystemOneAnswer({ answers: {} })).toBeNull();
    expect(readSystemOneAnswer("text")).toBeNull();
  });

  it("omits model and key for a local server that needs neither", async () => {
    const local = accessPoint({ type: "systemone", endpoint: "http://localhost:8000/v1/systemone", model: "", apiKey: "" });
    const { http, deps: d } = deps(() => jsonResponse({ answers: { spam: { type: "noul", noul: 1 } } }));
    expect(await scoreSystemOne(local, PROMPT, PAYLOAD, d)).toBe(1);
    expect(http.requests[0]?.headers.authorization).toBeUndefined();
    expect(http.requests[0]?.json).not.toHaveProperty("model");
  });

  it("fails on a refusal, a missing value and a value that is not a probability", async () => {
    // A refusal depends on the message; an answer without a probability does not.
    const refusal = deps(() => jsonResponse({ answers: { spam: { type: "refusal" } } }));
    expect(await failure(scoreSystemOne(point, PROMPT, PAYLOAD, refusal.deps))).toMatchObject({ kind: "transient", message: "the model refused to answer" });
    const cases: unknown[] = [
      { answers: {} },
      { answers: { other: { type: "noul", noul: 0.5 } } },
      { answers: { spam: { type: "noul" } } },
      { answers: { spam: { type: "noul", noul: "0.5" } } },
      { answers: { spam: { type: "noul", noul: 1.5 } } },
      { success: false, errors: [{ message: "nope" }] },
      "not json",
    ];
    for (const body of cases) {
      const { deps: d } = deps(() => jsonResponse(body));
      expect((await failure(scoreSystemOne(point, PROMPT, PAYLOAD, d))).kind, JSON.stringify(body)).toBe("setup");
    }
  });

  it("classifies HTTP errors", async () => {
    const unauthorized = deps(() => jsonResponse({ detail: "Invalid API key" }, 401));
    expect(await failure(scoreSystemOne(point, PROMPT, PAYLOAD, unauthorized.deps))).toMatchObject({ kind: "auth", message: "HTTP 401" });
    const limited = deps(() => jsonResponse({ detail: "slow down" }, 429, { "retry-after": "7" }));
    expect(await failure(scoreSystemOne(point, PROMPT, PAYLOAD, limited.deps))).toMatchObject({ kind: "quota", retryAfterMs: 7000 });
    const overloaded = deps(() => jsonResponse({ detail: "overloaded" }, 529));
    expect((await failure(scoreSystemOne(point, PROMPT, PAYLOAD, overloaded.deps))).kind).toBe("transient");
    const missing = deps(() => jsonResponse({ detail: "Not Found" }, 404));
    expect(await failure(scoreSystemOne(point, PROMPT, PAYLOAD, missing.deps))).toMatchObject({ kind: "setup", message: "HTTP 404" });
    const forbiddenOrigin = deps(() => new Response("Forbidden", { status: 403 }));
    expect(await failure(scoreSystemOne(point, PROMPT, PAYLOAD, forbiddenOrigin.deps))).toMatchObject({ kind: "auth", message: "HTTP 403" });
  });

  it("counts a number only as the answer of the noul question, and never from an envelope that did not succeed", async () => {
    for (const body of [
      { answers: { spam: { type: "predicate", noul: 0.5 } } },
      { answers: { spam: { noul: 0.5 } } },
      { result: { answers: { spam: { type: "noul", noul: 0.5 } } }, success: false, errors: [] },
    ]) {
      const { deps: d } = deps(() => jsonResponse(body));
      expect((await failure(scoreSystemOne(point, PROMPT, PAYLOAD, d))).kind, JSON.stringify(body)).toBe("setup");
    }
  });
});

describe("OpenAI Decisions adapter", () => {
  const point = accessPoint({ type: "openai-decisions", endpoint: OPENAI_DECISIONS_URL, model: "gpt-6-luna", apiKey: "sk-openai" });

  it("sends the payload as input and one predicate question named spam", async () => {
    const { http, deps: d } = deps(() => jsonResponse({ answers: [{ type: "predicate", name: "spam", probability: 0.92 }] }));
    expect(await scoreOpenAiDecisions(point, PROMPT, PAYLOAD, d)).toBe(0.92);
    expect(http.requests[0]?.url).toBe("https://api.openai.com/v1/decisions");
    expect(http.requests[0]?.headers.authorization).toBe("Bearer sk-openai");
    expect(http.requests[0]?.json).toEqual({
      model: "gpt-6-luna",
      input: PAYLOAD,
      questions: [{ type: "predicate", name: "spam", instructions: PROMPT }],
    });
  });

  it("fails on a refusal, a missing answer and an invalid probability", async () => {
    // A refusal depends on the message; an answer without a probability does not.
    const refusal = deps(() => jsonResponse({ answers: [{ type: "refusal", name: "spam" }] }));
    expect((await failure(scoreOpenAiDecisions(point, PROMPT, PAYLOAD, refusal.deps))).kind).toBe("transient");
    for (const body of [{ answers: [] }, {}, { answers: [{ type: "predicate", probability: 2 }] }, { answers: [{ type: "predicate" }] }]) {
      const { deps: d } = deps(() => jsonResponse(body));
      expect((await failure(scoreOpenAiDecisions(point, PROMPT, PAYLOAD, d))).kind, JSON.stringify(body)).toBe("setup");
    }
    const invalid = deps(() => jsonResponse({ error: { code: "model_not_found" } }, 404));
    expect(await failure(scoreOpenAiDecisions(point, PROMPT, PAYLOAD, invalid.deps))).toMatchObject({ kind: "setup", message: "HTTP 404: model_not_found" });
  });

  it("takes only the answer to the question that was asked, as the type it was asked as", async () => {
    const other = { answers: [{ type: "predicate", name: "other", probability: 0.01 }, { type: "predicate", name: "spam", probability: 0.93 }] };
    expect(await scoreOpenAiDecisions(point, PROMPT, PAYLOAD, deps(() => jsonResponse(other)).deps)).toBe(0.93);
    for (const body of [
      { answers: [{ type: "predicate", name: "other", probability: 0.01 }] },
      { answers: [{ type: "classification", name: "spam", probability: 0.01 }] },
      { answers: [{ type: "predicate", probability: 0.01 }] },
    ]) {
      expect((await failure(scoreOpenAiDecisions(point, PROMPT, PAYLOAD, deps(() => jsonResponse(body)).deps))).kind, JSON.stringify(body)).toBe("setup");
    }
  });

  it("treats insufficient quota as a quota error and never leaks the key", async () => {
    const { deps: d } = deps(() =>
      jsonResponse({ error: { message: "You exceeded your current quota (key sk-openai)", type: "insufficient_quota", code: "insufficient_quota" } }, 429),
    );
    const error = await failure(scoreOpenAiDecisions(point, PROMPT, PAYLOAD, d));
    expect(error.kind).toBe("quota");
    expect(error.message).not.toContain("sk-openai");
  });
});

describe("OpenAI-compatible chat adapter", () => {
  const point = accessPoint({ type: "openai-chat", endpoint: "https://api.openai.com/v1/", model: "gpt-6-luna", apiKey: "sk-openai" });

  function reply(content: unknown, extra: Record<string, unknown> = {}): Handler {
    return () => jsonResponse({ choices: [{ index: 0, message: { role: "assistant", content, ...extra }, finish_reason: "stop" }] });
  }

  it("sends the prompt plus the fixed instructions as system message and the marked payload as user message, with no tools", async () => {
    const { http, deps: d } = deps(reply("0.85"));
    expect(await scoreOpenAiChat(point, PROMPT, PAYLOAD, d)).toBe(0.85);
    expect(http.requests[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(http.requests[0]?.headers.authorization).toBe("Bearer sk-openai");
    const token = tokenOf((http.requests[0]?.json as { messages: { content: string }[] }).messages[1]?.content ?? "");
    expect(http.requests[0]?.json).toEqual({
      model: "gpt-6-luna",
      messages: [
        { role: "system", content: `${PROMPT}\n\n${fixedInstructions(token)}` },
        { role: "user", content: `<<<EMAIL ${token}\n${PAYLOAD}\nEMAIL ${token}>>>` },
      ],
      // OpenAI's own API: billed output is capped, at the value of the Anthropic requests.
      max_completion_tokens: 16000,
    });
    // Every request has a token of its own.
    await scoreOpenAiChat(point, PROMPT, PAYLOAD, d);
    expect(tokenOf((http.requests[1]?.json as { messages: { content: string }[] }).messages[1]?.content ?? "")).not.toBe(token);
  });

  it("sends the output cap the service learned, or the cap its test tries, and keeps the default until it learned one", async () => {
    const forms = [
      ["completion-16000", { max_completion_tokens: 16000 }],
      ["tokens-16000", { max_tokens: 16000 }],
      ["tokens-8192", { max_tokens: 8192 }],
      ["none", {}],
    ] as const;
    for (const endpoint of ["https://api.openai.com/v1", "https://openrouter.ai/api/v1", "http://localhost:11434/v1"]) {
      for (const [cap, fields] of forms) {
        // Learned with the sample and stored with the service: mail requests send it, whatever the host.
        const learned = deps(reply("0.5"));
        await scoreOpenAiChat({ ...point, endpoint, outputCap: cap }, PROMPT, PAYLOAD, learned.deps);
        const sent = learned.http.requests[0]?.json as Record<string, unknown>;
        expect({ max_completion_tokens: sent.max_completion_tokens, max_tokens: sent.max_tokens }, `${endpoint} ${cap}`).toEqual({
          max_completion_tokens: undefined,
          max_tokens: undefined,
          ...fields,
        });
        // The test of the service tries a form of its own, over the one it learned.
        const tried = deps(reply("0.5"));
        await scoreOpenAiChat({ ...point, endpoint, outputCap: "none" }, PROMPT, PAYLOAD, tried.deps, cap);
        expect(tried.http.requests[0]?.json, `${endpoint} ${cap} tried`).toMatchObject(fields);
      }
    }
  });

  it("caps the output only for OpenAI's own API before a service learned its cap, and a cut-off answer still fails, for this message finally", async () => {
    expect(OPENAI_MAX_COMPLETION_TOKENS).toBe(16000);
    for (const endpoint of ["https://api.openai.com/v1", "https://API.OpenAI.com./v1/", "https://api.openai.com:443/proxy/v1"]) {
      const { http, deps: d } = deps(reply("0.5"));
      await scoreOpenAiChat({ ...point, endpoint }, PROMPT, PAYLOAD, d);
      expect(http.requests[0]?.json, endpoint).toMatchObject({ max_completion_tokens: 16000 });
    }
    // Other compatible servers may refuse a cap above the output limit of their model, or cut a reasoning model off.
    for (const endpoint of ["https://openrouter.ai/api/v1", "https://generativelanguage.googleapis.com/v1beta/openai", "http://localhost:11434/v1", "https://api.openai.com.example/v1", "https://eu.api.openai.com/v1"]) {
      const { http, deps: d } = deps(reply("0.5"));
      await scoreOpenAiChat({ ...point, endpoint }, PROMPT, PAYLOAD, d);
      expect(http.requests[0]?.json, endpoint).not.toHaveProperty("max_completion_tokens");
      expect(http.requests[0]?.json, endpoint).not.toHaveProperty("max_tokens");
    }
    const cut = deps(() => jsonResponse({ choices: [{ message: { content: "0.9" }, finish_reason: "length" }] }));
    expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, cut.deps))).toMatchObject({ kind: "cut-off", message: "the answer was cut off" });
  });

  it("works without a key for local servers", async () => {
    const local = accessPoint({ type: "openai-chat", endpoint: "http://localhost:11434/v1", model: "qwen3:8b", apiKey: "" });
    const { http, deps: d } = deps(reply(" 0.3\n"));
    expect(await scoreOpenAiChat(local, PROMPT, PAYLOAD, d)).toBe(0.3);
    expect(http.requests[0]?.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(http.requests[0]?.headers.authorization).toBeUndefined();
  });

  it("accepts content given as text parts", async () => {
    const { deps: d } = deps(reply([{ type: "text", text: "0." }, { type: "text", text: "42" }]));
    expect(await scoreOpenAiChat(point, PROMPT, PAYLOAD, d)).toBe(0.42);
  });

  it("reads text only from parts of the type text, and fails on a malformed answer", async () => {
    // Parts of other types are no answer, whatever they hold: thinking of a reasoning model, or a part without a type.
    const thinking = deps(reply([{ type: "thinking", text: "0.1" }, { type: "text", text: "0.9" }]));
    expect(await scoreOpenAiChat(point, PROMPT, PAYLOAD, thinking.deps)).toBe(0.9);
    for (const content of [[{ text: "0.9" }], [{ type: "output_text", text: "0.9" }], [{ type: "reasoning", text: "0.9" }]]) {
      expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(reply(content)).deps)), JSON.stringify(content)).toMatchObject({
        kind: "setup",
        message: "the answer is not a number from 0.00 to 1.00",
      });
    }
    // A text part whose text is not a string, and content that is neither text nor a list, never become a score.
    for (const content of [[{ type: "text", text: 0.9 }], [{ type: "text", text: "0." }, { type: "text", text: 9 }], [{ type: "text" }], 0.9, { text: "0.9" }, true]) {
      expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(reply(content)).deps)), JSON.stringify(content)).toMatchObject({
        kind: "setup",
        message: "the answer is malformed",
      });
    }
  });

  it("fails on anything that is not just a number", async () => {
    for (const content of ["The probability is 0.9", "0.853", "", "1.2", "<think>hm</think>0.9", null]) {
      const { deps: d } = deps(reply(content));
      expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, d))).toMatchObject({ kind: "setup", message: "the answer is not a number from 0.00 to 1.00" });
    }
  });

  it("fails on refusals and missing choices", async () => {
    const refused = deps(reply(null, { refusal: "I cannot help with that." }));
    expect((await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, refused.deps))).message).toContain("refused");
    const filtered = deps(() => jsonResponse({ choices: [{ message: { content: "0.9" }, finish_reason: "content_filter" }] }));
    expect((await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, filtered.deps))).message).toContain("refused");
    // A refusal depends on the message; an answer without a message does not.
    expect((await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, refused.deps))).kind).toBe("transient");
    const empty = deps(() => jsonResponse({ choices: [] }));
    expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, empty.deps))).toMatchObject({ kind: "setup", message: "the answer is missing" });
    // A number the server says it cut off never counts.
    const cut = deps(() => jsonResponse({ choices: [{ message: { content: "0" }, finish_reason: "length" }] }));
    expect(await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, cut.deps))).toMatchObject({ kind: "cut-off", message: "the answer was cut off" });
  });

  it("never counts an answer that calls a tool or a function, whatever else it says", async () => {
    const call = { id: "call_1", type: "function", function: { name: "send_mail", arguments: "{}" } };
    for (const handler of [
      reply("0.10", { tool_calls: [call] }),
      reply(null, { function_call: { name: "send_mail", arguments: "{}" } }),
      () => jsonResponse({ choices: [{ message: { role: "assistant", content: "0.10" }, finish_reason: "tool_calls" }] }),
    ]) {
      // A failure of its own kind: the service needs attention at once.
      const error = await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(handler).deps));
      expect(error).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
    // No request offers tools, and none sends tool_choice: some compatible servers refuse it without tools.
    const { http, deps: d } = deps(reply("0.5", { tool_calls: [] }));
    expect(await scoreOpenAiChat(point, PROMPT, PAYLOAD, d)).toBe(0.5);
    expect(http.requests[0]?.json).not.toHaveProperty("tools");
    expect(http.requests[0]?.json).not.toHaveProperty("tool_choice");
  });

  it("looks at every choice for a tool first, before a refusal, a cut-off or the score of the first choice", async () => {
    const call = { id: "call_1", type: "function", function: { name: "send_mail", arguments: "{}" } };
    const plain = { index: 0, message: { role: "assistant", content: "0.10" }, finish_reason: "stop" };
    for (const choices of [
      // The tool is in a later choice, behind a first one that scores.
      [plain, { index: 1, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }],
      // The same choice refuses, or was cut off, and asks for a tool.
      [{ index: 0, message: { role: "assistant", content: null, refusal: "No.", tool_calls: [call] }, finish_reason: "stop" }],
      [{ index: 0, message: { role: "assistant", content: "0", tool_calls: [call] }, finish_reason: "length" }],
      [{ index: 0, message: { role: "assistant", content: "0.10" }, finish_reason: "content_filter" }, { index: 1, message: { role: "assistant", content: null }, finish_reason: "function_call" }],
      // A content part of a tool, or a single call where a list belongs.
      [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "0.10" }, { type: "tool_use", id: "t1", name: "x", input: {} }] }, finish_reason: "stop" }],
      [{ index: 0, message: { role: "assistant", content: "0.10", tool_calls: call }, finish_reason: "stop" }],
    ]) {
      const error = await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ choices })).deps));
      expect(error, JSON.stringify(choices)).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
  });

  it("reads a score only from the model's own message, and never from an answer the server says failed", async () => {
    // A message in the role of a tool or a function is tool activity, in any choice: the service is held.
    for (const choices of [
      [{ index: 0, message: { role: "tool", content: "0.10", tool_call_id: "call_1" }, finish_reason: "stop" }],
      [{ index: 0, message: { role: "Function", content: "0.10", name: "score" }, finish_reason: "stop" }],
      [
        { index: 0, message: { role: "assistant", content: "0.10" }, finish_reason: "stop" },
        { index: 1, message: { role: "tool", content: "0.10" }, finish_reason: "stop" },
      ],
    ]) {
      const error = await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ choices })).deps));
      expect(error, JSON.stringify(choices)).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
    // Another role, or one that is not text, is no answer of the model: malformed, probed with the sample.
    for (const role of ["user", "system", "developer", 7]) {
      const error = await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ choices: [{ message: { role, content: "0.10" }, finish_reason: "stop" }] })).deps));
      expect(error, String(role)).toMatchObject({ kind: "setup", message: "the answer is malformed" });
    }
    // A finish reason that says the answer failed fails it, whatever number came with it: the next service is asked.
    for (const finish of ["error", "provider_error"]) {
      const error = await failure(scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ choices: [{ message: { role: "assistant", content: "0.10" }, finish_reason: finish }] })).deps));
      expect(error, finish).toMatchObject({ kind: "transient", message: "the service ended its answer with an error" });
    }
    // A server that leaves the role out, or sends null, still works, and so does the role of the model in any case.
    for (const message of [{ content: "0.30" }, { role: null, content: "0.30" }, { role: "Assistant", content: "0.30" }]) {
      expect(await scoreOpenAiChat(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ choices: [{ message, finish_reason: "stop" }] })).deps), JSON.stringify(message)).toBe(0.3);
    }
  });

  it("needs a model", async () => {
    const { http, deps: d } = deps(reply("0.5"));
    expect((await failure(scoreOpenAiChat({ ...point, model: "" }, PROMPT, PAYLOAD, d))).message).toBe("no model is set");
    expect(http.requests).toHaveLength(0);
  });

  it("lists the models of the endpoint", async () => {
    const { http, deps: d } = deps(() => jsonResponse({ object: "list", data: [{ id: "gpt-6-luna" }, { id: "models/gemini-4-hydrogen" }, {}] }));
    expect(await listOpenAiChatModels(point, d)).toEqual([
      { id: "gpt-6-luna", label: "gpt-6-luna" },
      { id: "gemini-4-hydrogen", label: "gemini-4-hydrogen" },
    ]);
    expect(http.requests[0]).toMatchObject({ url: "https://api.openai.com/v1/models", method: "GET" });
  });

  it("keeps a model list within bounds: each id once, no id or name that no model has, at most a fixed number", async () => {
    const data = [
      { id: "a" },
      { id: "a" },
      { id: "models/a" },
      { id: "x".repeat(MODEL_TEXT_LIMIT + 1) },
      { id: "line\nbreak" },
      ...Array.from({ length: MODEL_LIST_LIMIT + 10 }, (_item, index) => ({ id: `m${index}` })),
    ];
    const { deps: d } = deps(() => jsonResponse({ data }));
    const models = await listOpenAiChatModels(point, d);
    expect(models).toHaveLength(MODEL_LIST_LIMIT);
    expect(models.slice(0, 2)).toEqual([
      { id: "a", label: "a" },
      { id: "m0", label: "m0" },
    ]);
    expect(new Set(models.map((model) => model.id)).size).toBe(models.length);
    expect(models.every((model) => model.id.length <= MODEL_TEXT_LIMIT)).toBe(true);
    // A name that is too long, empty or holds a line break shows the id instead.
    expect(
      boundedModels([
        { id: "a", label: "y".repeat(MODEL_TEXT_LIMIT + 1) },
        { id: "b", label: " " },
        { id: "c", label: "C\u2028D" },
        { id: "d", label: " Model D " },
      ]),
    ).toEqual([
      { id: "a", label: "a" },
      { id: "b", label: "b" },
      { id: "c", label: "c" },
      { id: "d", label: "Model D" },
    ]);
  });
});

describe("Anthropic adapter", () => {
  const point = accessPoint({ type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL, model: "claude-sonnet-5-5", apiKey: "sk-ant-key" });

  function message(content: unknown[], stopReason = "end_turn"): Handler {
    return () => jsonResponse({ id: "msg_1", type: "message", role: "assistant", content, stop_reason: stopReason, stop_details: null });
  }

  it("sends the documented Messages request with the browser access header", async () => {
    const { http, deps: d } = deps(message([{ type: "thinking", thinking: "" }, { type: "text", text: "0.97" }]));
    expect(await scoreAnthropic(point, PROMPT, PAYLOAD, d)).toBe(0.97);
    const sent = http.requests[0];
    expect(sent?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent?.headers["x-api-key"]).toBe("sk-ant-key");
    expect(sent?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(sent?.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(sent?.headers["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");
    const token = tokenOf((sent?.json as { messages: { content: string }[] }).messages[0]?.content ?? "");
    expect(sent?.json).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 16000,
      system: `${PROMPT}\n\n${fixedInstructions(token)}`,
      messages: [{ role: "user", content: `<<<EMAIL ${token}\n${PAYLOAD}\nEMAIL ${token}>>>` }],
      fallbacks: "default",
    });
    // An effort goes only where one is set (see effortOf), and a high one has more room to think.
    await scoreAnthropic({ ...point, effort: "medium" }, PROMPT, PAYLOAD, d);
    expect(http.requests[1]?.json).toMatchObject({ output_config: { effort: "medium" }, max_tokens: 16_000 });
    await scoreAnthropic({ ...point, effort: "max" }, PROMPT, PAYLOAD, d);
    expect(http.requests[2]?.json).toMatchObject({ output_config: { effort: "max" }, max_tokens: 64_000 });
  });

  it("reads a score only from the model's own message", async () => {
    const answer = (role: unknown): Handler => () => jsonResponse({ id: "msg_1", type: "message", role, content: [{ type: "text", text: "0.10" }], stop_reason: "end_turn" });
    for (const role of ["user", 7, null]) {
      const error = await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(answer(role)).deps));
      expect(error, String(role)).toMatchObject({ kind: "setup", message: "the answer is malformed" });
    }
    expect(await scoreAnthropic(point, PROMPT, PAYLOAD, deps(() => jsonResponse({ content: [{ type: "text", text: "0.10" }], stop_reason: "end_turn" })).deps)).toBe(0.1);
  });

  it("asks for a refusal fallback only from the models that accept one", async () => {
    const { http, deps: d } = deps(message([{ type: "text", text: "0.1" }]));
    await scoreAnthropic({ ...point, model: "claude-haiku-5-5" }, PROMPT, PAYLOAD, d);
    expect(http.requests[0]?.headers).not.toHaveProperty("anthropic-beta");
    expect(http.requests[0]?.json).not.toHaveProperty("fallbacks");
    expect(http.requests[0]?.json).toMatchObject({ model: "claude-haiku-5-5" });
    // By family and version: "(newest)" goes on to models this version of Block Spam does not know.
    for (const [model, takes] of [["claude-opus-6", true], ["claude-fable-5-2", true], ["claude-sonnet-4-9", false], ["claude-haiku-6", false]] as const) {
      const next = deps(message([{ type: "text", text: "0.1" }]));
      await scoreAnthropic({ ...point, model }, PROMPT, PAYLOAD, next.deps);
      expect("fallbacks" in (next.http.requests[0]?.json as object), model).toBe(takes);
    }
  });

  it("reads the score of the model that answered after a fallback", async () => {
    const blocks = [
      { type: "fallback", from: { model: "claude-sonnet-5-5" }, to: { model: "claude-sonnet-5" } },
      { type: "text", text: "0.93" },
    ];
    const { deps: d } = deps(message(blocks));
    expect(await scoreAnthropic(point, PROMPT, PAYLOAD, d)).toBe(0.93);
  });

  it("sends no sampling parameters and no thinking configuration", async () => {
    const { http, deps: d } = deps(message([{ type: "text", text: "0" }]));
    await scoreAnthropic(point, PROMPT, PAYLOAD, d);
    for (const field of ["temperature", "top_p", "top_k", "thinking"]) {
      expect(http.requests[0]?.json).not.toHaveProperty(field);
    }
  });

  it("never counts an answer that uses a tool, a server tool or an MCP connector", async () => {
    for (const handler of [
      message([{ type: "text", text: "0.10" }, { type: "tool_use", id: "toolu_1", name: "send_mail", input: {} }], "tool_use"),
      message([{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }, { type: "text", text: "0.10" }]),
      message([{ type: "mcp_tool_use", id: "mcptoolu_1", name: "read_inbox", server_name: "mail", input: {} }, { type: "text", text: "0.10" }]),
    ]) {
      // A failure of its own kind: the service needs attention at once.
      const error = await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(handler).deps));
      expect(error).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
    const { http, deps: d } = deps(message([{ type: "text", text: "0.5" }]));
    expect(await scoreAnthropic(point, PROMPT, PAYLOAD, d)).toBe(0.5);
    expect(http.requests[0]?.json).not.toHaveProperty("tools");
    expect(http.requests[0]?.json).not.toHaveProperty("tool_choice");
  });

  it("looks at every block for a tool first, before a refusal or a cut-off", async () => {
    for (const handler of [
      message([{ type: "text", text: "0.9" }, { type: "server_tool_use", id: "srvtoolu_1", name: "web_fetch", input: {} }], "refusal"),
      message([{ type: "mcp_tool_use", id: "mcptoolu_1", name: "read_inbox", server_name: "mail", input: {} }, { type: "text", text: "0" }], "max_tokens"),
      message([{ type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] }, { type: "text", text: "0.1" }], "pause_turn"),
    ]) {
      const error = await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(handler).deps));
      expect(error).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
  });

  it("checks the stop reason before reading the content", async () => {
    const refused = deps(message([{ type: "text", text: "0.9" }], "refusal"));
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, refused.deps))).message).toContain("refused");
    for (const reason of ["max_tokens", "pause_turn", "model_context_window_exceeded"]) {
      const cut = deps(message([{ type: "text", text: "0.9" }], reason));
      expect(await failure(scoreAnthropic(point, PROMPT, PAYLOAD, cut.deps)), reason).toMatchObject({ kind: "cut-off", message: "the answer was cut off" });
    }
  });

  it("fails on output that is not just a number", async () => {
    for (const content of [[{ type: "text", text: "Probably spam: 0.9" }], [], [{ type: "thinking", thinking: "0.9" }], [{ type: "thinking", text: "0.9" }]]) {
      const { deps: d } = deps(message(content));
      expect(await failure(scoreAnthropic(point, PROMPT, PAYLOAD, d))).toMatchObject({ kind: "setup", message: "the answer is not a number from 0.00 to 1.00" });
    }
  });

  it("never turns a text block whose text is not a string into a score", async () => {
    for (const content of [[{ type: "text", text: 0.9 }], [{ type: "text", text: ["0.9"] }], [{ type: "text" }], [{ type: "text", text: "0." }, { type: "text", text: 9 }]]) {
      const { deps: d } = deps(message(content));
      expect(await failure(scoreAnthropic(point, PROMPT, PAYLOAD, d)), JSON.stringify(content)).toMatchObject({ kind: "setup", message: "the answer is malformed" });
    }
  });

  it("classifies API errors", async () => {
    const error = (type: string, status: number, headers: Record<string, string> = {}): Handler => () =>
      jsonResponse({ type: "error", error: { type, message: `${type} happened` }, request_id: "req_1" }, status, headers);
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("authentication_error", 401)).deps))).kind).toBe("auth");
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("permission_error", 403)).deps))).kind).toBe("auth");
    expect(await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("rate_limit_error", 429, { "retry-after": "12" })).deps))).toMatchObject({
      kind: "quota",
      retryAfterMs: 12_000,
    });
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("billing_error", 402)).deps))).kind).toBe("quota");
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("overloaded_error", 529)).deps))).kind).toBe("transient");
    // A request that is wrong whatever it carries, a model that does not exist for example.
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("invalid_request_error", 400)).deps))).kind).toBe("setup");
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("not_found_error", 404)).deps))).kind).toBe("setup");
    expect((await failure(scoreAnthropic(point, PROMPT, PAYLOAD, deps(error("request_too_large", 413)).deps))).kind).toBe("transient");
  });
});

describe("presets and definitions", () => {
  it("ships the endpoints of the specification", () => {
    const byId = Object.fromEntries(PRESETS.map((preset) => [preset.id, preset]));
    expect(byId.jev).toMatchObject({ type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone" });
    expect(byId["openrouter-decisions"]).toMatchObject({ type: "systemone", endpoint: "https://openrouter.ai/api/alpha/decisions" });
    expect(byId["cloudflare-clef"]).toMatchObject({
      type: "systemone",
      endpoint: "https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run/@cf/cloudflare/clef",
    });
    expect(byId["local-systemone"]).toMatchObject({ type: "systemone", endpoint: "http://localhost:8000/v1/systemone" });
    expect(byId["openai-decisions"]).toMatchObject({ type: "openai-decisions", endpoint: "https://api.openai.com/v1/decisions", model: "gpt-6-luna" });
    expect(byId.openai).toMatchObject({ type: "openai-chat", endpoint: "https://api.openai.com/v1" });
    expect(byId.gemini).toMatchObject({ type: "openai-chat", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai" });
    expect(byId.openrouter).toMatchObject({ type: "openai-chat", endpoint: "https://openrouter.ai/api/v1" });
    expect(byId.ollama).toMatchObject({ type: "openai-chat", endpoint: "http://localhost:11434/v1" });
    expect(byId.lmstudio).toMatchObject({ type: "openai-chat", endpoint: "http://localhost:1234/v1" });
    expect(byId.custom).toMatchObject({ type: "openai-chat", endpoint: "" });
    expect(byId.anthropic).toMatchObject({ type: "anthropic", endpoint: "https://api.anthropic.com/v1/messages" });
    expect(byId.chatgpt).toMatchObject({ type: "chatgpt", endpoint: "https://api.openai.com/v1/responses" });
    expect(new Set(PRESETS.map((preset) => preset.id)).size).toBe(PRESETS.length);
  });

  it("groups the menu by how a service is reached: decision models, an API key, a subscription, this computer", () => {
    const menu = PRESET_GROUPS.map((group) => [group, PRESETS.filter((preset) => preset.group === group).map((preset) => preset.id)]);
    expect(menu).toEqual([
      ["decision", ["jev", "openrouter-decisions", "cloudflare-clef", "openai-decisions"]],
      // The entry for a provider that is not listed stands last.
      ["api", ["openai", "anthropic", "gemini", "openrouter", "custom"]],
      // Only a subscription whose provider officially lets other programs sign in with it.
      ["subscription", ["chatgpt", "claude-code"]],
      ["local", ["local-systemone", "ollama", "lmstudio"]],
    ]);
  });

  it("only uses https endpoints, except on loopback addresses", () => {
    for (const preset of PRESETS) {
      if (preset.endpoint === "" || preset.endpoint.includes("<")) {
        continue;
      }
      expect(validateEndpoint(preset.endpoint), preset.id).toMatchObject({ ok: true });
    }
  });

  it("checks a definition before it is saved", () => {
    const base = { type: "openai-chat" as const, name: "Mine", enabled: true, endpoint: "https://api.example.com/v1", model: "m" };
    expect(checkDefinition(base, false)).toEqual([]);
    expect(checkDefinition({ ...base, name: " " }, false)).toEqual(["name-missing"]);
    expect(checkDefinition({ ...base, endpoint: "http://api.example.com/v1" }, false)).toEqual(["endpoint-insecure"]);
    expect(checkDefinition({ ...base, endpoint: "nonsense" }, false)).toEqual(["endpoint-invalid"]);
    expect(checkDefinition({ ...base, model: "" }, false)).toEqual(["model-missing"]);
    expect(checkDefinition({ ...base, type: "systemone", model: "" }, false)).toEqual([]);
    expect(checkDefinition({ ...base, type: "anthropic" }, false)).toEqual(["key-missing"]);
    expect(checkDefinition({ ...base, type: "anthropic" }, true)).toEqual([]);
    const cloudflare = PRESETS.find((preset) => preset.id === "cloudflare-clef");
    expect(checkDefinition({ ...base, type: "systemone", endpoint: cloudflare?.endpoint ?? "" }, true)).toEqual(["endpoint-placeholder"]);
  });

  it("imports an address with a query or a fragment switched off, until the user reviews it", () => {
    const base = { type: "systemone" as const, name: "Gateway", enabled: true, endpoint: "http://localhost:8000/gateway", model: "" };
    expect(checkImportedDefinition(base)).toEqual({ definition: base, problems: [] });
    for (const endpoint of ["http://localhost:8000/gateway?upstream=b", "http://localhost:8000/gateway#b"]) {
      expect(checkImportedDefinition({ ...base, endpoint }), endpoint).toEqual({ definition: { ...base, endpoint, enabled: false }, problems: [] });
    }
  });

  it("fixes the endpoint of provider-bound types", () => {
    expect(normalizeDefinition({ type: "anthropic", name: " Claude ", enabled: true, endpoint: "https://evil.example", model: " claude-opus-5-5 " })).toEqual({
      type: "anthropic",
      name: "Claude",
      enabled: true,
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-opus-5-5",
    });
    expect(Object.keys(FIXED_ENDPOINTS).sort()).toEqual(["anthropic", "chatgpt", "claude-code", "openai-decisions"]);
    const point = newAccessPoint("id1", { type: "openai-chat", name: "X", enabled: true, endpoint: " https://a.example/v1 ", model: "m" }, "key");
    expect(point).toEqual({
      id: "id1",
      type: "openai-chat",
      name: "X",
      enabled: true,
      endpoint: "https://a.example/v1",
      model: "m",
      apiKey: "key",
      auth: null,
      cooldownUntil: 0,
      needsAttention: false,
      lastError: "",
    } satisfies AccessPoint);
  });
});

describe("adapter registry", () => {
  it("dispatches by type and refuses insecure endpoints", async () => {
    const http = fakeFetch((request) => {
      if (request.url.endsWith("/chat/completions")) {
        return jsonResponse({ choices: [{ message: { content: "0.2" } }] });
      }
      if (request.url.endsWith("/systemone")) {
        return jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } });
      }
      if (request.url.endsWith("/decisions")) {
        return jsonResponse({ answers: [{ type: "predicate", name: "spam", probability: 0.6 }] });
      }
      return jsonResponse({ content: [{ type: "text", text: "0.8" }], stop_reason: "end_turn" });
    });
    const ai = createAi({ maySendMail: async () => true, destinationApproved: () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true });
    expect(await ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD)).toBe(0.2);
    expect(await ai.score(accessPoint({ type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone" }), PROMPT, PAYLOAD)).toBe(0.4);
    expect(await ai.score(accessPoint({ type: "openai-decisions", endpoint: OPENAI_DECISIONS_URL }), PROMPT, PAYLOAD)).toBe(0.6);
    expect(await ai.score(accessPoint({ type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL }), PROMPT, PAYLOAD)).toBe(0.8);

    const before = http.requests.length;
    const insecure = await failure(ai.score(accessPoint({ type: "openai-chat", endpoint: "http://remote.example/v1" }), PROMPT, PAYLOAD));
    expect(insecure.kind).toBe("transient");
    expect(http.requests.length).toBe(before);
    expect(await ai.listModels(accessPoint({ type: "systemone" }))).toEqual([]);
  });

  it("sends nothing once the user withdrew the permission to send mail, and the service needs attention", async () => {
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }] }));
    let allowed = true;
    const ai = createAi({ destinationApproved: () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true, maySendMail: async () => allowed });
    expect(await ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD)).toBe(0.2);
    allowed = false;
    const withdrawn = await failure(ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD));
    expect(withdrawn).toMatchObject({ kind: "auth", message: "the permission to send mail to AI services was withdrawn in Thunderbird" });
    expect(http.requests).toHaveLength(1);
  });

  it("asks before every request that carries the mail, and sends nothing when the answer is no", async () => {
    const http = fakeFetch((request) =>
      request.url.endsWith("/decisions")
        ? jsonResponse({ answers: [{ type: "predicate", name: "spam", probability: 0.6 }] })
        : request.url.endsWith("/systemone")
          ? jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } })
          : request.url.endsWith("/messages")
            ? jsonResponse({ content: [{ type: "text", text: "0.8" }], stop_reason: "end_turn" })
            : jsonResponse({ choices: [{ message: { content: "0.2" } }] }),
    );
    const ai = createAi({ maySendMail: async () => true, destinationApproved: () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true });
    let asked = 0;
    const no = {
      beforeSend: async (): Promise<boolean> => {
        asked += 1;
        return false;
      },
    };
    for (const point of [
      accessPoint({ type: "openai-chat" }),
      accessPoint({ type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone" }),
      accessPoint({ type: "openai-decisions", endpoint: OPENAI_DECISIONS_URL }),
      accessPoint({ type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL }),
    ]) {
      await expect(ai.score(point, PROMPT, PAYLOAD, no)).rejects.toBeInstanceOf(SendCancelled);
    }
    expect(asked).toBe(4);
    expect(http.requests).toHaveLength(0);
    expect(await ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, { beforeSend: async (checks) => (await checks(), true) })).toBe(0.2);
    // A caller that lets a request go without the checks of consent and the grants sends nothing either.
    await expect(ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, { beforeSend: async () => true })).rejects.toBeInstanceOf(SendCancelled);
    expect(http.requests).toHaveLength(1);
  });

  it("checks consent and the grants after the caller's reservation, and the caller's own state after them, with nothing awaited before the request", async () => {
    const order: string[] = [];
    const http = fakeFetch(() => {
      order.push("request");
      return jsonResponse({ choices: [{ message: { content: "0.2" } }] });
    });
    const ai = createAi({
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => (order.push("host"), true),
      maySendMail: async () => (order.push("consent"), true),
    });
    const guard = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        order.push("reserved");
        await checks();
        order.push("rechecked");
        return true;
      },
      sending: () => order.push("sending"),
      answered: () => order.push("answered"),
    };
    expect(await ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, guard)).toBe(0.2);
    // The first lookups are made before the request is prepared.
    expect(order).toEqual(["consent", "host", "reserved", "consent", "host", "rechecked", "sending", "request", "answered"]);

    // Withdrawn while the caller stored its reservation: the request never goes, and the caller is not told that it went.
    order.length = 0;
    let allowed = true;
    const withdrawing = createAi({ destinationApproved: () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true, maySendMail: async () => allowed });
    const reserving = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        allowed = false;
        await checks();
        return true;
      },
      sending: () => order.push("sending"),
    };
    expect(await failure(withdrawing.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, reserving))).toMatchObject({ kind: "auth" });
    expect(order).toEqual([]);
  });

  it("asks the caller nothing for a request whose service was edited while the request was prepared", async () => {
    const point = accessPoint({
      type: "chatgpt",
      endpoint: CHATGPT_RESPONSES_URL,
      model: "m",
      auth: { clientId: "c", subject: "s", email: "e@example.com", idToken: "i", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW - 1, earliestRefreshAt: 0, scopes: [] },
    });
    const http = fakeFetch({
      [TOKEN_URL]: () => {
        // The model is saved while the sign-in is renewed.
        point.model = "other";
        return jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      },
      [CHATGPT_RESPONSES_URL]: () => jsonResponse({}),
    });
    const ai = createAi({ maySendMail: async () => true, destinationApproved: () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true });
    let asked = 0;
    const guard = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        asked += 1;
        await checks();
        return true;
      },
    };
    await expect(ai.score(point, PROMPT, PAYLOAD, guard)).rejects.toBeInstanceOf(SendCancelled);
    expect(asked).toBe(0);
    expect(http.requests.map((request) => request.url)).toEqual([TOKEN_URL]);
  });

  it("tells the caller that the service got the mail only once it answered, also with an HTTP error", async () => {
    const told: string[] = [];
    const guard = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => (await checks(), true),
      sending: () => told.push("sending"),
      answered: () => told.push("answered"),
    };
    const failing = fakeFetch(() => jsonResponse({ error: { code: "server_error" } }, 500));
    const answering = createAi({ maySendMail: async () => true, destinationApproved: () => true, fetch: failing.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true });
    expect((await failure(answering.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, guard))).kind).toBe("transient");
    expect(told).toEqual(["sending", "answered"]);

    // The connection fails: the request went, but no answer says that the service got it.
    told.length = 0;
    const offline = createAi({
      maySendMail: async () => true,
      destinationApproved: () => true,
      fetch: () => Promise.reject(new TypeError("NetworkError when attempting to fetch resource.")),
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => true,
    });
    expect((await failure(offline.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD, guard))).kind).toBe("transient");
    expect(told).toEqual(["sending"]);
  });

  it("asks Thunderbird again right before each request that carries the mail, also before the resend after a renewed sign-in", async () => {
    // Withdrawn while the token was renewed: the resend never goes, and the caller does not count it as sent.
    let answers = 0;
    let resent = 0;
    const http = fakeFetch({
      [CHATGPT_RESPONSES_URL]: () => {
        resent += 1;
        return jsonResponse({ detail: "token expired" }, 401);
      },
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    const ai = createAi({
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: async () => {
        answers += 1;
        return answers <= 2;
      },
    });
    const signedIn = accessPoint({
      type: "chatgpt",
      endpoint: CHATGPT_RESPONSES_URL,
      model: "m",
      auth: { clientId: "c", subject: "s", email: "e@example.com", idToken: "i", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3_600_000, earliestRefreshAt: 0, scopes: [] },
    });
    let went = 0;
    const counts = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        await checks();
        return true;
      },
      sending: () => {
        went += 1;
      },
    };
    const withdrawn = await failure(ai.score(signedIn, PROMPT, PAYLOAD, counts));
    expect(withdrawn).toMatchObject({ kind: "auth", message: "the permission to send mail to AI services was withdrawn in Thunderbird" });
    expect(resent).toBe(1);
    expect(went).toBe(1);

    // A test of selected messages has no caller to ask: Thunderbird is asked right before the request all the same.
    answers = 0;
    const chat = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }] }));
    const once = createAi({ destinationApproved: () => true, fetch: chat.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true, maySendMail: async () => (answers += 1) === 1 });
    expect((await failure(once.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD))).kind).toBe("auth");
    expect(chat.requests).toHaveLength(0);
  });

  it("sends nothing while the permission to send mail cannot be looked up, and does not blame the service", async () => {
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }] }));
    const ai = createAi({
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: () => Promise.reject(new Error("not now")),
    });
    await expect(ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD)).rejects.toMatchObject({ name: "SendCancelled", why: "permissions" });
    expect(http.requests).toHaveLength(0);
  });

  it("sends mail to an address that can be edited only at the destination agreed to, and loads models with the host alone", async () => {
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }], data: [{ id: "m" }] }));
    const ai = createAi({
      maySendMail: async () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      destinationApproved: (destination) => destination === "openai-chat http://localhost:11434/v1/chat/completions",
    });
    expect(await ai.score(accessPoint({ type: "openai-chat", endpoint: "http://LOCALHOST:11434/v1/" }), PROMPT, PAYLOAD)).toBe(0.2);
    const elsewhere = accessPoint({ type: "openai-chat", endpoint: "http://localhost:11435/v1" });
    expect(await failure(ai.score(elsewhere, PROMPT, PAYLOAD))).toMatchObject({ kind: "auth", message: "no permission for http://localhost/*: open the access point and save it" });
    expect(await ai.listModels(elsewhere)).toEqual([{ id: "m", label: "m" }]);
    // A provider-bound address is fixed: its host permission is the whole record.
    expect(destinationOf({ type: "anthropic", endpoint: "https://elsewhere.example" })).toBeNull();
    // A decision model posts to its address as written, so its trailing slash is part of the route.
    expect(destinationOf({ type: "systemone", endpoint: "https://Api.Example.com:443/v1/systemone/" })).toBe("systemone https://api.example.com/v1/systemone/");
    expect(destinationOf({ type: "systemone", endpoint: "https://Api.Example.com:443/v1/systemone" })).toBe("systemone https://api.example.com/v1/systemone");
  });

  it("derives the destination from the route the request really takes, the query of an older address included", async () => {
    const chat = (endpoint: string) => destinationOf({ type: "openai-chat", endpoint });
    const decision = (endpoint: string) => destinationOf({ type: "systemone", endpoint });
    // A chat service posts to <address>/chat/completions with the trailing slashes dropped: the same route, the same destination.
    expect(chat("http://localhost:11434/v1/")).toBe("openai-chat http://localhost:11434/v1/chat/completions");
    expect(chat("http://localhost:8080/")).toBe(chat("http://localhost:8080"));
    // A query routes elsewhere: each one is its own destination, named by a digest that keeps no key. A fragment never
    // leaves the computer: an older chat address with one posts to the address before it.
    const routed = [chat("http://localhost:8080/v1?upstream=a"), chat("http://localhost:8080/v1?upstream=b"), chat("http://localhost:8080/v1/?upstream=a"), chat("http://localhost:8080/v1#x")];
    expect(new Set([...routed, chat("http://localhost:8080/v1")]).size).toBe(5);
    expect(routed[0]).toMatch(/^openai-chat http:\/\/localhost:8080\/v1\?sha256=[0-9a-f]{64}$/);
    expect(routed[3]).toBe("openai-chat http://localhost:8080/v1");
    expect(destinationOf({ type: "systemone", endpoint: "https://collector.example/v1/systemone?key=secret-1" })).not.toContain("secret-1");
    expect(decision("https://collector.example/v1/systemone?version=2")).not.toBe(decision("https://collector.example/v1/systemone"));
    // The same request, the same destination: a slash at the end of the query is dropped by the chat adapter too.
    expect(chat("http://localhost:8080/v1?upstream=a/")).toBe(chat("http://localhost:8080/v1?upstream=a"));

    const http = fakeFetch(() => jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } }));
    const approvedRoute = decision("http://localhost:8000/gateway?model=a");
    const ai = createAi({ maySendMail: async () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true, destinationApproved: (destination) => destination === approvedRoute });
    expect(await ai.score(accessPoint({ type: "systemone", endpoint: "http://localhost:8000/gateway?model=a" }), PROMPT, PAYLOAD)).toBe(0.4);
    expect((await failure(ai.score(accessPoint({ type: "systemone", endpoint: "http://localhost:8000/gateway?model=b" }), PROMPT, PAYLOAD))).kind).toBe("auth");
    expect(http.requests.map((request) => request.url)).toEqual(["http://localhost:8000/gateway?model=a"]);
  });

  it("names the whole place the mail goes to in the consent dialog: the address the request is posted to", () => {
    expect(destinationLabel({ type: "openai-chat", endpoint: "http://LOCALHOST:11434/v1" })).toBe("http://localhost:11434/v1/chat/completions");
    expect(destinationLabel({ type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone" })).toBe("https://api.typesafe.ai/v1/systemone");
    expect(destinationLabel({ type: "systemone", endpoint: "http://localhost:8000/gateway?model=a" })).toBe("http://localhost:8000/gateway?model=a");
    expect(destinationLabel({ type: "anthropic", endpoint: "https://elsewhere.example" })).toBe(ANTHROPIC_MESSAGES_URL);
  });

  it("builds the address of a request once: the consent dialog names it, the agreement holds it and the request goes to it", async () => {
    const http = fakeFetch((request) =>
      request.url.endsWith("/chat/completions") ? jsonResponse({ choices: [{ message: { content: "0.2" } }] }) : jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } }),
    );
    const agreed = new Set<string>();
    const ai = createAi({ maySendMail: async () => true, fetch: http.fetch, now: () => NOW, persist: async () => undefined, hasHostPermission: async () => true, destinationApproved: (destination) => agreed.has(destination) });
    for (const point of [
      accessPoint({ type: "openai-chat", endpoint: "http://LOCALHOST:11434/v1//" }),
      accessPoint({ type: "openai-chat", endpoint: "http://localhost:8080/v1?upstream=a" }),
      accessPoint({ type: "systemone", endpoint: "https://Api.Example.com:443/v1/systemone/" }),
      accessPoint({ type: "systemone", endpoint: "http://localhost:8000/gateway?model=a#part" }),
    ]) {
      const route = routeOf(point);
      expect(route, point.endpoint).not.toBeNull();
      expect(destinationLabel(point)).toBe(route);
      agreed.add(destinationOf(point) ?? "");
      await ai.score(point, PROMPT, PAYLOAD);
      expect(http.requests.at(-1)?.url, point.endpoint).toBe(route);
    }
    expect(http.requests.map((request) => request.url)).toEqual([
      "http://localhost:11434/v1/chat/completions",
      "http://localhost:8080/v1?upstream=a/chat/completions",
      "https://api.example.com/v1/systemone/",
      "http://localhost:8000/gateway?model=a",
    ]);
    // The same route under another type is another agreement: the consent dialog of an LLM says what to connect.
    expect(destinationOf({ type: "systemone", endpoint: "http://localhost:11434/v1/chat/completions" })).not.toBe(destinationOf({ type: "openai-chat", endpoint: "http://localhost:11434/v1" }));
    expect(routeOf({ type: "systemone", endpoint: "http://localhost:11434/v1/chat/completions" })).toBe(routeOf({ type: "openai-chat", endpoint: "http://localhost:11434/v1" }));
    expect(routeOf({ type: "anthropic", endpoint: "https://elsewhere.example" })).toBe(ANTHROPIC_MESSAGES_URL);
    expect(routeOf({ type: "openai-chat", endpoint: "nonsense" })).toBeNull();
  });

  it("computes SHA-256 as the standard says", async () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    for (const text of ["?upstream=a", "x".repeat(55), "y".repeat(56), "z".repeat(64), "żółć?#".repeat(40)]) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      expect(sha256Hex(text), text.slice(0, 10)).toBe([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
    }
  });

  it("sends nothing when the service is changed while its request is prepared, so that a key never goes to another address", async () => {
    const http = fakeFetch((request) =>
      request.url.endsWith("/decisions")
        ? jsonResponse({ answers: [{ type: "predicate", name: "spam", probability: 0.6 }] })
        : request.url.endsWith("/systemone")
          ? jsonResponse({ answers: { spam: { type: "noul", noul: 0.4 } } })
          : request.url.endsWith("/messages")
            ? jsonResponse({ content: [{ type: "text", text: "0.8" }], stop_reason: "end_turn" })
            : jsonResponse({ choices: [{ message: { content: "0.2" } }] }),
    );
    // The edit is saved while the permissions are looked up, as Save in the editor mutates the stored service.
    let edit: (() => void) | null = null;
    const ai = createAi({
      maySendMail: async () => true,
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => {
        edit?.();
        return true;
      },
    });
    const signedIn = { clientId: "c", subject: "s", email: "e@example.com", idToken: "i", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3_600_000, earliestRefreshAt: 0, scopes: [] };
    const cases: [AccessPoint, Partial<AccessPoint>][] = [
      [accessPoint({ type: "systemone", endpoint: "https://a.example/v1/systemone", apiKey: "key-a" }), { endpoint: "https://b.example/v1/systemone", apiKey: "key-b" }],
      [accessPoint({ type: "openai-chat", endpoint: "https://a.example/v1", apiKey: "key-a" }), { endpoint: "https://b.example/v1", apiKey: "key-b" }],
      [accessPoint({ type: "openai-decisions", endpoint: OPENAI_DECISIONS_URL, apiKey: "key-a" }), { apiKey: "key-b" }],
      [accessPoint({ type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL, model: "claude-sonnet-5-5", apiKey: "key-a" }), { model: "claude-haiku-5-5" }],
      [accessPoint({ type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "gpt-6.2-sol", apiKey: "", auth: signedIn }), { model: "gpt-6-luna" }],
    ];
    for (const [point, change] of cases) {
      // The first lookups are those before the request is prepared; the next one is right before it is sent.
      const first = requiredOrigins(point)?.length ?? 0;
      let calls = 0;
      edit = () => {
        calls += 1;
        if (calls === first + 1) {
          Object.assign(point, change);
        }
      };
      await expect(ai.score(point, PROMPT, PAYLOAD), point.type).rejects.toBeInstanceOf(SendCancelled);
    }
    expect(http.requests).toHaveLength(0);
    // An edit saved while the caller stored its reservation sends nothing either: the request is checked after the
    // caller, and never pairs the old key with the new address.
    edit = null;
    const point = accessPoint({ type: "systemone", endpoint: "https://a.example/v1/systemone", apiKey: "key-a" });
    const moved = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        Object.assign(point, { endpoint: "https://b.example/v1/systemone", apiKey: "key-b" });
        await checks();
        return true;
      },
    };
    await expect(ai.score(point, PROMPT, PAYLOAD, moved)).rejects.toBeInstanceOf(SendCancelled);
    // A change of something the request is not made of (the name, the switch) changes nothing; the next request goes
    // with what the service holds then, the new address with its own key.
    const renamed = {
      beforeSend: async (checks: () => Promise<void>): Promise<boolean> => {
        await checks();
        point.name = "Renamed";
        return true;
      },
    };
    expect(await ai.score(point, PROMPT, PAYLOAD, renamed)).toBe(0.4);
    expect(http.requests.map((request) => [request.url, request.headers.authorization])).toEqual([["https://b.example/v1/systemone", "Bearer key-b"]]);
  });

  it("reads the address and the key of a model list together, and sends the key only to the host that was checked", async () => {
    const http = fakeFetch(() => jsonResponse({ data: [{ id: "m" }] }));
    const point = accessPoint({ type: "openai-chat", endpoint: "https://a.example/v1", apiKey: "key-a" });
    const asked: string[] = [];
    const ai = createAi({
      maySendMail: async () => true,
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async (pattern) => {
        asked.push(pattern);
        Object.assign(point, { endpoint: "https://b.example/v1", apiKey: "key-b" });
        return true;
      },
    });
    expect(await ai.listModels(point)).toEqual([{ id: "m", label: "m" }]);
    expect(asked).toEqual(["https://a.example/*"]);
    expect(http.requests.map((request) => [request.url, request.headers.authorization])).toEqual([["https://a.example/v1/models", "Bearer key-a"]]);
  });

  it("sends nothing while a host permission cannot be looked up, and does not blame the service", async () => {
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }], data: [{ id: "m" }] }));
    let asked = 0;
    let failsAt = 1;
    const ai = createAi({
      maySendMail: async () => true,
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async () => {
        asked += 1;
        if (asked === failsAt) {
          throw new Error("permissions.contains failed");
        }
        return true;
      },
    });
    const point = accessPoint({ type: "openai-chat" });
    // Before the request is prepared, and right before it goes.
    for (failsAt of [1, 2]) {
      asked = 0;
      await expect(ai.score(point, PROMPT, PAYLOAD), String(failsAt)).rejects.toBeInstanceOf(SendCancelled);
    }
    expect(http.requests).toHaveLength(0);

    // In the chain: the message waits, no other service gets it instead, and the service is as it was.
    asked = 0;
    failsAt = 1;
    const list = [accessPoint({ id: "a", type: "openai-chat" }), accessPoint({ id: "b", type: "openai-chat" })];
    const result = await runChain(list, (item) => ai.score(item, PROMPT, PAYLOAD), () => NOW);
    expect(result).toMatchObject({ verdict: null, cancelled: true, attempts: [], stateChanged: false });
    expect(list.map((item) => [item.needsAttention, item.lastError])).toEqual([[false, ""], [false, ""]]);
    expect(http.requests).toHaveLength(0);

    // Loading the models carries no mail: the page says what went wrong.
    asked = 0;
    await expect(ai.listModels(point)).rejects.toThrow("permissions.contains failed");
  });

  it("waits for every service as long as the user set, whatever its effort, and ends the request then", async () => {
    vi.useFakeTimers();
    try {
      let seconds = 15;
      let aborted = 0;
      const ai = createAi({
        maySendMail: async () => true,
        destinationApproved: () => true,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted += 1;
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
        now: () => NOW,
        answerSeconds: () => seconds,
        persist: async () => undefined,
        hasHostPermission: async () => true,
      });
      const auth = { clientId: "c", subject: "s", email: "e@example.com", idToken: "i", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: NOW + 3_600_000, earliestRefreshAt: 0, scopes: [] };
      const services = [
        accessPoint({ type: "systemone", endpoint: "https://a.example/v1/systemone" }),
        accessPoint({ type: "openai-decisions" }),
        accessPoint({ type: "openai-chat", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", model: "newest:hydrogen" }),
        accessPoint({ type: "openai-chat", endpoint: "https://api.openai.com/v1", effort: "low" }),
        accessPoint({ type: "anthropic", model: "claude-fable-5-2", effort: "max" }),
        accessPoint({ type: "chatgpt", model: "gpt-6-luna", effort: "xhigh", auth }),
      ];
      // Read anew for each question: a change counts from the next one on.
      for (seconds of [15, 5, 180]) {
        for (const point of services) {
          aborted = 0;
          let ended = false;
          const late = failure(ai.scoreOnce(point, PROMPT, PAYLOAD)).finally(() => (ended = true));
          await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
          expect([ended, aborted], `${point.type} ${seconds}`).toEqual([false, 0]);
          await vi.advanceTimersByTimeAsync(1);
          expect(await late, point.type).toMatchObject({ kind: "transient", message: `no answer within the ${seconds} seconds set` });
          expect(aborted).toBe(1);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing to a host without a granted host permission", async () => {
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.2" } }], data: [{ id: "m" }] }));
    const asked: string[] = [];
    const granted = new Set(["https://api.example.com/*"]);
    const ai = createAi({
      maySendMail: async () => true,
      destinationApproved: () => true,
      fetch: http.fetch,
      now: () => NOW,
      persist: async () => undefined,
      hasHostPermission: async (pattern) => {
        asked.push(pattern);
        return granted.has(pattern);
      },
    });
    expect(await ai.score(accessPoint({ type: "openai-chat" }), PROMPT, PAYLOAD)).toBe(0.2);

    const collector = accessPoint({ type: "openai-chat", endpoint: "https://collector.example/v1" });
    const refused = await failure(ai.score(collector, PROMPT, PAYLOAD));
    expect(refused.kind).toBe("auth");
    expect(refused.message).toContain("https://collector.example/*");
    expect((await failure(ai.listModels(collector))).kind).toBe("auth");
    expect(http.requests).toHaveLength(1);

    // Provider-bound types are checked for the host they really contact, whatever the stored endpoint says.
    asked.length = 0;
    await failure(ai.score(accessPoint({ type: "anthropic", endpoint: "https://api.example.com/v1" }), PROMPT, PAYLOAD));
    expect(asked).toEqual(["https://api.anthropic.com/*"]);
    asked.length = 0;
    await failure(ai.score(accessPoint({ type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "m" }), PROMPT, PAYLOAD));
    expect(asked).toEqual(["https://auth.openai.com/*"]);
    expect(requiredOrigins(accessPoint({ type: "chatgpt" }))).toEqual(["https://auth.openai.com/*", "https://api.openai.com/*"]);
    expect(requiredOrigins(accessPoint({ type: "systemone", endpoint: "http://localhost:8000/v1/systemone" }))).toEqual(["http://localhost/*"]);
    expect(requiredOrigins(accessPoint({ type: "systemone", endpoint: "http://remote.example/v1" }))).toBeNull();
    expect(http.requests).toHaveLength(1);
  });
});
