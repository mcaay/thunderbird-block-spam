// A service that only pauses for a moment, or that could not be reached at all, ends no decision: the message waits and is
// asked about again, for a bounded time, and nothing is listed or moved meanwhile.

import { describe, expect, it } from "vitest";
import { AccessPointError, runChain } from "../../src/core/chain";
import { Engine } from "../../src/core/engine";
import { KEY_PENDING_DISPATCHES, KEY_SCORING_LEDGER } from "../../src/core/keys";
import type { AccessPoint } from "../../src/core/types";
import { reload } from "../helpers/fakes";
import type { FakeMessage } from "../helpers/fakes";
import { accessPoint, HOUR, harness, INBOX1, JUNK1, sendThrough } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const limited = (seconds: number): AccessPointError => new AccessPointError("quota", "HTTP 429", seconds * SECOND, 429);
const unreachable = (): AccessPointError => new AccessPointError("transient", "network error: NetworkError when attempting to fetch resource.");

/** A service asked as the AI layer asks it: `answer` gives its score or fails, and says with an error of a connection that it gave no answer. */
function asks(h: Harness, answer: (point: AccessPoint) => number | Promise<number>): string[] {
  const sent: string[] = [];
  h.ai.score = async (point, _prompt, payload, guard) => {
    await sendThrough(guard, false);
    sent.push(`${point.id} ${/^From: (.*)$/m.exec(payload)?.[1] ?? ""}`);
    try {
      const score = await answer(point);
      guard?.answered?.();
      return score;
    } catch (error) {
      if (!(error as Error).message.startsWith("network error") && !(error as Error).message.startsWith("no answer")) {
        guard?.answered?.();
      }
      throw error;
    }
  };
  return sent;
}

async function ready(atOnce = 1): Promise<Harness> {
  const h = await harness({}, atOnce);
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.state.settings.noVerdictAction = "junk";
  await h.state.saveSettings();
  await h.state.saveAccessPoints();
  return h;
}

const arrives = (h: Harness, name = "new@prospect.example"): FakeMessage => h.mail.put(INBOX1, { author: name, date: h.clock.now - MINUTE });

/** Runs the check the engine asked for last, when it is due. */
async function wait(h: Harness, ms: number): Promise<void> {
  h.clock.now += ms;
  await h.engine.tick();
}

describe("a service that pauses for less than two minutes", () => {
  it("ends no decision of a burst: each message is asked about after the pause, and the Log has one row for each", async () => {
    const h = await ready(4);
    h.mail.pageSize = 100;
    let left = 5;
    asks(h, async () => {
      if (left === 0) {
        throw limited(30);
      }
      left -= 1;
      return 0.99;
    });
    const mail = Array.from({ length: 20 }, (_, index) => arrives(h, `s${index}@shop${index}.example`));
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toHaveLength(5);
    expect(h.log()).toHaveLength(5);
    expect(h.soon.every((ms) => ms > 30 * SECOND && ms < 32 * SECOND)).toBe(true);
    expect(h.soon).toHaveLength(1);
    for (let round = 0; round < 3; round += 1) {
      left = 5;
      await wait(h, 31 * SECOND);
    }
    expect(h.mail.ids(JUNK1).sort()).toEqual(mail.map((message) => message.id).sort());
    expect(h.log()).toHaveLength(20);
    expect(h.log().every((entry) => entry.outcome === "spam" && entry.sentTo?.length === 1)).toBe(true);
  });

  it("is waited for over an unload of the page and a restart, and not asked before", async () => {
    const h = await ready();
    const sent = asks(h, () => Promise.reject(limited(60)));
    const message = arrives(h);
    await h.engine.tick();
    await wait(h, 10 * SECOND);
    expect(sent).toHaveLength(1);
    expect(h.log()).toEqual([]);
    // No note of an open request is left, which a start would show as one not confirmed.
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
    const state = await reload(h.store, h.clock.now);
    const soon: number[] = [];
    const engine = new Engine({ state, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now, soon: (ms) => soon.push(ms) });
    const after = asks(h, () => 0.99);
    const headers = h.mail.headerReads;
    await engine.tick();
    expect([after.length, h.mail.headerReads]).toEqual([0, headers]);
    expect(soon).toHaveLength(1);
    h.clock.now += soon[0] ?? 0;
    await engine.tick();
    expect(after).toHaveLength(1);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(h.log()).toMatchObject([{ outcome: "spam", sentTo: ["Primary"] }]);
  });

  it("lets the lists decide meanwhile, and names every service the mail went to in the one row", async () => {
    const h = await ready();
    asks(h, () => Promise.reject(limited(60)));
    arrives(h);
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([]);
    h.state.addEntry({ list: "black", kind: "address", value: "new@prospect.example", scope: "all", source: "manual" }, 1);
    await wait(h, SECOND);
    expect(h.mail.ids(JUNK1)).toHaveLength(1);
    expect(h.log()).toMatchObject([{ outcome: "blocked", sentTo: ["Primary"], sentToIds: ["ap1"] }]);
  });

  it("is not waited for without an end: a message refused five times is decided as without a verdict", async () => {
    const h = await ready();
    const sent = asks(h, () => Promise.reject(limited(60)));
    arrives(h);
    await h.engine.tick();
    for (let round = 0; round < 10; round += 1) {
      await wait(h, 61 * SECOND);
    }
    expect(sent).toHaveLength(5);
    expect(h.store.data[KEY_SCORING_LEDGER]).toHaveLength(5);
    expect(h.mail.ids(JUNK1)).toHaveLength(1);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "ai-failed", action: "junk" }]);
  });

  it("is not waited for without an end either by a message that is never asked about", async () => {
    const h = await ready();
    const sent = asks(h, () => 0.99);
    arrives(h);
    for (let round = 0; round < 80 && h.log().length === 0; round += 1) {
      (h.state.accessPoints[0] as AccessPoint).cooldownUntil = h.clock.now + MINUTE;
      await wait(h, 0);
      h.clock.now += 61 * SECOND;
    }
    expect(sent).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "ai-failed" }]);
  });

  it("is decided as before when the pause is longer, the only service needs the user, or there is none", async () => {
    for (const change of [{ cooldownUntil: HOUR }, { cooldownUntil: 3 * MINUTE }, { needsAttention: true }, { enabled: false, cooldownUntil: MINUTE }]) {
      const h = await ready();
      h.state.accessPoints = [accessPoint({ ...change, ...(change.cooldownUntil === undefined ? {} : { cooldownUntil: h.clock.now + change.cooldownUntil }) })];
      arrives(h);
      await h.engine.tick();
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "junk" }]);
      expect(h.soon).toEqual([]);
    }
  });

  it("is not cleared by an answer to a request that began before it", async () => {
    const point = accessPoint();
    let answer: (score: number) => void = () => undefined;
    const first = runChain([point], () => new Promise((resolve) => (answer = resolve)), () => 1000);
    await runChain([point], () => Promise.reject(limited(30)), () => 1000);
    answer(0.1);
    expect((await first).verdict).toMatchObject({ score: 0.1 });
    expect(point).toMatchObject({ cooldownUntil: 31_000, lastError: "HTTP 429" });
    await runChain([point], async () => 0.1, () => 31_000);
    expect(point).toMatchObject({ cooldownUntil: 0, lastError: "" });
  });
});

describe("a service that could not be reached", () => {
  it("is asked again after 3 and 15 seconds and at the next checks, five times in all", async () => {
    const h = await ready();
    const sent = asks(h, () => Promise.reject(unreachable()));
    const message = arrives(h);
    await h.engine.tick();
    expect(h.soon.at(-1)).toBeGreaterThanOrEqual(3 * SECOND);
    await wait(h, SECOND);
    expect(sent).toHaveLength(1);
    await wait(h, 3 * SECOND);
    await wait(h, 16 * SECOND);
    expect(h.soon).toHaveLength(2);
    expect(sent).toHaveLength(3);
    await wait(h, 10 * SECOND);
    expect(sent).toHaveLength(3);
    await wait(h, 5 * MINUTE);
    expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    expect(h.log()).toEqual([]);
    await wait(h, 5 * MINUTE);
    expect(sent).toHaveLength(5);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "ai-failed", action: "junk", sentTo: ["Primary"], unanswered: ["ap1"] }]);
  });

  it("gives the score as soon as it is back", async () => {
    const h = await ready();
    asks(h, () => Promise.reject(unreachable()));
    arrives(h);
    await h.engine.tick();
    asks(h, () => 0.1);
    await wait(h, 4 * SECOND);
    expect(h.log()).toMatchObject([{ outcome: "passed", sentTo: ["Primary"] }]);
    expect(h.log()[0]).not.toHaveProperty("unanswered");
  });

  it("is not waited for after a slow answer, an error of the service, or an answer that broke off", async () => {
    const failures: [AccessPointError, boolean][] = [
      [new AccessPointError("transient", "no answer within the 15 seconds set"), false],
      [new AccessPointError("transient", "HTTP 500"), true],
      [unreachable(), true],
    ];
    for (const [failure, answered] of failures) {
      const h = await ready();
      h.ai.score = async (_point, _prompt, _payload, guard) => {
        await sendThrough(guard, answered);
        throw failure;
      };
      arrives(h);
      await h.engine.tick();
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "ai-failed" }]);
    }
  });

  it("leaves a row about where the mail went when the message is gone before it is decided", async () => {
    const h = await ready();
    asks(h, () => Promise.reject(unreachable()));
    const old = h.mail.put(INBOX1, { author: "new@prospect.example", date: h.clock.now - 10 * 24 * HOUR, headers: { received: [`from a by b; ${new Date(h.clock.now).toUTCString()}`] } });
    await h.engine.handleNewMail(INBOX1, h.mail.allMessages(INBOX1));
    expect(h.log()).toEqual([]);
    h.mail.folder(INBOX1).messages.length = 0;
    await wait(h, 4 * SECOND);
    await wait(h, MINUTE);
    expect(h.log()).toMatchObject([{ accountId: old.accountId, outcome: "no-verdict", reason: "undecided", action: "none", sentTo: ["Primary"] }]);
  });
});
