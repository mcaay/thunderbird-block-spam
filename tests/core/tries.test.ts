// The tries and waits of messages that are not decided yet hold across unloads of the background page: each check
// loads the state from storage, as an event page that Thunderbird unloaded between two checks does.

import { describe, expect, it } from "vitest";
import { Engine } from "../../src/core/engine";
import { KEY_TRIES } from "../../src/core/keys";
import { processedId } from "../../src/core/processed";
import { REASON_SENT_UNREADABLE } from "../../src/core/reasons";
import { MessageTries, TRIES_IDLE_MS, TRIES_KEEP_DAYS, TRIES_LIMIT, UNREADABLE_WAITS_MS } from "../../src/core/recent";
import type { LogEntry } from "../../src/core/types";
import { reload } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, INBOX2, SENT1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;

/** Protection on, one service, and all of it stored, so that a state loaded from storage finds it. */
async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  await h.state.saveSettings();
  await h.state.saveAccessPoints();
  return h;
}

/**
 * The background page as it is at the next check after Thunderbird unloaded it: the state loaded from what was stored
 * (the project's reload helper) and a new engine, with nothing kept in memory.
 */
async function unloaded(h: Harness): Promise<Harness> {
  const state = await reload(h.store, h.clock.now);
  const engine = new Engine({ state, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, othersThere: () => false, now: () => h.clock.now, warn: (message) => h.warnings.push(message) });
  return { ...h, state, engine };
}

/** One check, five minutes after the one before it; `unload`: by a background page that was unloaded in between. */
async function check(h: Harness, unload: boolean): Promise<Harness> {
  h.clock.now += 5 * MINUTE;
  const next = unload ? await unloaded(h) : h;
  await next.engine.tick();
  return next;
}

/** The checks of a message that cannot be read, each when its next try is due, up to its last try but one. */
async function untilLastTry(h: Harness, unload: boolean): Promise<Harness> {
  let next = await check(h, unload);
  for (const wait of UNREADABLE_WAITS_MS.slice(0, -1)) {
    next.clock.now += wait - 5 * MINUTE;
    next = await check(next, unload);
  }
  return next;
}

/** The check of its last try, once the last wait is over. */
async function atLastTry(h: Harness, unload: boolean): Promise<Harness> {
  h.clock.now += (UNREADABLE_WAITS_MS.at(-1) ?? 0) - 5 * MINUTE;
  return check(h, unload);
}

const arrived = (h: Harness): number => h.clock.now - MINUTE;
const stored = (h: Harness): unknown[] => (h.store.data[KEY_TRIES] ?? []) as unknown[];

describe.each([
  ["with the background page kept between the checks", false],
  ["with the background page unloaded between the checks", true],
])("a message that waits, %s", (_name, unload) => {
  it("scores a reply whose original message is not found at its third check, and not before", async () => {
    let h = await ready();
    const reply = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<never-sent@outreach.example>"], references: ["<older@outreach.example>"] } });
    h = await check(h, unload);
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
    // The count is stored by the identity of the message: no sender and no subject.
    expect(stored(h)).toEqual([[await processedId(reply), h.clock.now, { "reply-wait": 2 }]]);
    expect(JSON.stringify(stored(h))).not.toContain("outreach");
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", outcome: "passed", reason: "ai-below" }]);
    // Decided: what was counted for it went with its decision.
    expect(stored(h)).toEqual([]);
    // Recorded as handled: no later check asks again.
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(1);
  });

  it("does not wait again when the decision of a reply is put off after its wait", async () => {
    let h = await ready();
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<never-sent@outreach.example>"] } });
    h = await check(h, unload);
    h = await check(h, unload);
    // At the third check the text cannot be read: the decision waits for it, and no longer for the original message.
    h.mail.failBody = true;
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    h.mail.failBody = false;
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", reason: "ai-below" }]);
    expect(stored(h)).toEqual([]);
  });

  it("scores a message whose text cannot be read at its last try, about a day later, without its text", async () => {
    let h = await ready();
    h.ai.replies["*"] = 0.97;
    h.mail.failBody = true;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), body: "The text that cannot be read" });
    h = await untilLastTry(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
    // Counted across the unloads, by the identity of the message, with the time of its last try.
    expect(stored(h)).toEqual([[await processedId(msg), h.clock.now, { unreadable: UNREADABLE_WAITS_MS.length }]]);
    h = await atLastTry(h, unload);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.payload).not.toContain("The text that cannot be read");
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", outcome: "spam", action: "junk", reason: "ai-text-unread" }]);
    expect(stored(h)).toEqual([]);
  });

  it("leaves a message whose encryption cannot be told where it is at its last try, not sent", async () => {
    let h = await ready();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), structure: "unreadable" });
    h = await untilLastTry(h, unload);
    expect(h.log()).toEqual([]);
    h = await atLastTry(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", outcome: "no-verdict", action: "none", reason: "unreadable" }]);
  });

  it("with replies kept from AI services, says at the third check that a reply could not be checked", async () => {
    let h = await ready();
    h.state.settings.neverSendReplies = true;
    await h.state.saveSettings();
    h.mail.findByMessageId = () => {
      throw new Error("lookup failed");
    };
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": ["<unknown@mycompany.example>"] } });
    h = await check(h, unload);
    h = await check(h, unload);
    expect(h.log()).toEqual([]);
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ sender: "eve@other.example", outcome: "no-verdict", action: "none", reason: "reply-unchecked" }]);
  });

  it("still knows that a reply answers the user's own message when a later lookup fails", async () => {
    let h = await ready();
    h.state.settings.neverSendReplies = true;
    await h.state.saveSettings();
    // A recipient of the user's message cannot be read, so the decision waits, and then the lookup fails.
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["Anna <broken-anna@client.example>"], date: h.clock.now - 2 * DAY });
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => {
      if (raw.includes("broken")) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    h = await check(h, unload);
    expect(h.log()).toEqual([]);
    h.mail.findByMessageId = () => {
      throw new Error("lookup failed");
    };
    h = await check(h, unload);
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ sender: "eve@other.example", outcome: "no-verdict", action: "none", reason: "reply-to-own" }]);
  });

  it("records a sent message whose recipients cannot be read at the third watch, and lets the account's mail go", async () => {
    let h = await ready();
    await h.engine.tick();
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => {
      if (raw.includes("broken")) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    const sent = h.mail.put(SENT1, { recipients: ["Anna <broken-anna@client.example>"], subject: "Offer", date: h.clock.now + MINUTE });
    h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now + 2 * MINUTE });
    h = await check(h, unload);
    h = await check(h, unload);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
    expect(stored(h)).toEqual([[await processedId(sent), h.clock.now, { sent: 2 }]]);
    h = await check(h, unload);
    expect(h.log()).toMatchObject([
      { outcome: "error", reason: REASON_SENT_UNREADABLE, subject: "Offer" },
      { sender: "anna@client.example", outcome: "passed" },
    ]);
    expect(stored(h)).toEqual([]);
  });
});

describe("the stored record of tries", () => {
  it("counts per message and kind, starts over after the last try, and is stored only when it changed", () => {
    const tries = new MessageTries();
    expect(tries.changes(1)).toBeNull();
    expect(tries.last("a1 =aa", "unreadable", 3, 1)).toBe(false);
    expect(tries.last("a1 =aa", "reply-wait", 3, 2)).toBe(false);
    expect(tries.last("a1 =aa", "unreadable", 3, 3)).toBe(false);
    expect(tries.last("a1 =bb", "unreadable", 3, 4)).toBe(false);
    expect(tries.changes(5)).toEqual([
      ["a1 =aa", 3, { unreadable: 2, "reply-wait": 1 }],
      ["a1 =bb", 4, { unreadable: 1 }],
    ]);
    expect(tries.changes(5)).toBeNull();
    expect(tries.last("a1 =aa", "unreadable", 3, 6)).toBe(true);
    expect(tries.last("a1 =aa", "unreadable", 3, 7)).toBe(false);
    // A write that failed is carried by the next one.
    tries.changes(8);
    tries.unsaved();
    expect(tries.changes(8)).toEqual([
      ["a1 =bb", 4, { unreadable: 1 }],
      ["a1 =aa", 7, { "reply-wait": 1, unreadable: 1 }],
    ]);
  });

  it("forgets what was counted for a decided message, and keeps that it answers the user's own", () => {
    const tries = new MessageTries();
    tries.last("a1 =aa", "reply-wait", 3, 1);
    tries.mark("a1 =aa", "awaited", 1);
    tries.mark("a1 =aa", "own", 1);
    tries.last("a1 =aa", "sent", 3, 1);
    tries.forget("a1 =aa", ["unreadable", "reply-incomplete", "reply-check", "reply-wait", "awaited"]);
    expect(tries.marked("a1 =aa", "awaited")).toBe(false);
    expect(tries.marked("a1 =aa", "own")).toBe(true);
    expect(tries.changes(2)).toEqual([["a1 =aa", 1, { own: 1, sent: 1 }]]);
    tries.forget("a1 =aa", ["sent", "own"]);
    expect(tries.changes(2)).toEqual([]);
  });

  it("keeps at most its limit of messages: one that no check touched for an hour gives way, and none is older than its days", () => {
    const tries = new MessageTries();
    for (let index = 0; index < TRIES_LIMIT; index += 1) {
      tries.last(`a1 =${index}`, "unreadable", 3, 1000 + index);
    }
    // Full of messages that checks still touch: a new one is not taken in, and nothing counted is lost.
    expect(tries.last("a1 =new", "unreadable", 3, 5000)).toBe(false);
    tries.mark("a1 =new", "own", 5000);
    expect(tries.marked("a1 =new", "own")).toBe(false);
    expect((tries.changes(5001) ?? []).map(([id]) => id)).not.toContain("a1 =new");
    // The first one is touched again, so the second one is the one touched longest ago; an hour later it gives way.
    tries.last("a1 =0", "unreadable", 3, 6000);
    const later = 1001 + TRIES_IDLE_MS;
    expect(tries.last("a1 =new", "unreadable", 3, later)).toBe(false);
    const kept = (tries.changes(later) ?? []).map(([id]) => id);
    expect(kept).toHaveLength(TRIES_LIMIT);
    expect(kept).not.toContain("a1 =1");
    expect(kept).toContain("a1 =0");
    expect(kept.at(-1)).toBe("a1 =new");

    const old = new MessageTries();
    old.last("a1 =old", "unreadable", 3, 0);
    old.last("a1 =fresh", "unreadable", 3, 2 * DAY);
    expect(old.changes(TRIES_KEEP_DAYS * DAY + DAY)).toEqual([["a1 =fresh", 2 * DAY, { unreadable: 1 }]]);
  });

  it("lets every message get to its last try when more wait than it keeps: those it cannot take in wait for room", () => {
    const tries = new MessageTries();
    const ids = Array.from({ length: TRIES_LIMIT + 500 }, (_item, index) => `a1 =${index}`);
    const decided = new Set<string>();
    // One check every five minutes: each message that is not decided yet is tried once, and one at its last try is
    // decided, which drops what was counted for it.
    for (let check = 1; check <= 6; check += 1) {
      const now = check * 5 * 60 * 1000;
      for (const id of ids.filter((item) => !decided.has(item))) {
        if (tries.last(id, "reply-wait", 3, now)) {
          decided.add(id);
          tries.forget(id, ["reply-wait"]);
        }
      }
      if (check === 3) {
        expect(decided.size).toBe(TRIES_LIMIT);
      }
    }
    expect(decided.size).toBe(ids.length);
    expect(tries.changes(7 * 5 * 60 * 1000)).toEqual([]);
  });

  it("reads what is stored leniently: what is no record, or too old, is left out", () => {
    const tries = new MessageTries();
    const now = 40 * DAY;
    tries.load(
      [
        ["a1 =ok", now - DAY, { unreadable: 2, own: 1, other: 5 }],
        ["a1 =old", now - (TRIES_KEEP_DAYS + 1) * DAY, { unreadable: 2 }],
        ["a1 =bad", now, { unreadable: "2" }],
        ["a1 =none", now, {}],
        "text",
        [1, 2, 3],
        null,
      ],
      now,
    );
    expect(tries.changes(now)).toBeNull();
    expect(tries.last("a1 =ok", "unreadable", 3, now)).toBe(true);
    expect(tries.marked("a1 =ok", "own")).toBe(true);
    expect(tries.changes(now)).toEqual([["a1 =ok", now, { own: 1 }]]);
    const empty = new MessageTries();
    empty.load({ not: "a list" }, now);
    expect(empty.changes(now)).toBeNull();
  });

  it("loads with the state, and a message another account holds is counted by itself", async () => {
    let h = await ready();
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<a@outreach.example>"] } });
    h.mail.put(INBOX2, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<a@outreach.example>"] } });
    h = await check(h, true);
    expect(stored(h)).toHaveLength(2);
    const state = await reload(h.store, h.clock.now);
    expect(state.tries.changes(h.clock.now)).toBeNull();
    h = await check(h, true);
    h = await check(h, true);
    expect(h.ai.calls).toHaveLength(2);
    expect((h.log() as LogEntry[]).map((entry) => entry.accountId).sort()).toEqual(["account1", "account2"]);
  });
});
