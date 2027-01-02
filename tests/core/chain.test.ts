import { describe, expect, it } from "vitest";
import { AccessPointError, capRefused, capsFor, DEFAULT_COOLDOWN_MS, isAvailable, MAX_COOLDOWN_MS, onHold, onToolHold, OUTPUT_CAPS, outputRoom, REQUEST_TIMEOUT_MS, runChain, SLOW_REST_MS, SPAM_STREAK, verdictHolds } from "../../src/core/chain";
import { DIAGNOSTICS, effortDiagnostic, modelDiagnostic, slowDiagnostic } from "../../src/core/diagnostics";
import { NOT_SPAM_SAMPLE_PAYLOAD } from "../../src/core/payload";
import { requestOf } from "../../src/core/chain";
import { validateAccessPoints } from "../../src/core/settings";
import type { AccessPoint } from "../../src/core/types";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, quota, transient, unauthorized } from "../helpers/harness";

const NOW = 1_000_000;

function scorer(replies: Record<string, number | Error>): { calls: string[]; score: (point: AccessPoint) => Promise<number> } {
  const calls: string[] = [];
  return {
    calls,
    score: async (point) => {
      calls.push(point.id);
      const reply = replies[point.id];
      if (reply instanceof Error) {
        throw reply;
      }
      return reply ?? 0.5;
    },
  };
}

function points(): AccessPoint[] {
  return [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" }), accessPoint({ id: "c", name: "C" })];
}

describe("chain", () => {
  it("uses a 30 second timeout and a 10 minute default cool-down", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_COOLDOWN_MS).toBe(600_000);
  });

  it("lets a service that did not answer in time rest once another one gave the score, and only then", async () => {
    const list = points().slice(0, 2);
    const tooSlow = (): AccessPointError => new AccessPointError("transient", slowDiagnostic(15));
    const { calls, score } = scorer({ a: tooSlow(), b: 0.9 });
    const result = await runChain(list, score, () => NOW);
    expect(calls).toEqual(["a", "b"]);
    expect(result).toMatchObject({ verdict: { score: 0.9, service: "b" }, attempts: [{ accessPoint: "A", error: "no answer within the 15 seconds set" }], stateChanged: true });
    expect(list.map((point) => point.cooldownUntil)).toEqual([NOW + SLOW_REST_MS, 0]);
    // It says why it rests, and that is no reason to need the user.
    expect(list[0]).toMatchObject({ lastError: slowDiagnostic(15), needsAttention: false });

    // Nobody else answered: nothing is gained by skipping it, and it is asked again with the next message.
    const alone = points().slice(0, 2);
    await runChain(alone, scorer({ a: tooSlow(), b: tooSlow() }).score, () => NOW);
    expect(alone.map((point) => point.cooldownUntil)).toEqual([0, 0]);
    // Another failure is no slowness.
    const failed = points().slice(0, 2);
    await runChain(failed, scorer({ a: transient(), b: 0.9 }).score, () => NOW);
    expect(failed.map((point) => point.cooldownUntil)).toEqual([0, 0]);
  });

  it("returns the first valid score and stops", async () => {
    const list = points();
    const { calls, score } = scorer({ a: 0.91, b: 0.1 });
    const result = await runChain(list, score, () => NOW);
    // The verdict names the service by its id too, with the fields of the request that got the answer.
    expect(result).toEqual({
      verdict: { score: 0.91, accessPoint: "A", service: "a", request: requestOf(list[0] as AccessPoint) },
      available: true,
      attempts: [],
      stateChanged: false,
      cancelled: false,
      cutOff: false,
    });
    expect(calls).toEqual(["a"]);
  });

  it("tries access points in the order the user arranged", async () => {
    const list = points().reverse();
    const { calls, score } = scorer({ c: transient(), b: transient(), a: 0.3 });
    const result = await runChain(list, score, () => NOW);
    expect(calls).toEqual(["c", "b", "a"]);
    expect(result.verdict).toMatchObject({ score: 0.3, accessPoint: "A", service: "a" });
    expect(result.attempts).toEqual([
      { accessPoint: "C", error: "HTTP 500" },
      { accessPoint: "B", error: "HTTP 500" },
    ]);
  });

  it("fails over on network errors, timeouts, 5xx, refusals and invalid output", async () => {
    const list = points();
    const { score } = scorer({ a: new Error("socket hang up"), b: new AccessPointError("transient", "the model refused to answer"), c: 0.4 });
    const result = await runChain(list, score, () => NOW);
    expect(result.verdict?.accessPoint).toBe("C");
    expect(list[0]).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "socket hang up" });
    expect(list[1]).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "the model refused to answer" });
    expect(result.stateChanged).toBe(true);
  });

  it("rejects scores outside 0 to 1 and tries the next access point", async () => {
    const list = points();
    const { score } = scorer({ a: 1.7, b: Number.NaN, c: 0.2 });
    const result = await runChain(list, score, () => NOW);
    expect(result.verdict).toMatchObject({ score: 0.2, accessPoint: "C", service: "c" });
    expect(result.attempts.map((attempt) => attempt.error)).toEqual(["invalid score", "invalid score"]);
  });

  it("skips an access point after 429 until Retry-After has passed", async () => {
    const list = points();
    let now = NOW;
    const first = scorer({ a: quota(90_000), b: 0.6 });
    await runChain(list, first.score, () => now);
    expect(list[0]?.cooldownUntil).toBe(NOW + 90_000);

    now = NOW + 60_000;
    const second = scorer({ a: 0.9, b: 0.6 });
    expect((await runChain(list, second.score, () => now)).verdict?.accessPoint).toBe("B");
    expect(second.calls).toEqual(["b"]);

    now = NOW + 90_001;
    const third = scorer({ a: 0.9, b: 0.6 });
    const result = await runChain(list, third.score, () => now);
    expect(result.verdict?.accessPoint).toBe("A");
    expect(list[0]).toMatchObject({ cooldownUntil: 0, lastError: "" });
    expect(result.stateChanged).toBe(true);
  });

  it("never cools down longer than a day or stores a number that cannot be validated", async () => {
    const list = points();
    await runChain(list, scorer({ a: quota(3 * 24 * HOUR), b: quota(Number.POSITIVE_INFINITY), c: quota(Number.NaN) }).score, () => NOW);
    expect(list.map((point) => point.cooldownUntil)).toEqual([NOW + MAX_COOLDOWN_MS, NOW + DEFAULT_COOLDOWN_MS, NOW + DEFAULT_COOLDOWN_MS]);
    expect(validateAccessPoints(JSON.parse(JSON.stringify(list)))).toEqual(list);
  });

  it("stores the kind of a hold and the learned output cap, and refuses any other value", () => {
    const held = accessPoint({ needsAttention: true, hold: "sample", lastError: "HTTP 404", outputCap: "tokens-8192" });
    expect(validateAccessPoints(JSON.parse(JSON.stringify([held, accessPoint({ id: "b" })])))).toEqual([held, accessPoint({ id: "b" })]);
    for (const wrong of [{ hold: "forever" }, { hold: true }, { outputCap: "tokens-99999" }, { outputCap: 16000 }]) {
      expect(() => validateAccessPoints([{ ...accessPoint(), ...wrong }]), JSON.stringify(wrong)).toThrow();
    }
  });

  it("cools down for 10 minutes when no Retry-After is given", async () => {
    const list = points();
    await runChain(list, scorer({ a: quota(), b: 0.6 }).score, () => NOW);
    expect(list[0]?.cooldownUntil).toBe(NOW + DEFAULT_COOLDOWN_MS);
    expect(isAvailable(list[0] as AccessPoint, NOW + DEFAULT_COOLDOWN_MS - 1)).toBe(false);
    expect(isAvailable(list[0] as AccessPoint, NOW + DEFAULT_COOLDOWN_MS)).toBe(true);
  });

  it("marks an access point as needing attention after 401 or 403 and skips it until edited", async () => {
    const list = points();
    await runChain(list, scorer({ a: unauthorized(), b: 0.6 }).score, () => NOW);
    expect(list[0]).toMatchObject({ needsAttention: true, lastError: "HTTP 401" });

    const later = scorer({ a: 0.9, b: 0.6 });
    await runChain(list, later.score, () => NOW + 365 * 24 * HOUR);
    expect(later.calls).toEqual(["b"]);

    // Editing clears the flag.
    (list[0] as AccessPoint).needsAttention = false;
    const edited = scorer({ a: 0.9 });
    expect((await runChain(list, edited.score, () => NOW)).verdict?.accessPoint).toBe("A");
  });

  it("needs attention after 401 or 403 only when the built-in sample is refused as well", async () => {
    const list = points();
    const probed: string[] = [];
    // B refuses the content of this one message (a moderation filter), C refuses everything (a revoked key).
    const probe = async (point: AccessPoint): Promise<number> => {
      probed.push(point.id);
      if (point.id === "c") {
        throw unauthorized();
      }
      return 0.9;
    };
    const flagged = new AccessPointError("auth", "HTTP 403: input flagged");
    const result = await runChain(list, scorer({ a: transient(), b: flagged, c: unauthorized() }).score, () => NOW, { probe });
    expect(result.verdict).toBeNull();
    expect(probed).toEqual(["b", "c"]);
    expect(list[1]).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "HTTP 403: input flagged" });
    expect(list[1]?.hold).toBeUndefined();
    expect(isAvailable(list[1] as AccessPoint, NOW)).toBe(true);
    // Held for a failure of every message: the switch keeps that hold, a Test that passes ends it.
    expect(list[2]).toMatchObject({ needsAttention: true, hold: "sample", lastError: "HTTP 401" });
    expect(onHold(list[2] as AccessPoint)).toBe(true);
    expect(onToolHold(list[2] as AccessPoint)).toBe(false);
  });

  it("needs attention at once after an answer that asked to use a tool, without sending the sample", async () => {
    const list = points();
    const probed: string[] = [];
    const probe = async (point: AccessPoint): Promise<number> => {
      probed.push(point.id);
      return 0.9;
    };
    const tool = new AccessPointError("tool", "the answer asked to use a tool");
    const result = await runChain(list, scorer({ a: tool, b: 0.6 }).score, () => NOW, { probe });
    expect(result.verdict?.accessPoint).toBe("B");
    expect(probed).toEqual([]);
    expect(list[0]).toMatchObject({ needsAttention: true, hold: "tool", lastError: "the answer asked to use a tool" });
    expect(onToolHold(list[0] as AccessPoint)).toBe(true);
    // Skipped until it is saved again.
    const later = scorer({ a: 0.9, b: 0.6 });
    await runChain(list, later.score, () => NOW + HOUR, { probe });
    expect(later.calls).toEqual(["b"]);
  });

  it("probes after a failure that does not depend on the message, and needs attention when the sample fails the same way", async () => {
    const list = points();
    const probed: string[] = [];
    // A answers no number for this message only, B has a model that does not exist, C answers no number at all.
    const probe = async (point: AccessPoint): Promise<number> => {
      probed.push(point.id);
      if (point.id === "b") {
        throw new AccessPointError("setup", "HTTP 404: model_not_found");
      }
      if (point.id === "c") {
        throw new AccessPointError("setup", "the answer is not a number from 0.00 to 1.00");
      }
      return 0.9;
    };
    const noNumber = (): AccessPointError => new AccessPointError("setup", "the answer is not a number from 0.00 to 1.00");
    const result = await runChain(list, scorer({ a: noNumber(), b: new AccessPointError("setup", "HTTP 404: model_not_found"), c: noNumber() }).score, () => NOW, { probe });
    expect(result.verdict).toBeNull();
    expect(probed).toEqual(["a", "b", "c"]);
    expect(list[0]).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "the answer is not a number from 0.00 to 1.00" });
    expect(list[1]).toMatchObject({ needsAttention: true, hold: "sample", lastError: "HTTP 404: model_not_found" });
    expect(list[2]).toMatchObject({ needsAttention: true, hold: "sample", lastError: "the answer is not a number from 0.00 to 1.00" });
    // A sample that fails for a reason that passes (an overloaded server) leaves the service in use.
    const again = points();
    await runChain(again, scorer({ a: noNumber(), b: 0.6 }).score, () => NOW, { probe: async () => Promise.reject(transient()) });
    expect(again[0]).toMatchObject({ needsAttention: false, cooldownUntil: 0 });
    // A sample that fails in another way that needs the user: that is the last error, which the remedy is read from.
    const other = points();
    await runChain(other, scorer({ a: unauthorized(), b: 0.6 }).score, () => NOW, { probe: async () => Promise.reject(new AccessPointError("setup", "HTTP 404")) });
    expect(other[0]).toMatchObject({ needsAttention: true, lastError: "HTTP 404" });
  });

  it("holds a service only while it needs attention with the kind of a hold", () => {
    expect(onToolHold(accessPoint({ needsAttention: true, hold: "tool" }))).toBe(true);
    expect(onHold(accessPoint({ needsAttention: true, lastError: "HTTP 401" }))).toBe(false);
    expect(onHold(accessPoint({ needsAttention: false, hold: "sample" }))).toBe(false);
  });

  it("holds a service for a tool when the sample of a failure that needs the user asked to use a tool", async () => {
    const list = points();
    const tool = new AccessPointError("tool", "the answer asked to use a tool");
    await runChain(list, scorer({ a: unauthorized(), b: 0.6 }).score, () => NOW, { probe: async () => Promise.reject(tool) });
    expect(list[0]).toMatchObject({ needsAttention: true, hold: "tool", lastError: "the answer asked to use a tool" });
  });

  it("keeps a hold after a tool call and its diagnostic against a weaker result of another request, in either order", async () => {
    const tool = new AccessPointError("tool", "the answer asked to use a tool");
    const setup = new AccessPointError("setup", "HTTP 404: model_not_found");
    const gate = (): { promise: Promise<void>; open: () => void } => {
      let open: () => void = () => undefined;
      const promise = new Promise<void>((done) => {
        open = done;
      });
      return { promise, open };
    };
    for (const order of ["tool first", "sample first"]) {
      const shared = accessPoint({ id: "a", name: "A" });
      const sampled = gate();
      const answered = gate();
      const probe = async (): Promise<number> => {
        await sampled.promise;
        throw setup;
      };
      // Both requests start while the service is available: the first fails in a way that is probed and its sample
      // fails too, the second gets an answer that asked to use a tool.
      const first = runChain([shared], async () => Promise.reject(setup), () => NOW, { probe });
      const second = runChain(
        [shared],
        async () => {
          await answered.promise;
          throw tool;
        },
        () => NOW,
        { probe },
      );
      await new Promise((done) => setImmediate(done));
      if (order === "tool first") {
        answered.open();
        await second;
        sampled.open();
        await first;
      } else {
        sampled.open();
        await first;
        expect(shared).toMatchObject({ needsAttention: true, hold: "sample", lastError: "HTTP 404: model_not_found" });
        answered.open();
        await second;
      }
      expect(shared, order).toMatchObject({ needsAttention: true, hold: "tool", lastError: "the answer asked to use a tool" });
      expect(onToolHold(shared)).toBe(true);
    }
  });

  it("changes nothing of a service that was edited while its request ran: the result is about a configuration that is gone", async () => {
    for (const reply of [new AccessPointError("tool", "the answer asked to use a tool"), unauthorized(), quota(60_000), 0.4]) {
      const shared = accessPoint({ id: "a", name: "A", lastError: "earlier" });
      const result = await runChain(
        [shared],
        async (point) => {
          // Saved with another model while the request ran.
          point.model = "another-model";
          point.lastError = "";
          if (reply instanceof Error) {
            throw reply;
          }
          return reply;
        },
        () => NOW,
        { probe: async () => Promise.reject(unauthorized()) },
      );
      expect(shared, String(reply)).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "" });
      expect(shared.hold).toBeUndefined();
      // Such an answer decides nothing either.
      expect(result.verdict === null || !verdictHolds(result.verdict, [shared])).toBe(true);
    }
  });

  it("carries the service of a verdict, which counts only while that service is switched on, not held and unchanged", async () => {
    const list = points();
    const result = await runChain(list, scorer({ a: 0.95 }).score, () => NOW);
    const verdict = result.verdict;
    if (verdict === null) {
      throw new Error("no verdict");
    }
    expect(verdictHolds(verdict, list)).toBe(true);
    // A cool-down or a new name changes nothing of the request.
    expect(verdictHolds(verdict, [{ ...(list[0] as AccessPoint), cooldownUntil: NOW + HOUR, name: "Renamed" }])).toBe(true);
    for (const change of [{ enabled: false }, { needsAttention: true }, { endpoint: "https://other.example/v1" }, { apiKey: "other-key" }, { model: "model-2" }, { type: "anthropic" as const }]) {
      expect(verdictHolds(verdict, [{ ...(list[0] as AccessPoint), ...change }]), JSON.stringify(change)).toBe(false);
    }
    // Removed, or replaced by a service with another id.
    expect(verdictHolds(verdict, [])).toBe(false);
    expect(verdictHolds(verdict, [{ ...(list[0] as AccessPoint), id: "new" }])).toBe(false);
  });

  it("tries the output caps in a fixed order and goes on after a refusal of a cap only", () => {
    expect(OUTPUT_CAPS).toEqual(["completion-large", "tokens-large", "completion-16000", "tokens-16000", "tokens-8192", "none"]);
    // The large ones are tried only for an effort that needs more room.
    for (const effort of [undefined, "none", "low", "medium"] as const) {
      expect(capsFor(effort), effort).toEqual(["completion-16000", "tokens-16000", "tokens-8192", "none"]);
      expect(outputRoom(effort)).toBe(16_000);
    }
    for (const effort of ["high", "xhigh", "max"] as const) {
      expect(capsFor(effort), effort).toEqual(OUTPUT_CAPS);
      expect(outputRoom(effort)).toBe(effort === "high" ? 32_000 : 64_000);
    }
    expect(capRefused(new AccessPointError("setup", "HTTP 400", null, 400))).toBe(true);
    expect(capRefused(new AccessPointError("setup", "HTTP 422", null, 422))).toBe(true);
    for (const error of [new AccessPointError("setup", "HTTP 404", null, 404), new AccessPointError("auth", "HTTP 401", null, 401), new AccessPointError("setup", "HTTP 400"), new Error("HTTP 400"), new AccessPointError("setup", effortDiagnostic("max"), null, 400), new AccessPointError("setup", modelDiagnostic(400), null, 400)]) {
      expect(capRefused(error), error.message).toBe(false);
    }
  });

  it("applies the quota of a refused sample instead of needing attention", async () => {
    const list = points();
    await runChain(list, scorer({ a: unauthorized(), b: 0.6 }).score, () => NOW, { probe: async () => Promise.reject(quota(60_000)) });
    expect(list[0]).toMatchObject({ needsAttention: false, cooldownUntil: NOW + 60_000 });
  });

  it("skips disabled access points", async () => {
    const list = [accessPoint({ id: "a", name: "A", enabled: false }), accessPoint({ id: "b", name: "B" })];
    const { calls, score } = scorer({ b: 0.6 });
    expect((await runChain(list, score, () => NOW)).verdict?.accessPoint).toBe("B");
    expect(calls).toEqual(["b"]);
  });

  it("ends the chain at an answer that was cut off: no later service gets the message, and the result says so", async () => {
    const probed: string[] = [];
    const probe = async (point: AccessPoint): Promise<number> => {
      probed.push(point.id);
      return 0.9;
    };
    for (const cut of [new AccessPointError("cut-off", "the answer was cut off"), new AccessPointError("cut-off", "the answer is too long")]) {
      const list = points();
      const { calls, score } = scorer({ a: transient(), b: cut, c: 0.1 });
      probed.length = 0;
      const result = await runChain(list, score, () => NOW, { probe });
      expect(calls, cut.message).toEqual(["a", "b"]);
      expect(result).toMatchObject({ verdict: null, cutOff: true, cancelled: false, attempts: [{ accessPoint: "A", error: "HTTP 500" }, { accessPoint: "B", error: cut.message }] });
      // The sample passed: the failure was of this message, and the service stays in use.
      expect(probed).toEqual(["b"]);
      expect(list[1]).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: cut.message });
      expect(list[1]?.hold).toBeUndefined();
    }
  });

  it("holds a service whose sample is cut off too, and still sends the message to no later service", async () => {
    const list = points();
    const { calls, score } = scorer({ a: new AccessPointError("cut-off", "the answer was cut off"), b: 0.1 });
    const result = await runChain(list, score, () => NOW, { probe: async () => Promise.reject(new AccessPointError("cut-off", "the answer was cut off")) });
    expect(calls).toEqual(["a"]);
    expect(result).toMatchObject({ verdict: null, cutOff: true, stateChanged: true });
    expect(list[0]).toMatchObject({ needsAttention: true, hold: "sample", lastError: "the answer was cut off" });
    // A sample that fails for a reason that passes leaves the service in use; the message still goes nowhere else.
    const again = points();
    const other = scorer({ a: new AccessPointError("cut-off", "the answer is incomplete"), b: 0.1 });
    expect(await runChain(again, other.score, () => NOW, { probe: async () => Promise.reject(transient()) })).toMatchObject({ verdict: null, cutOff: true });
    expect(other.calls).toEqual(["a"]);
    expect(again[0]).toMatchObject({ needsAttention: false, lastError: "the answer is incomplete" });
  });

  it("has no verdict when all access points fail", async () => {
    const list = points();
    const result = await runChain(list, scorer({ a: transient(), b: quota(), c: unauthorized() }).score, () => NOW);
    expect(result.verdict).toBeNull();
    expect(result.available).toBe(true);
    expect(result.attempts).toHaveLength(3);
  });

  it("has no verdict and is not available when none is enabled", async () => {
    const none = await runChain([], scorer({}).score, () => NOW);
    expect(none).toEqual({ verdict: null, available: false, attempts: [], stateChanged: false, cancelled: false, cutOff: false });
    const disabled = await runChain([accessPoint({ enabled: false })], scorer({}).score, () => NOW);
    expect(disabled.available).toBe(false);
  });
});

describe("chain in the pipeline", () => {
  it("lets a second subscription take over when the first runs out, and stores the cool-down", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint({ id: "main", name: "Main plan" }), accessPoint({ id: "backup", name: "Backup key" })];
    h.ai.replies = { main: quota(), backup: 0.95 };
    h.clock.now += HOUR;
    h.mail.put(INBOX1, { author: "a@outreach.example", date: h.clock.now - 60_000 });
    h.mail.put(INBOX1, { author: "b@other.example", date: h.clock.now - 60_000 });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.point)).toEqual(["main", "backup", "backup"]);
    expect(h.log().map((entry) => entry.accessPoint)).toEqual(["Backup key", "Backup key"]);
    const stored = h.store.data.accessPoints as AccessPoint[];
    expect(stored[0]?.cooldownUntil).toBe(h.clock.now + DEFAULT_COOLDOWN_MS);
    expect(stored[0]?.lastError).toBe("HTTP 429");
  });

  it("sends no more mail to a service whose answer asked to use a tool, and no sample either", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint({ id: "agent", name: "Agent" }), accessPoint({ id: "plain", name: "Plain" })];
    h.ai.replies = { agent: new AccessPointError("tool", "the answer asked to use a tool"), plain: 0.95 };
    h.clock.now += HOUR;
    h.mail.put(INBOX1, { author: "a@outreach.example", date: h.clock.now - 60_000 });
    h.mail.put(INBOX1, { author: "b@other.example", date: h.clock.now - 60_000 });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.point)).toEqual(["agent", "plain", "plain"]);
    expect((h.store.data.accessPoints as AccessPoint[])[0]).toMatchObject({ needsAttention: true, lastError: "the answer asked to use a tool" });
  });

  it("sends no more mail to a service that fails every request the same way, once the sample failed too", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint({ id: "gone", name: "Gone" }), accessPoint({ id: "plain", name: "Plain" })];
    h.ai.replies = { gone: new AccessPointError("setup", "HTTP 404: model_not_found"), plain: 0.95 };
    h.clock.now += HOUR;
    h.mail.put(INBOX1, { author: "a@outreach.example", date: h.clock.now - 60_000 });
    h.mail.put(INBOX1, { author: "b@other.example", date: h.clock.now - 60_000 });
    await h.engine.tick();
    // The message, then the sample, then the next service; the second message goes to the next service alone.
    expect(h.ai.calls.map((call) => call.point)).toEqual(["gone", "gone", "plain", "plain"]);
    expect((h.store.data.accessPoints as AccessPoint[])[0]).toMatchObject({ needsAttention: true, lastError: "HTTP 404: model_not_found" });
  });

  it("keeps an access point that refuses the content of one message and scores the next one with it", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint({ id: "main", name: "Main" })];
    h.ai.replies = {
      main: (_point, payload) => {
        if (payload.includes("explicit")) {
          throw new AccessPointError("auth", "HTTP 403: input flagged");
        }
        return 0.95;
      },
    };
    h.clock.now += HOUR;
    h.mail.put(INBOX1, { author: "a@one.example", date: h.clock.now - 60_000, body: "explicit content" });
    h.mail.put(INBOX1, { author: "b@two.example", date: h.clock.now - 60_000, body: "We sell SEO" });
    await h.engine.tick();
    expect(h.log().map((entry) => entry.outcome)).toEqual(["no-verdict", "spam"]);
    expect(h.state.accessPoints[0]?.needsAttention).toBe(false);
  });
});

describe("the check of a service that calls every email spam", () => {
  /** Runs the chain with one service `times` times, every message scoring `score`; the sample that is not spam scores `notSpam`. */
  async function scored(point: AccessPoint, score: number, notSpam: number | Error, times: number) {
    const probed: string[] = [];
    const results = [];
    for (let index = 0; index < times; index += 1) {
      results.push(
        await runChain([point], async () => score, () => NOW, {
          notSpam: {
            cutoff: 0.85,
            probe: async (item) => {
              probed.push(item.id);
              if (notSpam instanceof Error) {
                throw notSpam;
              }
              return notSpam;
            },
          },
        }),
      );
    }
    return { probed, results };
  }

  it("scores the sample that is not spam after SPAM_STREAK answers in a row above the cutoff, and holds the service when it scores above too", async () => {
    const point = accessPoint();
    const { probed, results } = await scored(point, 0.99, 0.95, SPAM_STREAK - 1);
    expect(probed).toEqual([]);
    expect(point.spamStreak).toBe(SPAM_STREAK - 1);
    expect(results.every((result) => result.stateChanged)).toBe(true);
    const last = await scored(point, 0.99, 0.95, 1);
    expect(last.probed).toEqual(["ap1"]);
    expect(point).toMatchObject({ needsAttention: true, hold: "sample", lastError: DIAGNOSTICS.allSpam });
    expect(point.spamStreak).toBeUndefined();
    // Held before its verdict is used: the answer of this message counts for nothing.
    const verdict = last.results[0]?.verdict;
    expect(verdict).not.toBeNull();
    expect(verdictHolds(verdict as NonNullable<typeof verdict>, [point])).toBe(false);
    // The count survives a restart of the background page.
    expect(validateAccessPoints([{ ...accessPoint(), spamStreak: 7 }])[0]?.spamStreak).toBe(7);
    for (const odd of [-1, 2.5, SPAM_STREAK, "3"]) {
      expect(validateAccessPoints([{ ...accessPoint(), spamStreak: odd }])[0]?.spamStreak, String(odd)).toBeUndefined();
    }
  });

  it("checks at most once per SPAM_STREAK answers, and holds nothing when the sample that is not spam passes or fails", async () => {
    const point = accessPoint();
    const passes = await scored(point, 0.99, 0.1, 2 * SPAM_STREAK);
    expect(passes.probed).toEqual(["ap1", "ap1"]);
    expect(point).toMatchObject({ needsAttention: false, lastError: "" });
    const fails = await scored(point, 0.99, new AccessPointError("transient", "HTTP 500"), SPAM_STREAK);
    expect(fails.probed).toEqual(["ap1"]);
    expect(point).toMatchObject({ needsAttention: false, lastError: "" });
    // A tool call of that sample holds as one of the sample spam email does.
    await scored(point, 0.99, new AccessPointError("tool", DIAGNOSTICS.toolCall), SPAM_STREAK);
    expect(point).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
  });

  it("starts the count again with an answer at or below the cutoff, and counts nothing without the check", async () => {
    const point = accessPoint();
    await scored(point, 0.99, 0.95, SPAM_STREAK - 1);
    const passed = await scored(point, 0.85, 0.95, 1);
    expect(point.spamStreak).toBeUndefined();
    expect(passed.results[0]?.stateChanged).toBe(true);
    const again = await scored(point, 0.99, 0.95, SPAM_STREAK - 1);
    expect(again.probed).toEqual([]);
    expect(point.needsAttention).toBe(false);
    // Without the check (the sample of a failure, for example), nothing is counted.
    const other = accessPoint();
    const result = await runChain([other], async () => 0.99, () => NOW);
    expect(other.spamStreak).toBeUndefined();
    expect(result.stateChanged).toBe(false);
  });

  it("keeps the message of the check out of Spam and asks the next service at the next check", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint({ id: "eager", name: "Eager", spamStreak: SPAM_STREAK - 1 }), accessPoint({ id: "plain", name: "Plain" })];
    h.ai.replies = { eager: 0.99, plain: 0.1 };
    h.ai.notSpam = null;
    h.clock.now += HOUR;
    h.mail.put(INBOX1, { author: "client@customer.example", date: h.clock.now - 60_000 });
    await h.engine.tick();
    // The message, then the sample that is not spam: no mail in it, and the service is held.
    expect(h.ai.calls.map((call) => call.point)).toEqual(["eager", "eager"]);
    expect(h.ai.calls[1]?.payload).toBe(NOT_SPAM_SAMPLE_PAYLOAD);
    expect((h.store.data.accessPoints as AccessPoint[])[0]).toMatchObject({ needsAttention: true, hold: "sample", lastError: DIAGNOSTICS.allSpam });
    expect(h.mail.ids(JUNK1)).toEqual([]);
    h.clock.now += 5 * 60_000;
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.point)).toEqual(["eager", "eager", "plain"]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "passed", accessPoint: "Plain" });
  });
});
