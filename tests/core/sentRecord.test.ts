// The record of where the mail of a message went, and the hourly ceiling that counts it.

import { describe, expect, it } from "vitest";
import { createAi } from "../../src/ai";
import { CHATGPT_RESPONSES_URL } from "../../src/ai/chatgpt";
import { TOKEN_URL } from "../../src/ai/chatgptAuth";
import { AccessPointError } from "../../src/core/chain";
import { Engine } from "../../src/core/engine";
import { slowDiagnostic } from "../../src/core/diagnostics";
import { withAccountAi } from "../../src/core/folders";
import { KEY_ACCESS_POINTS, KEY_ENTRIES, KEY_PENDING_DISPATCHES, KEY_SCORING_LEDGER, logChunkKey } from "../../src/core/keys";
import { entryKey } from "../../src/core/lists";
import { deliveries, validateLogEntry } from "../../src/core/log";
import { REASON_UNCONFIRMED, REASON_UNDECIDED, REASONS } from "../../src/core/reasons";
import type { AiPort, SendGuard } from "../../src/core/ports";
import { processedId } from "../../src/core/processed";
import { SCORING_PER_DAY, SCORING_PER_HOUR } from "../../src/core/recent";
import { ValidationError } from "../../src/core/settings";
import { summarizeDay } from "../../src/core/stats";
import type { AccessPoint, LogEntry } from "../../src/core/types";
import { MemoryStore, reload } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, sendThrough } from "../helpers/harness";
import { fakeFetch, jsonResponse } from "../helpers/http";
import type { Harness } from "../helpers/harness";

const SERVER = "mx.mycompany.example";

async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
  return h;
}

const arrived = (h: Harness): number => h.clock.now - 10 * 60 * 1000;
/** Headers of the account's own server that verify the sender. */
const verified = { "authentication-results": [`${SERVER}; dkim=pass header.d=unknown.example; dmarc=pass header.from=unknown.example`] };

/** An AI that asks the guard right before its request, as the AI layer does, and says which services it sent to. */
function askingAi(h: Harness, reply: (point: AccessPoint) => number | Promise<number>): string[] {
  const sent: string[] = [];
  const ai: AiPort = {
    async score(point, _prompt, _payload, guard) {
      await sendThrough(guard);
      sent.push(point.id);
      return reply(point);
    },
  };
  h.ai.score = ai.score;
  return sent;
}

const failsFirst = (point: AccessPoint): number => {
  if (point.id === "a") {
    throw new AccessPointError("transient", "HTTP 500");
  }
  return 0.2;
};

describe("the record of where the mail went", () => {
  it("names as sent to only a service that answered, and says that the delivery is not confirmed for one whose connection failed", async () => {
    const h = await ready();
    h.ai.score = async (point: AccessPoint, _prompt: string, _payload: string, guard?: SendGuard) => {
      // The request to A goes, and its connection fails before any answer.
      await sendThrough(guard, point.id !== "a");
      if (point.id === "a") {
        throw new AccessPointError("transient", "network error");
      }
      return 0.2;
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    const [entry] = h.log();
    expect(entry).toMatchObject({ outcome: "passed", sentTo: ["A", "B"], sentToIds: ["a", "b"], unanswered: ["a"] });
    expect(deliveries(entry as LogEntry)).toEqual({ sent: ["B"], unconfirmed: ["A"] });
    // A service that answered with an HTTP error got the mail.
    expect(deliveries({ sentTo: ["A", "B"], sentToIds: ["a", "b"], reason: "ai-below" })).toEqual({ sent: ["A", "B"], unconfirmed: [] });
    // Where Block Spam stopped before the message was logged, no delivery is confirmed.
    expect(deliveries({ sentTo: ["A"], sentToIds: ["a"], reason: REASON_UNCONFIRMED })).toEqual({ sent: [], unconfirmed: ["A"] });
  });

  it("says which service was given up after the waiting time when another one answered, for new mail and for a test", async () => {
    const h = await ready();
    askingAi(h, (point) => {
      if (point.id === "a") {
        throw new AccessPointError("transient", slowDiagnostic(15));
      }
      return 0.2;
    });
    const msg = h.mail.put(INBOX1, { author: "mike@unknown.example", date: arrived(h) });
    await h.engine.tick();
    // A slow service rests for a while, see SLOW_REST_MS.
    h.clock.now += HOUR;
    await h.engine.scoreSelected([msg]);
    const gaveUp = [{ accessPoint: "A", error: slowDiagnostic(15) }];
    expect(h.log()).toMatchObject([{ outcome: "passed", test: false, accessPoint: "B", detail: "", gaveUp }, { outcome: "passed", test: true, accessPoint: "B", detail: "", gaveUp }]);
    const row = h.log()[0] as LogEntry;
    expect(validateLogEntry(structuredClone(row), "entry")).toEqual(row);
    expect(() => validateLogEntry({ ...row, gaveUp: [{ accessPoint: "A" }] }, "entry")).toThrow(ValidationError);
    // Another failure before the answer is none of the waiting time.
    const other = await ready();
    askingAi(other, failsFirst);
    other.mail.put(INBOX1, { author: "mike@unknown.example", date: arrived(other) });
    await other.engine.tick();
    expect(other.log()[0]?.gaveUp).toBeUndefined();
  });

  it("accepts as unanswered only services the entry names", () => {
    const entry = { time: 1, accountId: "a", account: "A", sender: "", via: "", subject: "", outcome: "passed", action: "none", score: 0.1, accessPoint: "A", reason: "ai-below", detail: "", observed: false, test: false, messageId: "" };
    expect(validateLogEntry({ ...entry, sentTo: ["A", "B"], sentToIds: ["a", "b"], unanswered: ["a"] }, "log").unanswered).toEqual(["a"]);
    expect(() => validateLogEntry({ ...entry, sentTo: ["A"], sentToIds: ["a"], unanswered: ["c"] }, "log")).toThrow(ValidationError);
    expect(() => validateLogEntry({ ...entry, sentTo: ["A"], unanswered: ["a"] }, "log")).toThrow(ValidationError);
  });

  it("takes back the note of a request called off after its reservation, but never the note of an earlier request that went", async () => {
    const h = await ready();
    const dispatch = { accountId: "account1", account: "Work", copy: "account1 =abc", service: "a", name: "A", time: h.clock.now, test: false };
    const first = await h.state.reserveDispatch(dispatch, true, h.clock.now);
    // The resend after a renewed sign-in: the note of the first request stays, and is not written again.
    const writes = h.store.writes;
    const resend = await h.state.reserveDispatch({ ...dispatch, time: h.clock.now + 1 }, false, h.clock.now + 1);
    expect(h.store.writes).toBe(writes);
    await resend();
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([dispatch]);
    await first();
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
  });

  it("checks consent and the grants after the reservation, and a request called off then leaves no note that it was sent", async () => {
    const h = await ready();
    const notes: unknown[] = [];
    h.ai.score = async (point: AccessPoint, _prompt: string, _payload: string, guard?: SendGuard) => {
      if (guard === undefined) {
        return 0.2; // the built-in sample of a probe
      }
      if (point.id === "a") {
        await guard.beforeSend(async () => {
          // The request is reserved before the checks, and the user withdrew the permission meanwhile.
          notes.push(structuredClone(h.store.data[KEY_PENDING_DISPATCHES]));
          throw new AccessPointError("auth", "the permission to send mail to AI services was withdrawn in Thunderbird");
        });
        throw new Error("not reached");
      }
      notes.push(structuredClone(h.store.data[KEY_PENDING_DISPATCHES]));
      await sendThrough(guard);
      return 0.2;
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(notes).toEqual([[expect.objectContaining({ service: "a", test: false })], []]);
    expect(h.log()).toMatchObject([{ outcome: "passed", accessPoint: "B", sentTo: ["B"], sentToIds: ["b"] }]);
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
  });

  it("names every service by its id, so that two services of one name stay apart", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "OpenAI" }), accessPoint({ id: "b", name: "OpenAI" })];
    askingAi(h, failsFirst);
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ outcome: "passed", accessPoint: "OpenAI", sentTo: ["OpenAI", "OpenAI"], sentToIds: ["a", "b"] }]);
  });

  it("keeps a service that failed after it got the mail when a later one answers, also for a test of selected messages", async () => {
    const h = await ready();
    const sent = askingAi(h, (point) => (point.id === "a" ? Promise.reject(new AccessPointError("transient", "HTTP 500")) : 0.97));
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 1, failed: 0 });
    expect(sent).toEqual(["a", "b"]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "spam", accessPoint: "B", sentTo: ["A", "B"], sentToIds: ["a", "b"] }]);
  });

  it("records nothing for a test whose request never left, and nothing for a service that was never asked", async () => {
    const h = await ready();
    // A local failure before the request: nothing was sent.
    h.ai.score = async () => {
      throw new AccessPointError("auth", "the host is not allowed");
    };
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(h.log()[0]?.sentTo).toBeUndefined();
    expect(h.log()[0]?.sentToIds).toBeUndefined();
  });

  it("keeps on record where the mail went when the decision is not made afterwards, and leaves the message for the next check", async () => {
    const h = await ready();
    askingAi(h, (point) => {
      // While the first service works on the mail, the user switches protection off.
      h.state.settings.protection = false;
      return failsFirst(point);
    });
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", subject: "Offer", date: arrived(h) });
    await h.engine.tick();
    const copy = await processedId(msg);
    expect(h.log()).toEqual([
      {
        time: expect.any(Number),
        accountId: "account1",
        account: "Work",
        sender: "x@unknown.example",
        via: "",
        subject: "Offer",
        outcome: "no-verdict",
        action: "none",
        score: null,
        accessPoint: "",
        reason: REASON_UNDECIDED,
        detail: "",
        observed: false,
        test: false,
        messageId: msg.headerMessageId,
        sentTo: ["A"],
        sentToIds: ["a"],
        copy,
        folder: INBOX1,
      },
    ]);
    // Nothing was decided: the message is open for the next check, and the day counts no decision.
    expect(h.state.isProcessed("in", copy)).toBe(false);
    expect(summarizeDay(h.log(), 0)).toEqual({ checked: 0, junk: 0, scored: 0 });
  });

  it("logs nothing when the decision is not made before any mail went out", async () => {
    const h = await ready();
    askingAi(h, () => 0.2);
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      h.state.settings.protection = false;
      return body(id);
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()).toEqual([]);
  });

  it("keeps on record where the mail went when the decision fails afterwards", async () => {
    const h = await ready();
    // The black list entry of the verdict cannot be stored.
    let answered = false;
    askingAi(h, () => {
      answered = true;
      return 0.97;
    });
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (answered && KEY_ENTRIES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    h.mail.put(INBOX1, {
      author: "x@unknown.example",
      date: arrived(h),
      headers: verified,
    });
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ outcome: "error", reason: "failed", detail: "disk full", sentTo: ["A"], sentToIds: ["a"] }]);
    // The entry that could not be stored is not in use either, and the message stays where it is.
    expect(h.state.entries.has(entryKey("domain", "unknown.example", "all"))).toBe(false);
    expect(h.mail.ids(INBOX1)).toHaveLength(1);
  });

  it("logs a verdict that put the sender on the black list as it was carried out, when the move is called off", async () => {
    const h = await ready();
    askingAi(h, () => 0.97);
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items && [...h.state.entries.values()].some((item) => item.source === "ai")) {
        // Protection is switched off while the black list entry of the verdict is being written.
        h.state.settings.protection = false;
      }
      await set(items);
    };
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h), headers: verified });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    // The Log names the entry, and Trust in its row takes it back.
    expect(h.log()).toMatchObject([{ outcome: "spam", action: "none", reason: "ai-above", detail: "x@unknown.example [all]", score: 0.97, accessPoint: "A", sentTo: ["A"], sentToIds: ["a"] }]);
    expect(h.state.isProcessed("in", await processedId(msg))).toBe(true);
  });

  it("keeps on record where the mail of a test went when the test fails afterwards", async () => {
    const h = await ready();
    askingAi(h, failsFirst);
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ACCESS_POINTS in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await expect(h.engine.scoreSelected([msg])).rejects.toThrow("disk full");
    expect(h.log()).toMatchObject([{ test: true, outcome: "error", reason: "failed", detail: "disk full", sentTo: ["A", "B"], sentToIds: ["a", "b"] }]);
  });

  it("loads entries logged before the ids were kept, and refuses ids that do not match the names", () => {
    const entry: LogEntry = {
      time: 1,
      accountId: "account1",
      account: "Work",
      sender: "x@unknown.example",
      via: "",
      subject: "Offer",
      outcome: "passed",
      action: "none",
      score: 0.2,
      accessPoint: "A",
      reason: "ai-below",
      detail: "",
      observed: false,
      test: false,
      messageId: "m1",
    };
    expect(() => validateLogEntry({ ...entry, sentTo: ["A"] }, "entry")).toThrow(ValidationError);
    expect(validateLogEntry({ ...entry, sentTo: ["A", "A"], sentToIds: ["a", "b"] }, "entry")).toEqual({ ...entry, sentTo: ["A", "A"], sentToIds: ["a", "b"] });
    expect(() => validateLogEntry({ ...entry, sentTo: ["A"], sentToIds: ["a", "b"] }, "entry")).toThrow(ValidationError);
    expect(() => validateLogEntry({ ...entry, sentToIds: ["a"] }, "entry")).toThrow(ValidationError);
  });
});

describe("the ceilings of an hour and of 24 hours", () => {
  /** Fills the ceiling up to `count` messages sent now. */
  function fill(h: Harness, count: number): void {
    for (let index = 0; index < count; index += 1) {
      h.state.ceiling.note(h.clock.now);
    }
  }

  it("counts a message once, when the first service gets its mail, whichever services get it", async () => {
    const h = await ready();
    askingAi(h, failsFirst);
    fill(h, SCORING_PER_HOUR - 2);
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ sentTo: ["A", "B"] }]);
    expect(h.state.ceiling.pausedUntil(h.clock.now)).toBeNull();
    fill(h, 1);
    expect(h.state.ceiling.pausedUntil(h.clock.now)).not.toBeNull();
  });

  it("does not count a message whose mail never left", async () => {
    const h = await ready();
    h.ai.score = async () => {
      throw new AccessPointError("auth", "the host is not allowed");
    };
    fill(h, SCORING_PER_HOUR - 1);
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "ai-failed" }]);
    expect(h.state.ceiling.pausedUntil(h.clock.now)).toBeNull();
  });

  it("never lets messages that are decided at the same moment exceed the ceiling: each takes its place before its request", async () => {
    for (const [limit, reason] of [[SCORING_PER_HOUR, REASONS.aiLimit], [SCORING_PER_DAY, REASONS.aiLimitDay]] as const) {
      const h = await harness({}, 4);
      h.protect();
      h.clock.now += HOUR;
      h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
      h.clock.now -= limit === SCORING_PER_DAY ? 2 * HOUR : 0;
      fill(h, limit - 2);
      h.clock.now += limit === SCORING_PER_DAY ? 2 * HOUR : 0;
      // No service answers before all four messages got as far as they can.
      const sent: string[] = [];
      const open: (() => void)[] = [];
      h.ai.score = async (point: AccessPoint, _prompt: string, _payload: string, guard?: SendGuard) => {
        await sendThrough(guard);
        sent.push(point.id);
        await new Promise<void>((resolve) => open.push(resolve));
        return 0.2;
      };
      const mail = [0, 1, 2, 3].map((index) => h.mail.put(INBOX1, { author: `x${index}@unknown${index}.example`, date: arrived(h) }));
      // All four are found below the ceiling before the first of them takes a place.
      const body = h.mail.bodyText.bind(h.mail);
      const reading: (() => void)[] = [];
      h.mail.bodyText = async (id) => {
        await new Promise<void>((resolve) => {
          reading.push(resolve);
          if (reading.length === 4) {
            reading.forEach((go) => go());
          }
        });
        return body(id);
      };
      const check = h.engine.handleNewMail(INBOX1, (async function* () {
        yield mail;
      })());
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(sent, reason).toEqual(["a", "a"]);
      open.splice(0).forEach((resolve) => resolve());
      await check;
      expect(sent).toHaveLength(2);
      const log = h.log();
      expect(log.filter((entry) => entry.outcome === "passed")).toHaveLength(2);
      // The others are over the limit, as when it was reached before: said so, and nothing of them went anywhere.
      const over = log.filter((entry) => entry.outcome === "no-verdict");
      expect(over.map((entry) => [entry.reason, entry.sentTo])).toEqual([[reason, undefined], [reason, undefined]]);
      expect(h.store.data[KEY_SCORING_LEDGER]).toHaveLength(limit);
      expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
    }
  });

  it("gives the place back when the request does not go after all, in storage too, and takes one again for the next service", async () => {
    const h = await ready();
    const ledgers: number[] = [];
    h.ai.score = async (point: AccessPoint, _prompt: string, _payload: string, guard?: SendGuard) => {
      if (guard === undefined) {
        return 0.2; // the built-in sample of a probe
      }
      ledgers.push((h.store.data[KEY_SCORING_LEDGER] as number[] | undefined)?.length ?? 0);
      await guard.beforeSend(async () => {
        ledgers.push((h.store.data[KEY_SCORING_LEDGER] as number[]).length);
        if (point.id === "a") {
          throw new AccessPointError("auth", "the host is not allowed");
        }
      });
      return 0.2;
    };
    fill(h, SCORING_PER_HOUR - 1);
    await h.state.reserveDispatch({ accountId: "account1", account: "Work", copy: "account1 =abc", service: "a", name: "A", time: h.clock.now, test: true }, false, h.clock.now);
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    // The last place: taken by the request to A, given back, and taken again by the one to B, which went.
    expect(ledgers).toEqual([0, SCORING_PER_HOUR, SCORING_PER_HOUR - 1, SCORING_PER_HOUR]);
    expect(h.log()).toMatchObject([{ outcome: "passed", sentToIds: ["b"] }]);
    expect((await reload(h.store, h.clock.now)).ceiling.pausedUntil(h.clock.now)).not.toBeNull();
  });

  it.each([false, true])("gives the place back when the sign-in is renewed by another request before the mail leaves, never once it was sent (%s)", async (sentBefore) => {
    const h = await ready();
    const auth = { clientId: "c", subject: "s", email: "e@example.com", idToken: "i", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: h.clock.now + DAY, earliestRefreshAt: h.clock.now + DAY, scopes: [] };
    const plan = accessPoint({ id: "plan", type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "m", auth });
    h.state.accessPoints = [plan];
    /** The ledger and the notes of requests right after the reservation at which another message renews the sign-in. */
    let reserved: number[] | null = null;
    const stored = () => [KEY_SCORING_LEDGER, KEY_PENDING_DISPATCHES].map((key) => ((h.store.data[key] as unknown[] | undefined) ?? []).length);
    const posts = (): number => http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL).length;
    const http = fakeFetch({
      [TOKEN_URL]: () => jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }),
      [CHATGPT_RESPONSES_URL]: () => jsonResponse({ detail: "token expired" }, 401),
    });
    const ai = createAi({
      fetch: http.fetch,
      askClaude: async () => undefined,
      now: () => h.clock.now,
      answerSeconds: () => 15,
      persist: () => h.state.saveAccessPoints(),
      hasHostPermission: async () => true,
      destinationApproved: () => true,
      maySendMail: async () => {
        // Asked once more after each reservation: for the first request, or for the resend after its 401.
        if (reserved === null && stored()[1] === 1 && posts() === (sentBefore ? 1 : 0) && (!sentBefore || plan.auth?.accessToken === "access-2")) {
          reserved = stored();
          plan.auth = { ...(plan.auth as NonNullable<AccessPoint["auth"]>), accessToken: "access-3" };
        }
        return true;
      },
    });
    h.ai.score = (...args) => ai.score(...args);
    h.mail.put(INBOX1, { author: "mike@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(reserved).toEqual([1, 1]);
    expect(posts()).toBe(sentBefore ? 1 : 0);
    expect(h.state.ceiling.pause(h.clock.now)).toBeNull();
    expect(stored()[0]).toBe(sentBefore ? 1 : 0);
    if (!sentBefore) {
      // Nothing says that it was sent, and the next try takes one place.
      expect([stored()[1], h.log()]).toEqual([0, []]);
    }
  });

  it("gives the place back when the reservation cannot be stored", async () => {
    const h = await ready();
    fill(h, SCORING_PER_HOUR - 1);
    const dispatch = { accountId: "account1", account: "Work", copy: "account1 =abc", service: "a", name: "A", time: h.clock.now, test: false };
    const set = h.store.set.bind(h.store);
    h.store.set = async () => Promise.reject(new Error("disk full"));
    await expect(h.state.reserveDispatch(dispatch, true, h.clock.now)).rejects.toThrow("disk full");
    h.store.set = set;
    expect(h.state.ceiling.pausedUntil(h.clock.now)).toBeNull();
    await h.state.reserveDispatch(dispatch, true, h.clock.now);
    // One more than the ceiling allows takes nothing and is not noted. A test of selected messages is never counted.
    const next = { ...dispatch, copy: "account1 =def" };
    await expect(h.state.reserveDispatch(next, true, h.clock.now)).rejects.toMatchObject({ name: "ScoringPaused", pause: { limit: "hour" } });
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([dispatch]);
    await h.state.reserveDispatch({ ...next, test: true }, false, h.clock.now);
    expect(h.store.data[KEY_SCORING_LEDGER]).toHaveLength(SCORING_PER_HOUR);
  });

  it("keeps its own ledger of times, so that neither an unload nor clearing the log starts the count anew", async () => {
    const h = await ready();
    askingAi(h, () => 0.2);
    h.clock.now -= 20 * 60 * 1000;
    fill(h, SCORING_PER_HOUR - 1);
    h.clock.now += 20 * 60 * 1000;
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ outcome: "passed", sentTo: ["A"] }]);
    const pausedUntil = h.clock.now - 20 * 60 * 1000 + HOUR;
    expect(h.state.ceiling.pausedUntil(h.clock.now)).toBe(pausedUntil);
    await h.state.clearLog();
    // Times only, of the last 24 hours, at most as many as the ceiling of a day counts.
    const ledger = h.store.data[KEY_SCORING_LEDGER] as unknown[];
    expect(ledger).toHaveLength(SCORING_PER_HOUR);
    expect(ledger.every((time) => typeof time === "number")).toBe(true);
    const loaded = await reload(h.store, h.clock.now);
    expect(loaded.ceiling.pausedUntil(h.clock.now)).toBe(pausedUntil);
    expect(loaded.ceiling.pausedUntil(pausedUntil)).toBeNull();
  });

  it("reads a damaged ledger leniently and keeps no time from outside the last 24 hours", async () => {
    const h = await ready();
    const DAY = 24 * HOUR;
    // A time of two hours ago counts for the day only, one of more than a day ago and one ahead of the clock for nothing.
    h.store.data[KEY_SCORING_LEDGER] = [h.clock.now - 10, "x", null, h.clock.now - 2 * HOUR, h.clock.now - DAY - 1, h.clock.now + HOUR];
    const loaded = await reload(h.store, h.clock.now);
    for (let index = 0; index < SCORING_PER_HOUR - 2; index += 1) {
      loaded.ceiling.note(h.clock.now);
    }
    expect(loaded.ceiling.pausedUntil(h.clock.now)).toBeNull();
    loaded.ceiling.note(h.clock.now);
    expect(loaded.ceiling.pause(h.clock.now)).toEqual({ until: h.clock.now - 10 + HOUR, limit: "hour" });
    // An hour later only the day counts: 301 messages, far below its ceiling.
    expect(loaded.ceiling.pausedUntil(h.clock.now + HOUR)).toBeNull();
    for (let index = 0; index < SCORING_PER_DAY; index += 1) {
      loaded.ceiling.note(h.clock.now + HOUR + index);
    }
    // At most as many times as the ceiling of a day counts are kept.
    expect(loaded.ceiling.note(h.clock.now + HOUR + SCORING_PER_DAY)).toHaveLength(SCORING_PER_DAY);
  });
});

describe("a request is reserved, then checked again", () => {
  /** Makes `change` while the reservation of the first request is being stored. */
  function duringReservation(h: Harness, change: () => void): void {
    const set = h.store.set.bind(h.store);
    let done = false;
    h.store.set = async (items) => {
      if (!done && KEY_PENDING_DISPATCHES in items) {
        done = true;
        change();
      }
      await set(items);
    };
  }

  it("sends nothing when the sender, the account, the forwarding mailboxes or the service changed while it was reserved, and decides the message later", async () => {
    const cases: [string, (h: Harness) => void, Partial<LogEntry>][] = [
      ["trusted", (h) => h.state.addEntry({ list: "white", kind: "address", value: "x@unknown.example", scope: "all", source: "manual" }, 1), { outcome: "trusted" }],
      ["account", (h) => (h.state.settings.accountSwitches = withAccountAi(h.state.settings.accountSwitches, "account1", false)), { reason: "ai-off-account" }],
      ["edited", (h) => ((h.state.accessPoints[0] as AccessPoint).endpoint = "https://other.example/v1"), { outcome: "passed", sentToIds: ["a"] }],
      ["replaced", (h) => (h.state.accessPoints = h.state.accessPoints.map((point) => ({ ...point, apiKey: "another-key" }))), { outcome: "passed" }],
      ["off", (h) => (h.state.accessPoints = h.state.accessPoints.map((point) => ({ ...point, enabled: false }))), { reason: "no-ai" }],
      ["mailboxes", (h) => (h.state.settings = { ...h.state.settings, forwardingMailboxes: ["office@partner.example"] }), { outcome: "passed" }],
    ];
    for (const [name, change, later] of cases) {
      const h = await ready();
      h.state.accessPoints = [accessPoint({ id: "a", name: "A" })];
      const sent = askingAi(h, () => 0.2);
      duringReservation(h, () => change(h));
      h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      if (name !== "trusted") {
        expect(h.log(), name).toEqual([]);
        await h.engine.tick();
      }
      expect(h.log(), name).toMatchObject([later]);
      // Only a later request, made with what the service holds then, carries the mail.
      expect(sent, name).toEqual(["edited", "replaced", "mailboxes"].includes(name) ? ["a"] : []);
      expect(h.store.data[KEY_PENDING_DISPATCHES], name).toEqual([]);
    }
  });

  it("sends nothing to a route the user no longer agreed to, nor a forward the user keeps away meanwhile", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" })];
    let agreed = true;
    const engine = new Engine({ state: h.state, mail: h.mail, ai: h.ai, routeApproved: () => agreed, exclusion: async () => null, now: () => h.clock.now });
    const sent = askingAi(h, () => 0.2);
    duringReservation(h, () => {
      agreed = false;
    });
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await engine.tick();
    expect(sent).toEqual([]);
    expect(h.log()).toEqual([]);

    h.state.settings.forwardingMailboxes = ["office@partner.example"];
    h.state.refreshDerived();
    agreed = true;
    duringReservation(h, () => {
      h.state.settings.forwardUnresolved = "never";
    });
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: "No header block here." });
    await engine.tick();
    expect(sent).toEqual(["a"]);
    await engine.tick();
    expect(sent).toEqual(["a"]);
    expect(h.log()).toMatchObject([{ outcome: "passed", sender: "x@unknown.example" }, { reason: "forward-unresolved", via: "office@partner.example" }]);
  });

  it("sends nothing to a service that another request put on hold or let cool down while it was reserved, and the next check asks the next one", async () => {
    const holds: [string, (point: AccessPoint, now: number) => void][] = [
      ["hold", (point) => (point.needsAttention = true)],
      ["cool-down", (point, now) => (point.cooldownUntil = now + 60_000)],
    ];
    for (const [name, hold] of holds) {
      const h = await ready();
      const sent = askingAi(h, () => 0.2);
      // An overlapping request (a test of selected messages, the Test button) holds the first service meanwhile.
      duringReservation(h, () => hold(h.state.accessPoints[0] as AccessPoint, h.clock.now));
      h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      expect(sent, name).toEqual([]);
      expect(h.log(), name).toEqual([]);
      expect(h.store.data[KEY_PENDING_DISPATCHES], name).toEqual([]);
      await h.engine.tick();
      expect(sent, name).toEqual(["b"]);
      expect(h.log(), name).toMatchObject([{ outcome: "passed", accessPoint: "B", sentToIds: ["b"] }]);
    }
  });

  it("reserves nothing for a service held before its request was reserved, also in a test of selected messages", async () => {
    const h = await ready();
    const sent: string[] = [];
    h.ai.score = async (point: AccessPoint, _prompt: string, _payload: string, guard?: SendGuard) => {
      if (point.id === "a") {
        // Held by another request while this one was prepared, before it was reserved.
        point.needsAttention = true;
      }
      await sendThrough(guard);
      sent.push(point.id);
      return 0.2;
    };
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    const writes = h.store.writes;
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason: REASON_UNDECIDED }]);
    // The only write is the log entry: no note of a request and no time in the ledger.
    expect(h.store.writes).toBe(writes + 1);
    expect(h.store.data[KEY_PENDING_DISPATCHES] ?? []).toEqual([]);
    expect(h.store.data[KEY_SCORING_LEDGER] ?? []).toEqual([]);
  });

  it("sends nothing when the reservation cannot be stored, and tries the message again with the next check", async () => {
    const h = await ready();
    const sent = askingAi(h, () => 0.2);
    const set = h.store.set.bind(h.store);
    let failing = true;
    h.store.set = async (items) => {
      if (failing && KEY_PENDING_DISPATCHES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.log()).toEqual([]);
    failing = false;
    await h.engine.tick();
    expect(sent).toEqual(["a"]);
  });
});

describe("the record of a request before it goes", () => {
  it("notes the copy, the service and the time before the request, with nothing of the message, and settles it with the decision", async () => {
    const h = await ready();
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h), subject: "Private matter" });
    let noted: unknown = null;
    askingAi(h, () => {
      noted = structuredClone(h.store.data[KEY_PENDING_DISPATCHES]);
      return 0.2;
    });
    await h.engine.tick();
    expect(noted).toEqual([{ accountId: "account1", account: "Work", copy: await processedId(msg), service: "a", name: "A", time: h.clock.now, test: false }]);
    expect(JSON.stringify(noted)).not.toContain("Private matter");
    expect(JSON.stringify(noted)).not.toContain("x@unknown.example");
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "passed", sentTo: ["A"] }]);
  });

  it("shows a request that went before Block Spam stopped as not confirmed, without any text of the message, and decides the message again", async () => {
    const h = await ready();
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h), subject: "Private matter" });
    let interrupted: Record<string, unknown> = {};
    askingAi(h, (point) => {
      if (point.id === "a") {
        throw new AccessPointError("transient", "HTTP 500");
      }
      // Thunderbird closes while the second service has the mail: storage stays as it is now.
      interrupted = structuredClone(h.store.data);
      return 0.2;
    });
    await h.engine.tick();
    const store = new MemoryStore();
    store.data = interrupted;
    const restarted = await reload(store);
    const entries = (store.data[logChunkKey(0)] ?? []) as LogEntry[];
    expect(entries).toEqual([
      {
        time: h.clock.now,
        accountId: "account1",
        account: "Work",
        sender: "",
        via: "",
        subject: "",
        outcome: "no-verdict",
        action: "none",
        score: null,
        accessPoint: "",
        reason: REASON_UNCONFIRMED,
        detail: "",
        observed: false,
        test: false,
        messageId: "",
        copy: expect.stringMatching(/^account1 =/),
        sentTo: ["A", "B"],
        sentToIds: ["a", "b"],
      },
    ]);
    expect(store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
    // Not a decision about new mail, and the message is not recorded as handled.
    expect(summarizeDay(entries, 0).checked).toBe(0);
    expect(restarted.isProcessed("in", entries[0]?.copy ?? "")).toBe(false);
    // Loaded again, it is logged once.
    await reload(store);
    expect(store.data[logChunkKey(0)]).toHaveLength(1);
  });

  it("forgets the note of a request that was reserved and then called off", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" })];
    const sent = askingAi(h, () => 0.2);
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_PENDING_DISPATCHES in items && h.state.settings.protection) {
        h.state.settings.protection = false;
      }
      await set(items);
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.log()).toEqual([]);
    expect(h.store.data[KEY_PENDING_DISPATCHES]).toEqual([]);
    expect(Object.keys(h.store.data).filter((key) => key.startsWith("log:"))).toEqual([]);
  });
});
