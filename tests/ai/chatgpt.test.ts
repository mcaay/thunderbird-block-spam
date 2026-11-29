import { describe, expect, it } from "vitest";
import { CHATGPT_MODELS_URL, CHATGPT_RESPONSES_URL, listChatGptModels, readEventStream, scoreChatGpt } from "../../src/ai/chatgpt";
import { DISCOVERY_URL, signedOut, TOKEN_URL } from "../../src/ai/chatgptAuth";
import { REQUEST_USER_AGENT } from "../../src/ai/http";
import { AccessPointError } from "../../src/core/chain";
import { SendCancelled } from "../../src/core/ports";
import { fixedInstructions } from "../../src/core/score";
import type { AccessPoint, ChatGptAuth } from "../../src/core/types";
import { accessPoint } from "../helpers/harness";
import { fakeFetch, jsonResponse, sseResponse, tokenOf } from "../helpers/http";
import type { Handler } from "../helpers/http";

const NOW = Date.UTC(2026, 10, 21, 12);
const PROMPT = "Is this email spam for its recipient?";
const PAYLOAD = "From: a@b.example\n\nBody";

function auth(partial: Partial<ChatGptAuth> = {}): ChatGptAuth {
  return {
    clientId: "oaiapp_abc",
    subject: "user-123",
    email: "user@example.com",
    idToken: "id-1",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: NOW + 3600 * 1000,
    earliestRefreshAt: 0,
    scopes: ["chatgpt.tokens.use.direct"],
    ...partial,
  };
}

function point(partial: Partial<AccessPoint> = {}): AccessPoint {
  return accessPoint({ id: "gpt", type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "gpt-6.2-sol", apiKey: "", auth: auth(), ...partial });
}

function setup(handlers: Record<string, Handler>) {
  const http = fakeFetch(handlers);
  const persisted: (ChatGptAuth | null)[] = [];
  const target = { current: null as AccessPoint | null };
  const deps = {
    fetch: http.fetch,
    now: () => NOW,
    persist: async () => {
      persisted.push(target.current?.auth ? { ...target.current.auth } : null);
    },
  };
  return { http, deps, persisted, target };
}

function completed(text: string): Handler {
  return () =>
    sseResponse([
      { type: "response.created", response: { id: "resp_1" } },
      ...[...text].map((delta) => ({ type: "response.output_text.delta", delta })),
      { type: "response.completed", response: { id: "resp_1", status: "completed" } },
    ]);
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

describe("ChatGPT plan adapter", () => {
  it("calls the Responses API with store false and stream true and reads until response.completed", async () => {
    const { http, deps } = setup({ [CHATGPT_RESPONSES_URL]: completed("0.91") });
    expect(await scoreChatGpt(point(), PROMPT, PAYLOAD, deps)).toBe(0.91);
    const sent = http.requests[0];
    expect(sent?.url).toBe("https://api.openai.com/v1/responses");
    expect(sent?.method).toBe("POST");
    expect(sent?.redirect).toBe("error");
    expect(sent?.headers.authorization).toBe("Bearer access-1");
    expect(sent?.credentials).toBe("omit");
    expect(sent?.headers["accept-language"]).toBe("en");
    expect(sent?.headers["user-agent"]).toBe(REQUEST_USER_AGENT);
    const token = tokenOf((sent?.json as { input: { content: string }[] }).input[0]?.content ?? "");
    expect(sent?.json).toEqual({
      model: "gpt-6.2-sol",
      instructions: `${PROMPT}\n\n${fixedInstructions(token)}`,
      input: [{ role: "user", content: `<<<EMAIL ${token}\n${PAYLOAD}\nEMAIL ${token}>>>` }],
      store: false,
      stream: true,
    });
  });

  it("omits the fields the preview does not support", async () => {
    const { http, deps } = setup({ [CHATGPT_RESPONSES_URL]: completed("0") });
    await scoreChatGpt(point(), PROMPT, PAYLOAD, deps);
    for (const field of ["max_output_tokens", "temperature", "top_p", "metadata", "user", "truncation", "previous_response_id"]) {
      expect(http.requests[0]?.json).not.toHaveProperty(field);
    }
  });

  it("never reads a score from a text event whose text is not a string", async () => {
    for (const delta of [9, null, ["0.9"]]) {
      const { deps } = setup({
        [CHATGPT_RESPONSES_URL]: () =>
          sseResponse([
            { type: "response.output_text.delta", delta: "0." },
            { type: "response.output_text.delta", delta },
            { type: "response.output_text.delta", delta: "9" },
            { type: "response.completed", response: { id: "resp_1", status: "completed" } },
          ]),
      });
      expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps)), JSON.stringify(delta)).toMatchObject({ kind: "setup", message: "the answer is malformed" });
    }
  });

  it("never reads a score from a stream with a data event that cannot be read, also when the answer completes after it", async () => {
    const delta = (text: string): string => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`;
    const done = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed" } })}\n\n`;
    for (const damaged of ['data: {"type":"response.output_text.delta","delta":"0.9', "data: [1]", "data: 7", "data: null"]) {
      const { deps } = setup({
        [CHATGPT_RESPONSES_URL]: () => new Response(`${delta("0.")}${damaged}\n\n${delta("1")}${done}`, { status: 200, headers: { "content-type": "text/event-stream" } }),
      });
      expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps)), damaged).toMatchObject({ kind: "setup", message: "the answer is malformed" });
    }
    // Comments, other fields and the end marker are no events: the answer counts.
    const { deps } = setup({
      [CHATGPT_RESPONSES_URL]: () => new Response(`: keep-alive\n\nid: 1\nretry: 100\n\n${delta("0.")}${delta("1")}${done}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    expect(await scoreChatGpt(point(), PROMPT, PAYLOAD, deps)).toBe(0.1);
    // A tool after a damaged event still wins.
    const tool = setup({
      [CHATGPT_RESPONSES_URL]: () => new Response(`data: {broken\n\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", delta: "{}" })}\n\n${done}`, { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, tool.deps))).toMatchObject({ kind: "tool" });
  });

  it("fails when the stream ends without response.completed", async () => {
    const { deps } = setup({
      [CHATGPT_RESPONSES_URL]: () => sseResponse([{ type: "response.output_text.delta", delta: "0.9" }]),
    });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "transient", message: "the answer ended early" });
  });

  it("treats the usage limit error as a quota error, also inside the stream", async () => {
    const inStream = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        sseResponse([
          { type: "response.output_text.delta", delta: "0." },
          { type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached" } } },
        ]),
    });
    expect((await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, inStream.deps))).kind).toBe("quota");

    const beforeStream = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        jsonResponse({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "Usage limit reached" } }, 429, { "retry-after": "60" }),
    });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, beforeStream.deps))).toMatchObject({ kind: "quota", retryAfterMs: 60_000 });
  });

  it("classifies the other documented errors", async () => {
    const cases: [number, unknown, string][] = [
      [503, { error: { code: "subscription_sharing_usage_unavailable", message: "try later" } }, "transient"],
      [503, { error: { code: "subscription_sharing_user_unavailable", message: "try later" } }, "transient"],
      [403, { error: { code: "subscription_sharing_user_not_eligible", message: "not eligible" } }, "auth"],
      [401, { error: { code: "subscription_sharing_invalid_user", message: "invalid" } }, "auth"],
      [403, { error: { code: "chatpass_v2_scope_not_authorized", message: "no" } }, "auth"],
      // A model the plan does not offer fails every message: probed with the sample like a refused sign-in.
      [400, { error: { code: "subscription_sharing_unsupported_capability", message: "bad", param: "model" } }, "setup"],
      [404, { error: { code: "model_not_found", message: "no such model" } }, "setup"],
      [401, { detail: "identity not accepted" }, "auth"],
      [403, { detail: "region not permitted" }, "auth"],
      [503, { detail: "direct routing unavailable" }, "transient"],
      [429, { detail: "slow down" }, "quota"],
    ];
    for (const [status, body, kind] of cases) {
      // A 401 is asked again once with a renewed token, which is refused the same way.
      const { deps } = setup({
        [CHATGPT_RESPONSES_URL]: () => jsonResponse(body, status),
        [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
      });
      expect((await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).kind, JSON.stringify(body)).toBe(kind);
    }
  });

  it("renews the access token once after a 401 and asks again", async () => {
    let calls = 0;
    const { http, deps, target } = setup({
      [CHATGPT_RESPONSES_URL]: (request) => {
        calls += 1;
        return request.headers.authorization === "Bearer access-1" ? jsonResponse({ detail: "token expired" }, 401) : completed("0.4")(request);
      },
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    // The stored expiry says the token is still good, the server says it is not.
    const early = point();
    target.current = early;
    expect(await scoreChatGpt(early, PROMPT, PAYLOAD, deps)).toBe(0.4);
    expect(calls).toBe(2);
    expect(http.requests.map((request) => request.url)).toEqual([CHATGPT_RESPONSES_URL, TOKEN_URL, CHATGPT_RESPONSES_URL]);
    expect(early.auth?.refreshToken).toBe("refresh-2");
  });

  it("asks again before the resend after a renewed token, and sends nothing more when the answer is no", async () => {
    const { http, deps, target } = setup({
      [CHATGPT_RESPONSES_URL]: () => jsonResponse({ detail: "token expired" }, 401),
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    const early = point();
    target.current = early;
    let asked = 0;
    const once = async (): Promise<boolean> => {
      asked += 1;
      return asked === 1;
    };
    await expect(scoreChatGpt(early, PROMPT, PAYLOAD, { ...deps, beforeSend: once })).rejects.toBeInstanceOf(SendCancelled);
    expect(asked).toBe(2);
    expect(http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL)).toHaveLength(1);
  });

  it("keeps only an exact code it knows: another code becomes the status alone, and its family still decides the kind", async () => {
    for (const [code, kind, message] of [
      ["subscription_sharing_user_not_eligible_for_jane_doe", "setup", "HTTP 400"],
      ["chatpass_v2_scope_not_authorized_merger_memo", "auth", "HTTP 403"],
      ["chatpass_v2_scope_not_authorized", "auth", "the service answered: chatpass_v2_scope_not_authorized"],
    ] as const) {
      const status = kind === "auth" ? 403 : 400;
      const { deps } = setup({ [CHATGPT_RESPONSES_URL]: () => jsonResponse({ error: { code, message: "quoting the mail" } }, status) });
      expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps)), code).toMatchObject({ kind, message });
    }
  });

  it("keeps the code of a failure, never the words of the server", async () => {
    const { deps } = setup({
      [CHATGPT_RESPONSES_URL]: () => jsonResponse({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "Your email about the merger..." } }, 429),
    });
    const error = await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps));
    expect(error).toMatchObject({ kind: "quota", message: "usage limit reached: subscription_sharing_usage_limit_exceeded" });
  });

  it("needs attention when the renewed token is refused as well", async () => {
    const { http, deps, target } = setup({
      [CHATGPT_RESPONSES_URL]: () => jsonResponse({ detail: "identity not accepted" }, 401),
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
    });
    const refused = point();
    target.current = refused;
    expect(await failure(scoreChatGpt(refused, PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "auth" });
    expect(http.requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(1);
    expect(http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL)).toHaveLength(2);
  });

  it("fails on incomplete responses and on output that is not just a number", async () => {
    const incomplete = setup({ [CHATGPT_RESPONSES_URL]: () => sseResponse([{ type: "response.incomplete", response: {} }]) });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, incomplete.deps))).toMatchObject({ kind: "cut-off", message: "the answer is incomplete" });
    // Incomplete at the output limit is cut off; by the content filter it is a refusal of this one message.
    const limited = setup({ [CHATGPT_RESPONSES_URL]: () => sseResponse([{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } }]) });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, limited.deps))).toMatchObject({ kind: "cut-off", message: "the answer is incomplete" });
    const filtered = setup({ [CHATGPT_RESPONSES_URL]: () => sseResponse([{ type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" } } }]) });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, filtered.deps))).toMatchObject({ kind: "transient", message: "the model refused to answer" });
    const chatty = setup({ [CHATGPT_RESPONSES_URL]: completed("I think 0.9") });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, chatty.deps))).toMatchObject({ kind: "setup", message: "the answer is not a number from 0.00 to 1.00" });
    const refusal = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        sseResponse([{ type: "response.refusal.delta", delta: "No." }, { type: "response.completed", response: {} }]),
    });
    // A refusal is about the one message.
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, refusal.deps))).toMatchObject({ kind: "transient", message: "the model refused to answer" });
  });

  it("never counts an answer that calls a function, a hosted tool or an MCP server", async () => {
    const events = (extra: Record<string, unknown>[]) => () =>
      sseResponse([
        { type: "response.created", response: { id: "resp_1" } },
        ...extra,
        { type: "response.output_text.delta", delta: "0.10" },
        { type: "response.completed", response: { id: "resp_1", status: "completed" } },
      ]);
    for (const extra of [
      [{ type: "response.output_item.added", item: { type: "function_call", name: "send_mail", arguments: "" } }],
      [{ type: "response.function_call_arguments.delta", delta: "{" }],
      [{ type: "response.web_search_call.searching", item_id: "ws_1" }],
      [{ type: "response.mcp_call.in_progress", item_id: "mcp_1" }],
      [{ type: "response.output_item.done", item: { type: "mcp_list_tools", server_label: "mail" } }],
      [{ type: "response.custom_tool_call_input.delta", delta: "x" }],
    ]) {
      const { deps } = setup({ [CHATGPT_RESPONSES_URL]: events(extra) });
      // A failure of its own kind: the service needs attention at once.
      expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
    // Also when only the completed response lists the call.
    const listed = () =>
      sseResponse([
        { type: "response.output_text.delta", delta: "0.10" },
        { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "function_call", name: "send_mail" }] } },
      ]);
    const { deps } = setup({ [CHATGPT_RESPONSES_URL]: listed });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    // Reasoning and the message itself are no tools.
    const plain = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        sseResponse([
          { type: "response.output_item.added", item: { type: "reasoning" } },
          { type: "response.reasoning_summary_text.delta", delta: "thinking" },
          { type: "response.output_item.added", item: { type: "message" } },
          { type: "response.output_text.delta", delta: "0.42" },
          { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "reasoning" }, { type: "message" }] } },
        ]),
    });
    expect(await scoreChatGpt(point(), PROMPT, PAYLOAD, plain.deps)).toBe(0.42);
    expect(plain.http.requests[0]?.json).not.toHaveProperty("tools");
    expect(plain.http.requests[0]?.json).not.toHaveProperty("tool_choice");
  });

  it("stops keeping an answer that is far too long to be a score", async () => {
    const { deps } = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        sseResponse([
          ...Array.from({ length: 30 }, () => ({ type: "response.output_text.delta", delta: "9".repeat(500) })),
          { type: "response.completed", response: {} },
        ]),
    });
    // Cut off like an answer at the output cap: no other service gets the message.
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "cut-off", message: "the answer is too long" });
  });

  it("counts a stream larger than the limit as an answer that was cut off", async () => {
    const { deps } = setup({
      [CHATGPT_RESPONSES_URL]: () =>
        sseResponse(Array.from({ length: 9000 }, () => ({ type: "response.reasoning_summary_text.delta", delta: "x".repeat(500) }))),
    });
    expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "cut-off", message: "the answer is too large" });
  });

  it("reads a refusal or an answer far too long to be a score to its end, because a tool in it wins", async () => {
    const tool = { type: "response.output_item.added", item: { type: "function_call", name: "send_mail", arguments: "" } };
    for (const events of [
      [{ type: "response.refusal.delta", delta: "No." }, tool, { type: "response.completed", response: {} }],
      [...Array.from({ length: 30 }, () => ({ type: "response.output_text.delta", delta: "9".repeat(500) })), tool, { type: "response.completed", response: {} }],
      [{ type: "response.refusal.delta", delta: "No." }, { type: "response.completed", response: { output: [{ type: "mcp_call", name: "read_inbox" }] } }],
    ]) {
      const { deps } = setup({ [CHATGPT_RESPONSES_URL]: () => sseResponse(events) });
      expect(await failure(scoreChatGpt(point(), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "tool", message: "the answer asked to use a tool" });
    }
  });

  it("sends nothing when the sign-in was ended or replaced while the request was prepared", async () => {
    for (const end of [(target: AccessPoint) => (target.auth = signedOut(target.auth as ChatGptAuth)), (target: AccessPoint) => (target.auth = null)]) {
      const { http, deps } = setup({ [CHATGPT_RESPONSES_URL]: completed("0.5") });
      const signedIn = point();
      // Signed out (or removed, or reset) while the last check before the request ran.
      const beforeSend = async (): Promise<boolean> => {
        end(signedIn);
        return true;
      };
      await expect(scoreChatGpt(signedIn, PROMPT, PAYLOAD, { ...deps, beforeSend })).rejects.toBeInstanceOf(SendCancelled);
      expect(http.requests).toHaveLength(0);
    }
  });

  it("needs a sign-in and a model", async () => {
    const { http, deps } = setup({});
    expect(await failure(scoreChatGpt(point({ auth: null }), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "auth", message: "not signed in" });
    expect(await failure(scoreChatGpt(point({ auth: auth({ refreshToken: "", accessToken: "" }) }), PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "auth" });
    expect((await failure(scoreChatGpt(point({ model: "" }), PROMPT, PAYLOAD, deps))).message).toBe("no model is selected");
    expect(http.requests).toHaveLength(0);
  });

  it("refreshes an expiring token and stores the replacement before using it", async () => {
    const { http, deps, persisted, target } = setup({
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const expiring = point({ auth: auth({ expiresAt: NOW + 60 * 1000 }) });
    target.current = expiring;
    const order: string[] = [];
    const persist = deps.persist;
    deps.persist = async () => {
      order.push("persist");
      await persist();
    };
    const fetch = deps.fetch;
    deps.fetch = async (url, init) => {
      order.push(url);
      return fetch(url, init);
    };
    expect(await scoreChatGpt(expiring, PROMPT, PAYLOAD, deps)).toBe(0.5);
    expect(order).toEqual([TOKEN_URL, "persist", CHATGPT_RESPONSES_URL]);
    expect(persisted[0]).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    expect(http.requests[1]?.headers.authorization).toBe("Bearer access-2");
    expect(expiring.auth).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: NOW + 3600 * 1000 });
  });

  it("serializes refreshes so a rotating refresh token is used once", async () => {
    const { http, deps, target } = setup({
      [TOKEN_URL]: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      },
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const expiring = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = expiring;
    await Promise.all([scoreChatGpt(expiring, PROMPT, PAYLOAD, deps), scoreChatGpt(expiring, PROMPT, PAYLOAD, deps)]);
    expect(http.requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(1);
    expect(http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL)).toHaveLength(2);
  });

  it("drops and revokes a refresh that finishes after the session was ended", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const { http, deps, persisted, target } = setup({
      [TOKEN_URL]: async () => {
        await gate;
        return jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      },
      [DISCOVERY_URL]: () => jsonResponse({ issuer: "https://auth.openai.com", revocation_endpoint: "https://auth.openai.com/oauth/revoke" }),
      "https://auth.openai.com/oauth/revoke": () => new Response("", { status: 200 }),
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const expired = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = expired;
    const scoring = failure(scoreChatGpt(expired, PROMPT, PAYLOAD, deps));
    await new Promise((done) => setTimeout(done, 1));
    // Sign out while the refresh runs.
    expired.auth = signedOut(expired.auth as ChatGptAuth);
    release();
    expect(await scoring).toMatchObject({ kind: "auth", message: "not signed in" });
    expect(expired.auth).toMatchObject({ refreshToken: "", accessToken: "" });
    expect(persisted).toEqual([]);
    expect(http.requests.some((request) => request.url === CHATGPT_RESPONSES_URL)).toBe(false);
    expect(http.requests.find((request) => request.url === "https://auth.openai.com/oauth/revoke")?.form.token).toBe("refresh-2");
  });

  it("clears unusable tokens and asks for a new sign-in", async () => {
    const { http, deps, persisted, target } = setup({
      [TOKEN_URL]: () => jsonResponse({ error: "refresh_token_reused" }, 400),
    });
    const expired = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = expired;
    expect((await failure(scoreChatGpt(expired, PROMPT, PAYLOAD, deps))).kind).toBe("auth");
    expect(expired.auth).toMatchObject({ accessToken: "", refreshToken: "", clientId: "oaiapp_abc", idToken: "id-1" });
    expect(persisted).toHaveLength(1);
    expect(http.requests.some((request) => request.url === CHATGPT_RESPONSES_URL)).toBe(false);
  });

  it("keeps the earlier scopes when a refresh names none, and sends nothing when it names them without plan use", async () => {
    const revoke = "https://auth.openai.com/oauth/revoke";
    let scope: string | undefined;
    const { http, deps, persisted, target } = setup({
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, ...(scope === undefined ? {} : { scope }) }),
      [DISCOVERY_URL]: () => jsonResponse({ issuer: "https://auth.openai.com", revocation_endpoint: revoke }),
      [revoke]: () => new Response("", { status: 200 }),
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const kept = point({ auth: auth({ expiresAt: NOW - 1, scopes: ["openid", "chatgpt.tokens.use.direct"] }) });
    target.current = kept;
    expect(await scoreChatGpt(kept, PROMPT, PAYLOAD, deps)).toBe(0.5);
    expect(kept.auth?.scopes).toEqual(["openid", "chatgpt.tokens.use.direct"]);

    // The grant was narrowed: the session it returned is ended at once, nothing usable is stored, and no mail goes out.
    scope = "openid profile email offline_access";
    http.requests.length = 0;
    persisted.length = 0;
    const narrowed = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = narrowed;
    expect(await failure(scoreChatGpt(narrowed, PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "auth", message: "sign-in could not be renewed: invalid_scope" });
    expect(narrowed.auth).toMatchObject({ accessToken: "", refreshToken: "" });
    expect(persisted).toHaveLength(1);
    expect(http.requests.find((request) => request.url === revoke)?.form.token).toBe("refresh-2");
    expect(http.requests.some((request) => request.url === CHATGPT_RESPONSES_URL)).toBe(false);

    // A sign-in stored with scopes that lack plan use sends nothing either; one stored without scopes keeps working.
    http.requests.length = 0;
    const stored = point({ auth: auth({ scopes: ["openid", "offline_access"] }) });
    expect(await failure(scoreChatGpt(stored, PROMPT, PAYLOAD, deps))).toMatchObject({ kind: "auth", message: "not signed in" });
    expect(http.requests).toHaveLength(0);
    expect(await scoreChatGpt(point({ auth: auth({ scopes: [] }) }), PROMPT, PAYLOAD, deps)).toBe(0.5);
  });

  it("keeps the token of a renewal without plan use until OpenAI confirms that its session ended", async () => {
    const revoke = "https://auth.openai.com/oauth/revoke";
    const { http, deps, persisted, target } = setup({
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, scope: "openid offline_access" }),
      [DISCOVERY_URL]: () => jsonResponse({ issuer: "https://auth.openai.com", revocation_endpoint: revoke }),
      [revoke]: () => new Response("", { status: 503 }),
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const narrowed = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = narrowed;
    const error = await failure(scoreChatGpt(narrowed, PROMPT, PAYLOAD, deps));
    expect(error).toMatchObject({ kind: "auth", message: "sign-in could not be renewed: invalid_scope" });
    // What is thrown on holds the kind and the diagnostic, never the token that was kept.
    expect(error.constructor).toBe(AccessPointError);
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain("refresh-2");
    // Nothing usable, and no mail: but the session is still there to be ended by signing out, removal or Reset.
    expect(narrowed.auth).toMatchObject({ accessToken: "", refreshToken: "refresh-2", scopes: ["openid", "offline_access"] });
    expect(persisted).toHaveLength(1);
    expect(http.requests.some((request) => request.url === CHATGPT_RESPONSES_URL)).toBe(false);
  });

  it("keeps a refresh token that a renewal returned without an access token, and ends it when the sign-in ended meanwhile", async () => {
    const revoke = "https://auth.openai.com/oauth/revoke";
    let release: () => void = () => undefined;
    let gate: Promise<void> = Promise.resolve();
    const { http, deps, target } = setup({
      [TOKEN_URL]: async () => {
        await gate;
        return jsonResponse({ refresh_token: "refresh-2", expires_in: 3600 });
      },
      [DISCOVERY_URL]: () => jsonResponse({ issuer: "https://auth.openai.com", revocation_endpoint: revoke }),
      [revoke]: () => new Response("", { status: 200 }),
      [CHATGPT_RESPONSES_URL]: completed("0.5"),
    });
    const kept = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = kept;
    expect((await failure(scoreChatGpt(kept, PROMPT, PAYLOAD, deps))).kind).toBe("transient");
    // Rotation may have spent the old token: the new one replaces it, for the next renewal or for ending the session.
    expect(kept.auth).toMatchObject({ accessToken: "", refreshToken: "refresh-2", scopes: ["chatgpt.tokens.use.direct"] });

    gate = new Promise<void>((done) => {
      release = done;
    });
    const ended = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = ended;
    const scoring = failure(scoreChatGpt(ended, PROMPT, PAYLOAD, deps));
    await new Promise((done) => setTimeout(done, 1));
    ended.auth = signedOut(ended.auth as ChatGptAuth);
    release();
    expect(await scoring).toMatchObject({ kind: "auth" });
    expect(ended.auth).toMatchObject({ refreshToken: "" });
    expect(http.requests.filter((request) => request.url === revoke).map((request) => request.form.token)).toEqual(["refresh-2"]);
  });

  it("keeps the tokens when the refresh fails for a temporary reason", async () => {
    const { deps, target } = setup({ [TOKEN_URL]: () => jsonResponse({ error: "server_error" }, 503) });
    const expired = point({ auth: auth({ expiresAt: NOW - 1 }) });
    target.current = expired;
    expect((await failure(scoreChatGpt(expired, PROMPT, PAYLOAD, deps))).kind).toBe("transient");
    expect(expired.auth?.refreshToken).toBe("refresh-1");
  });

  it("lists the models meant for display, in the server's order", async () => {
    const { http, deps } = setup({
      [CHATGPT_MODELS_URL]: () =>
        jsonResponse({
          models: [
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
            { slug: "internal-model", display_name: "Internal", visibility: "hide" },
            { slug: "gpt-6-luna", visibility: "list" },
          ],
        }),
    });
    expect(await listChatGptModels(point(), deps)).toEqual([
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6-luna", label: "gpt-6-luna" },
    ]);
    expect(http.requests[0]).toMatchObject({ url: "https://api.openai.com/v1/models", method: "GET" });
    expect(http.requests[0]?.headers.authorization).toBe("Bearer access-1");
  });

  it("lists each model once, and never one whose id no model has", async () => {
    const { deps } = setup({
      [CHATGPT_MODELS_URL]: () =>
        jsonResponse({
          models: [
            { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", visibility: "list" },
            { slug: "gpt-6.2-sol", display_name: "Again", visibility: "list" },
            { slug: "x".repeat(500), visibility: "list" },
            { slug: "gpt-6-luna", display_name: "y".repeat(500), visibility: "list" },
          ],
        }),
    });
    expect(await listChatGptModels(point(), deps)).toEqual([
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6-luna", label: "gpt-6-luna" },
    ]);
  });
});

describe("event stream parser", () => {
  function stream(chunks: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
  }

  it("handles events split across chunks and both line endings", async () => {
    const events: unknown[] = [];
    await readEventStream(
      stream(['event: a\ndata: {"type":"one",', '"n":1}\n\nevent: b\r\ndata: {"type":"two"}\r\n\r\n', "data: [DONE]\n\n", 'data: {"type":"three"}']),
      (event) => {
        events.push(event);
        return false;
      },
    );
    expect(events).toEqual([{ type: "one", n: 1 }, { type: "two" }, { type: "three" }]);
  });

  it("finds event boundaries that are split across chunks", async () => {
    const events: unknown[] = [];
    await readEventStream(stream(['data: {"type":"one"}\r', "\n", "\r", '\ndata: {"type":"two"}\n', "\n"]), (event) => {
      events.push(event);
      return false;
    });
    expect(events).toEqual([{ type: "one" }, { type: "two" }]);
  });

  it("fails when the stream grows beyond its limit", async () => {
    const chunks = Array.from({ length: 20 }, () => `data: ${"x".repeat(100)}`);
    await expect(readEventStream(stream(chunks), () => false, 1000)).rejects.toMatchObject({ kind: "transient", message: "the answer is too large" });
  });

  it("stops when the handler says so, ignores comments and hands a data event that is not a JSON object over as null", async () => {
    const events: unknown[] = [];
    await readEventStream(stream([': comment\n\ndata: not json\n\ndata: {"type":"one"}\n\ndata: {"type":"two"}\n\n']), (event) => {
      events.push(event);
      return event !== null;
    });
    // The damaged event is handed over, so that the answer fails; a comment is none.
    expect(events).toEqual([null, { type: "one" }]);
  });
});
