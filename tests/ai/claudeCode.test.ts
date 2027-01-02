import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAi } from "../../src/ai";
import { CLAUDE_CODE_ADDRESS } from "../../src/ai/claudeCode";
import { checkDefinition, destinationOf, newAccessPoint, PRESETS, requiredOrigins, routeOf } from "../../src/ai/presets";
import { AccessPointError } from "../../src/core/chain";
import { DIAGNOSTICS, modelDiagnostic, parseDiagnostic } from "../../src/core/diagnostics";
import { SendCancelled } from "../../src/core/ports";
import { remedyFor } from "../../src/core/problems";
import type { AccessPoint } from "../../src/core/types";

const PROMPT = "Is this email spam for its recipient?";
const PAYLOAD = "From: a@b.example\nSubject: Hi\n\nBody";
const AGREED = `claude-code ${CLAUDE_CODE_ADDRESS}/`;
type Question = { input: string; [field: string]: unknown };

const point = (): AccessPoint => newAccessPoint("c1", { type: "claude-code", name: "Claude", enabled: true, endpoint: "", model: "claude-sonnet-5-6" }, "");

/** The other add-on: `answer` gets the questions, everything else is not known to it. */
function setUp(answer: (question: Question) => unknown, approved: readonly string[] = [AGREED], ready: unknown = { output: null }) {
  const messages: Question[] = [];
  const hosts: string[] = [];
  const ai = createAi({
    fetch: async () => Promise.reject(new Error("no request of its own")),
    askClaude: async (question) => {
      messages.push(question);
      return question.input === "" ? ready : answer(question);
    },
    now: () => 0,
    answerSeconds: () => 15,
    persist: async () => undefined,
    hasHostPermission: async (pattern) => (hosts.push(pattern), false),
    maySendMail: async () => true,
    destinationApproved: (destination) => approved.includes(destination),
  });
  return { ai, messages, hosts, types: () => messages.map((question) => (question.input === "" ? "ready" : "mail")) };
}

async function failure(run: Promise<unknown>): Promise<AccessPointError> {
  const error = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessPointError);
  return error as AccessPointError;
}

const missing = (): never => {
  throw new Error("Could not establish connection. Receiving end does not exist.");
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the Claude subscription", () => {
  it("asks the other add-on once, with the marked mail apart from the instructions, and reads the probability", async () => {
    const { ai, messages, hosts } = setUp(() => ({ output: { probability: 0.974 } }));
    expect(await ai.score(point(), PROMPT, PAYLOAD)).toBe(0.97);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ input: "" });
    const { system, input, model, effort, schema } = messages[1] as Record<string, string>;
    // An exact model gets an effort only when the user chose one; the newest of a family always has one.
    expect({ model, effort }).toEqual({ model: "claude-sonnet-5-6", effort: undefined });
    await ai.score({ ...point(), model: "sonnet" }, PROMPT, PAYLOAD);
    expect(messages.at(-1)).toMatchObject({ model: "sonnet", effort: "medium" });
    await ai.score({ ...point(), effort: "max" }, PROMPT, PAYLOAD);
    expect(messages.at(-1)).toMatchObject({ model: "claude-sonnet-5-6", effort: "max" });
    const token = /<<<EMAIL (\w+)/.exec(input ?? "")?.[1] ?? "none";
    expect(input).toBe(`<<<EMAIL ${token}\n${PAYLOAD}\nEMAIL ${token}>>>`);
    expect(system).toContain(PROMPT);
    expect(system).toContain(token);
    expect(system).not.toContain("a@b.example");
    expect(schema).toMatchObject({ required: ["probability"] });
    // No host is needed, so none is asked about.
    expect(hosts).toEqual([]);
  });

  it("sends nothing before the user agreed to it in the consent dialog", async () => {
    const { ai, messages } = setUp(() => ({ output: { probability: 0.1 } }), []);
    const refused = await failure(ai.score(point(), PROMPT, PAYLOAD));
    expect(refused.kind).toBe("auth");
    expect(parseDiagnostic(refused.message)?.code).toBe("no-permission");
    expect(messages).toEqual([]);
  });

  it("asks right before the mail goes, tells when it went, and sends nothing when the answer is no", async () => {
    const { ai, types } = setUp(() => ({ output: { probability: 0.1 } }));
    const told: string[] = [];
    const guard = (go: boolean) => ({
      beforeSend: async (checks: () => Promise<void>) => (await checks(), told.push(types().join()), go),
      sending: () => void told.push("sending"),
      answered: () => void told.push("answered"),
    });
    await expect(ai.score(point(), PROMPT, PAYLOAD, guard(false))).rejects.toBeInstanceOf(SendCancelled);
    expect(told.splice(0)).toEqual(["ready"]);
    expect(types()).not.toContain("mail");
    await ai.score(point(), PROMPT, PAYLOAD, guard(true));
    expect(told).toEqual(["ready,ready", "sending", "answered"]);
  });

  it("does not count mail as received by Claude when the program never ran", async () => {
    const answered = vi.fn();
    const { ai } = setUp(() => ({ error: "failed" }));
    await failure(ai.score(point(), PROMPT, PAYLOAD, { beforeSend: async (checks) => (await checks(), true), answered }));
    expect(answered).not.toHaveBeenCalled();
  });

  it("waits a few seconds for an add-on that is only starting", async () => {
    const { ai } = setUp(() => ({ output: { probability: 0.2 } }));
    let looks = 0;
    const late = createAi({
      fetch: async () => missing(),
      askClaude: async (question) => (question.input !== "" ? { output: { probability: 0.2 } } : (looks += 1) < 3 ? missing() : { output: null }),
      now: () => 0,
    answerSeconds: () => 15,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: async () => true,
      destinationApproved: () => true,
    });
    const score = late.score(point(), PROMPT, PAYLOAD);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await score).toBe(0.2);
    expect(await ai.score(point(), PROMPT, PAYLOAD)).toBe(0.2);
  });

  it("needs the user when the add-on is not there, and sent it no mail", async () => {
    const sent: Question[] = [];
    const ai = createAi({
      fetch: async () => missing(),
      askClaude: async (question) => (sent.push(question), missing()),
      now: () => 0,
    answerSeconds: () => 15,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: async () => true,
      destinationApproved: () => true,
    });
    const failed = failure(ai.score(point(), PROMPT, PAYLOAD));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await failed).toMatchObject({ kind: "auth", message: DIAGNOSTICS.claudeAddon });
    expect(sent).toEqual(Array(4).fill({ input: "" }));
  });

  it.each([
    [undefined, "auth", DIAGNOSTICS.claudeAddon],
    [{ error: "missing" }, "auth", DIAGNOSTICS.claudeMissing],
    [{ error: "failed" }, "auth", DIAGNOSTICS.claudeFailed],
    [{ error: "signIn" }, "auth", DIAGNOSTICS.claudeSignIn],
    [{ error: "limit" }, "quota", DIAGNOSTICS.claudeQuota],
    [{ error: "refused" }, "transient", DIAGNOSTICS.refused],
    [{ error: "tooLong" }, "cut-off", DIAGNOSTICS.cutOff],
    [{ error: "model" }, "setup", modelDiagnostic(404)],
    [{ error: "noAnswer" }, "setup", DIAGNOSTICS.malformed],
    [{ error: "network" }, "transient", "network error: "],
    [{ error: "constructor" }, "transient", DIAGNOSTICS.answerError],
    [{ output: { probability: 7 } }, "setup", DIAGNOSTICS.notProbability],
    [{ output: "0.9" }, "setup", DIAGNOSTICS.notProbability],
  ])("answers %j with its own words", async (answer, kind, message) => {
    const { ai } = setUp(() => answer);
    const failed = await failure(ai.score(point(), PROMPT, PAYLOAD));
    expect(failed).toMatchObject({ kind, message });
    expect(parseDiagnostic(failed.message)).not.toBeNull();
  });

  it("sends no mail when the bridge says beforehand that something is missing", async () => {
    const { ai, types } = setUp(() => ({ output: { probability: 0.1 } }), [AGREED], { error: "signIn" });
    expect(await failure(ai.score(point(), PROMPT, PAYLOAD))).toMatchObject({ kind: "auth", message: DIAGNOSTICS.claudeSignIn });
    expect(types()).toEqual(["ready"]);
  });

  it("keeps what the other add-on throws out of the failure, and writes it to the console", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const quoting = (): never => {
      throw new Error("claude failed for: From: a@b.example");
    };
    for (const atReady of [true, false]) {
      const { ai } = setUp(quoting);
      const failing = createAi({
        fetch: async () => missing(),
        askClaude: async () => quoting(),
        now: () => 0,
        answerSeconds: () => 15,
        persist: async () => undefined,
        hasHostPermission: async () => true,
        maySendMail: async () => true,
        destinationApproved: () => true,
      });
      expect(await failure((atReady ? failing : ai).score(point(), PROMPT, PAYLOAD))).toMatchObject({ kind: "transient", message: DIAGNOSTICS.answerError });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[1])).toContain("a@b.example");
      warn.mockClear();
    }
    // A bridge that is switched off between the two questions: Thunderbird says it, and no connection was found.
    expect((await failure(setUp(missing).ai.score(point(), PROMPT, PAYLOAD))).message).toMatch(/^network error: /);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("gives up when no answer comes in time", async () => {
    const { ai } = setUp(() => new Promise(() => undefined));
    const failed = failure(ai.score(point(), PROMPT, PAYLOAD));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await failed).toMatchObject({ kind: "transient", message: "no answer within the 15 seconds set" });
  });

  /** A bridge that says after `readyMs` that it is ready, and never answers the mail. */
  function slowBridge(readyMs: number, seconds = 15) {
    const asked: { input: string; at: number }[] = [];
    const started = performance.now();
    const ai = createAi({
      fetch: async () => missing(),
      askClaude: async (question) => {
        asked.push({ input: question.input === "" ? "ready" : "mail", at: performance.now() - started });
        return new Promise((resolve) => (question.input === "" && Number.isFinite(readyMs) ? setTimeout(() => resolve({ output: null }), readyMs) : undefined));
      },
      now: () => 0,
      answerSeconds: () => seconds,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: async () => true,
      destinationApproved: () => true,
    });
    return { ai, asked };
  }

  it("gives up in the same time when the bridge does not even say whether it is ready, and sends it no mail", async () => {
    const { ai, asked } = slowBridge(Number.POSITIVE_INFINITY);
    let ended = false;
    const failed = failure(ai.score(point(), PROMPT, PAYLOAD)).finally(() => (ended = true));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await failed).toMatchObject({ kind: "transient", message: "no answer within the 15 seconds set" });
    expect(asked.map(({ input }) => input)).toEqual(["ready"]);
  });

  it("counts the question whether it is ready and the one with the mail as one wait", async () => {
    const { ai, asked } = slowBridge(10_000);
    let ended = false;
    const failed = failure(ai.score(point(), PROMPT, PAYLOAD)).finally(() => (ended = true));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ended).toBe(false);
    expect(asked).toEqual([{ input: "ready", at: 0 }, { input: "mail", at: 10_000 }]);
    await vi.advanceTimersByTimeAsync(1);
    // The time the user set is named, not what was left of it.
    expect(await failed).toMatchObject({ kind: "transient", message: "no answer within the 15 seconds set" });
  });

  it("hands over no mail when too little of the time is left for an answer", async () => {
    for (const [seconds, readyMs, goes] of [[15, 10_001, false], [15, 10_000, true], [8, 4_001, false], [8, 4_000, true], [5, 2_501, false], [5, 2_500, true]] as const) {
      const { ai, asked } = slowBridge(readyMs, seconds);
      let reserved = 0;
      const failed = failure(ai.score(point(), PROMPT, PAYLOAD, { beforeSend: async (checks) => (await checks(), (reserved += 1), true) }));
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      expect(await failed).toMatchObject({ kind: "transient", message: `no answer within the ${seconds} seconds set` });
      expect([asked.length, reserved], `${seconds} ${readyMs}`).toEqual(goes ? [2, 1] : [1, 0]);
    }
  });

  it("looks no further for a bridge that is not there once the time is over", async () => {
    let looks = 0;
    const ai = createAi({
      fetch: async () => missing(),
      // Each look takes three seconds, so that the time ends during the second one.
      askClaude: async () => (looks += 1, await new Promise((resolve) => setTimeout(resolve, 3_000)), missing()),
      now: () => 0,
      answerSeconds: () => 5,
      persist: async () => undefined,
      hasHostPermission: async () => true,
      maySendMail: async () => true,
      destinationApproved: () => true,
    });
    const failed = failure(ai.score(point(), PROMPT, PAYLOAD));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await failed).toMatchObject({ kind: "transient", message: "no answer within the 5 seconds set" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(looks).toBe(2);
  });

  it("is a subscription without an address, a key or a host to allow", () => {
    const preset = PRESETS.find((item) => item.type === "claude-code");
    expect(preset).toMatchObject({ group: "subscription", keyRequired: false });
    expect(requiredOrigins(point())).toEqual([]);
    expect(routeOf(point())).toBe(CLAUDE_CODE_ADDRESS);
    expect(destinationOf(point())).toBe(AGREED);
    expect(checkDefinition(point(), false)).toEqual([]);
    expect(checkDefinition({ ...point(), model: "" }, false)).toEqual(["model-missing"]);
  });

  it("says what to do by its last problem, and asks to save an import that was never agreed to", () => {
    expect(remedyFor({ ...point(), lastError: DIAGNOSTICS.claudeSignIn }, true)).toBe("claude");
    expect(remedyFor({ ...point(), lastError: "HTTP 404" }, true)).toBe("edit");
    expect(remedyFor(point(), false)).toBe("permission");
  });
});
