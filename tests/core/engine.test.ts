import { describe, expect, it } from "vitest";
import { AccessPointError, onToolHold } from "../../src/core/chain";
import { monitoredSince, NEWEST_COUNT, receivedTime, WINDOW_MS } from "../../src/core/engine";
import { SENT_HEADERS_MS } from "../../src/core/learning";
import { DIAGNOSTICS, parseDiagnostic } from "../../src/core/diagnostics";
import type { ScanProgress } from "../../src/core/engine";
import { withAccountAi } from "../../src/core/folders";
import { KEY_ENTRIES, KEY_META } from "../../src/core/keys";
import { parseSender } from "../../src/core/address";
import { targetDigest } from "../../src/core/learning";
import { logEntry } from "../../src/core/log";
import { REASON_SENT_UNREADABLE } from "../../src/core/reasons";
import { entryKey } from "../../src/core/lists";
import type { SendGuard } from "../../src/core/ports";
import { ReadTimedOut, SendCancelled } from "../../src/core/ports";
import { legacyProcessedId, processedId } from "../../src/core/processed";
import { Engine } from "../../src/core/engine";
import { NOT_SPAM_SAMPLE_PAYLOAD, SAMPLE_PAYLOAD } from "../../src/core/payload";
import { message, reload } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, INBOX2, JUNK1, JUNK2, lastTry, quota, SCREEN1, SENT1, SENT2, sendThrough, unauthorized } from "../helpers/harness";
import { UNREADABLE_WAITS_MS } from "../../src/core/recent";
import type { Harness } from "../helpers/harness";
import type { AccessPoint, FolderRef, LogEntry, OutputCap } from "../../src/core/types";
import { fittingAction, secondAction } from "../../src/core/logAction";

const MINUTE = 60 * 1000;

async function pages<T>(items: T[]): Promise<AsyncIterable<T[]>> {
  return (async function* () {
    yield items;
  })();
}

describe("tick", () => {
  it("adds identity entries, records the tick and runs whether protection is on or off", async () => {
    const h = await harness();
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({ list: "white", source: "identity" });
    expect(h.state.entries.get(entryKey("address", "me@gmail.com", "all"))).toMatchObject({ list: "white", source: "identity" });
    expect(h.state.lastTick).toBe(h.clock.now);
    expect((await reload(h.store)).lastTick).toBe(h.clock.now);
  });

  it("does not handle incoming mail while protection is off", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.log()).toEqual([]);
  });

  it("never handles mail dated before protection was switched on", async () => {
    const h = await harness();
    await h.engine.tick();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const before = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now - HOUR });
    h.clock.now += HOUR;
    h.protect();
    const after = h.mail.put(INBOX1, { author: "b@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([before.id]);
    expect(h.mail.ids(JUNK1)).toEqual([after.id]);
  });

  it("leaves the mail of an account alone whose protection is switched off", async () => {
    const h = await harness();
    await h.engine.tick();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.clock.now += HOUR;
    h.protect();
    h.state.settings.accountSwitches = [{ accountId: "account2", on: false, at: h.clock.now }];
    const first = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    const second = h.mail.put(INBOX2, { author: "b@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([first.id]);
    expect(h.mail.ids(INBOX2)).toEqual([second.id]);
    // The new mail event is not acted on either.
    const third = h.mail.put(INBOX2, { author: "c@blocked.example", date: h.clock.now + MINUTE });
    await h.engine.handleNewMail(INBOX2, await pages([third]));
    expect(h.mail.ids(INBOX2)).toEqual([second.id, third.id]);
    expect(h.log()).toHaveLength(1);
  });

  it("never handles mail that arrived in an account before it was switched on again", async () => {
    const h = await harness();
    await h.engine.tick();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.clock.now += HOUR;
    h.protect();
    h.state.settings.accountSwitches = [{ accountId: "account2", on: false, at: h.clock.now }];
    const during = h.mail.put(INBOX2, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 10 * MINUTE;
    h.state.settings.accountSwitches = [{ accountId: "account2", on: true, at: h.clock.now }];
    const after = h.mail.put(INBOX2, { author: "b@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX2)).toEqual([during.id]);
    expect(h.mail.ids(JUNK2)).toEqual([after.id]);
    // The new mail event for the older message changes nothing: it is dated before the account was switched on again.
    await h.engine.handleNewMail(INBOX2, await pages([during]));
    expect(h.mail.ids(INBOX2)).toEqual([during.id]);
  });

  it("handles mail from the very second protection was switched on", async () => {
    const h = await harness();
    await h.engine.tick();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.clock.now += HOUR;
    h.protect();
    // Mail dates have whole seconds; protection was switched on 400 ms into this one.
    const second = Math.floor(h.clock.now / 1000) * 1000;
    h.state.settings.protectionOnAt = second + 400;
    const before = h.mail.put(INBOX1, { author: "a@blocked.example", date: second - 1000 });
    const same = h.mail.put(INBOX1, { author: "b@blocked.example", date: second });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([before.id]);
    expect(h.mail.ids(JUNK1)).toEqual([same.id]);
  });

  it("is idempotent: a message is handled once", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toHaveLength(1);
  });

  it("catches up after downtime, 48 hours back from the previous tick", async () => {
    const h = await harness();
    h.protect();
    h.state.settings.protectionOnAt = h.clock.now - 10 * DAY;
    await h.engine.tick();
    const lastTick = h.clock.now;
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    // Thunderbird was closed for five days. Mail arrived meanwhile and was read on a phone.
    const during = h.mail.put(INBOX1, { author: "a@blocked.example", date: lastTick + 2 * DAY });
    const lateArrival = h.mail.put(INBOX1, { author: "b@blocked.example", date: lastTick - WINDOW_MS + HOUR });
    const tooOld = h.mail.put(INBOX1, { author: "c@blocked.example", date: lastTick - WINDOW_MS - HOUR });
    h.clock.now = lastTick + 5 * DAY;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1).sort()).toEqual([during.id, lateArrival.id].sort());
    expect(h.mail.ids(INBOX1)).toEqual([tooOld.id]);
  });

  it("judges a message that reuses the Message-ID of one already handled, and a copy only once", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const projects = h.mail.addFolder({ accountId: "account1", path: "/Projects" });
    h.state.settings.monitoredFoldersAdded = [projects];
    const date = h.clock.now + MINUTE;
    h.mail.put(INBOX1, { author: "a@one.example", headerMessageId: "reused@x", date });
    const spam = h.mail.put(INBOX1, { author: "spam@blocked.example", headerMessageId: "reused@x", date: date + 1 });
    // A copy rule put the first message into a second monitored folder as well.
    h.mail.put(projects, { author: "a@one.example", headerMessageId: "reused@x", date });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([spam.id]);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().map((entry) => entry.sender).sort()).toEqual(["a@one.example", "spam@blocked.example"]);
  });

  it("handles a message again after an interrupted run, because only finished messages are recorded", async () => {
    const h = await harness();
    h.protect();
    await h.state.saveSettings();
    h.state.accessPoints = [accessPoint()];
    h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    // The background page is unloaded while the AI is working: the score never arrives.
    const interrupted = new Engine({ state: h.state, mail: h.mail, ai: { score: () => new Promise(() => undefined) }, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now });
    void interrupted.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const restarted = await reload(h.store);
    restarted.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.2;
    const engine = new Engine({ state: restarted, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now });
    await engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    await engine.tick();
    expect(h.ai.calls).toHaveLength(1);
  });

  it("monitors the Inbox of every account and added folders only", async () => {
    const h = await harness();
    h.protect();
    const projects = h.mail.addFolder({ accountId: "account1", path: "/Projects" });
    const other = h.mail.addFolder({ accountId: "account1", path: "/Other" });
    h.state.settings.monitoredFoldersAdded = [projects];
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const date = h.clock.now + MINUTE;
    const a = h.mail.put(INBOX1, { author: "a@blocked.example", date });
    const b = h.mail.put(INBOX2, { author: "b@blocked.example", date });
    const c = h.mail.put(projects, { author: "c@blocked.example", date });
    const d = h.mail.put(other, { author: "d@blocked.example", date });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1).sort()).toEqual([a.id, c.id].sort());
    expect(h.mail.ids({ accountId: "account2", path: "/Junk" })).toEqual([b.id]);
    expect(h.mail.ids(other)).toEqual([d.id]);
  });

  it("leaves alone mail that was in a folder before it became a monitored folder: at a check, at the catch-up at start and on arrival", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.protect();
    await h.engine.tick();
    h.clock.now += 3 * HOUR;
    const added = h.clock.now;
    const received = (time: number) => ({ received: [`by mx.mycompany.example; ${new Date(time).toUTCString()}`] });
    const projects = h.mail.addFolder({ accountId: "account1", path: "/Projects" });
    // Mail that arrived in the folder an hour ago, while protection was on but the folder was not monitored yet.
    const before = h.mail.put(projects, { author: "a@blocked.example", date: h.clock.now - HOUR, headers: received(h.clock.now - HOUR) });
    const backdated = h.mail.put(projects, { author: "b@blocked.example", date: Date.UTC(2020, 0, 1), headers: received(h.clock.now - HOUR) });
    // The folder is added now: the state keeps the time (see monitoredSince).
    h.state.settings.monitoredFoldersAdded = [projects];
    (h.state as unknown as { monitoredSince: Record<string, number> }).monitoredSince = { "account1 /Projects": h.clock.now };
    const after = h.mail.put(projects, { author: "c@blocked.example", date: h.clock.now + MINUTE, headers: received(h.clock.now + MINUTE) });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(JUNK1)).toEqual([after.id]);
    expect(h.mail.ids(projects)).toEqual([before.id, backdated.id]);
    // Left alone, also on the next day and by the event of new mail, and not read again.
    h.clock.now += DAY;
    await h.engine.tick();
    await h.engine.handleNewMail(projects, await pages([before, backdated]));
    expect(h.mail.ids(projects)).toEqual([before.id, backdated.id]);
    // A message that arrives in the folder after it was added is handled on arrival.
    const fresh = h.mail.put(projects, { author: "d@blocked.example", date: h.clock.now - 2 * DAY, headers: received(h.clock.now) });
    // One that arrived elsewhere after protection was switched on but before the folder was added, and was moved there.
    const moved = h.mail.put(projects, { author: "e@blocked.example", date: h.clock.now - 2 * DAY, headers: received(added - 30 * MINUTE) });
    await h.engine.handleNewMail(projects, await pages([fresh, moved]));
    expect(h.mail.ids(JUNK1)).toEqual([after.id, fresh.id]);
    expect(h.mail.ids(projects)).toEqual([before.id, backdated.id, moved.id]);
    expect(h.log().map((entry) => entry.sender)).toEqual(["c@blocked.example", "d@blocked.example"]);
    // The Inbox, monitored from the start, knows no such time.
    expect(monitoredSince(h.state, INBOX1)).toBe(0);
    expect(monitoredSince(h.state, projects)).toBe(added);
  });

  it("keeps going when a folder cannot be read", async () => {
    const h = await harness();
    h.protect();
    h.state.settings.monitoredFoldersAdded = [{ accountId: "account1", path: "/Deleted" }];
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX2, { author: "b@blocked.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids({ accountId: "account2", path: "/Junk" })).toEqual([msg.id]);
    expect(h.warnings.some((warning) => warning.includes("/Deleted"))).toBe(true);
    expect(h.state.lastTick).toBe(h.clock.now);
  });

  it("prunes processed buckets after a completed tick", async () => {
    const h = await harness();
    await h.state.markProcessedMany("in", ["account1 old@x"], h.clock.now - 40 * DAY);
    await h.engine.tick();
    expect(h.state.isProcessed("in", "account1 old@x")).toBe(false);
  });

  it("handles a message dated far in the future once, when it arrives, and keeps its record no longer than any other", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    const msg = h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + 365 * DAY });
    await h.engine.handleNewMail(INBOX1, await pages([msg]));
    expect(h.ai.calls).toHaveLength(1);
    const reads = h.mail.headerReads;
    // Its record is filed under the day it was handled, not under the date the sender wrote.
    expect(Object.keys(h.store.data).filter((key) => key.startsWith("processed:in:"))).toEqual([`processed:in:${new Date(h.clock.now).toISOString().slice(0, 10)}`]);
    // The tick does not ask for it again and again: its date window looks no further ahead than a clock that runs
    // fast, and among the newest messages it is read once more when its record has expired, and recorded again.
    for (let day = 0; day < 45; day += 1) {
      h.clock.now += DAY;
      await h.engine.tick();
    }
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.headerReads - reads).toBe(1);
  });

  it("handles a message whose sender's clock runs a few hours fast", async () => {
    const h = await harness();
    h.protect();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now + 5 * HOUR });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
  });

  it("goes by the arrival the server wrote: mail that arrived before protection was switched on is left alone", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    // Arrived an hour before protection was switched on, dated (by a fast clock) after it.
    const early = h.mail.put(INBOX1, {
      author: "a@blocked.example",
      date: h.clock.now + 2 * HOUR,
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now - HOUR).toUTCString()}`] },
    });
    h.protect();
    const fresh = h.mail.put(INBOX1, {
      author: "c@blocked.example",
      date: h.clock.now + HOUR,
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now + MINUTE).toUTCString()}`] },
    });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([early.id]);
    expect(h.mail.ids(JUNK1)).toEqual([fresh.id]);
    // The decision used the headers the tick had read: one read per message.
    expect(h.mail.headerReads).toBe(2);
    // A message left alone is not read again with every tick.
    await h.engine.tick();
    expect(h.mail.headerReads).toBe(2);
    expect(h.log()).toHaveLength(1);
  });

  it("finds mail dated far in the past that arrived without a new mail event among the newest messages, once a day", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.protect();
    await h.engine.tick();
    // Arrived just now, read on a phone first, and dated by its sender in 2020.
    const backdated = h.mail.put(INBOX1, {
      author: "a@blocked.example",
      date: Date.UTC(2020, 0, 1),
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now + MINUTE).toUTCString()}`] },
    });
    // Old mail of the same kind, which arrived before protection was switched on.
    const before = h.mail.put(INBOX1, {
      author: "b@blocked.example",
      date: Date.UTC(2020, 0, 1),
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now - HOUR).toUTCString()}`] },
    });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([backdated.id, before.id]);
    expect(h.mail.headerReads).toBe(0);
    // An hour later nothing has looked at the newest messages yet: that costs a read of each whole folder.
    h.clock.now += HOUR;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([backdated.id, before.id]);
    // The first tick of the next day looks at the newest messages, whatever their date.
    h.clock.now += DAY;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([backdated.id]);
    expect(h.mail.ids(INBOX1)).toEqual([before.id]);
    // What was left alone is not read again.
    const reads = h.mail.headerReads;
    h.clock.now += DAY;
    await h.engine.tick();
    expect(h.mail.headerReads).toBe(reads);
  });

  it("reads only the newest messages of a folder, and only when the server says when they arrived", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.protect();
    const arrived = { received: [`by mx.mycompany.example; ${new Date(h.clock.now + MINUTE).toUTCString()}`] };
    const older = Array.from({ length: NEWEST_COUNT }, (_, index) => h.mail.put(INBOX1, { author: `x${index}@blocked.example`, date: Date.UTC(2020, 0, 1), headers: arrived }));
    const unknown = h.mail.put(INBOX1, { author: "y@blocked.example", date: Date.UTC(2020, 0, 1) });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick({ sweep: true });
    // The first of them is one too many; the one without a Received header is left to the date window.
    expect(h.mail.ids(INBOX1)).toEqual([older[0]?.id, unknown.id]);
    expect(h.mail.ids(JUNK1)).toHaveLength(NEWEST_COUNT - 1);
  });

  it("never handles again a message dated far ahead of its arrival once its record may have expired", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.protect();
    h.state.settings.protectionOnAt = h.clock.now - 50 * DAY;
    h.state.lastTick = h.clock.now - 45 * DAY;
    // Arrived 40 days ago, dated by the sender for about now: handled when it arrived, its record may be gone.
    const stale = h.mail.put(INBOX1, {
      author: "b@blocked.example",
      date: h.clock.now + HOUR,
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now - 40 * DAY).toUTCString()}`] },
    });
    // Arrived as long ago with the date of its arrival, while Thunderbird was not running: it is handled.
    const offline = h.mail.put(INBOX1, {
      author: "d@blocked.example",
      date: h.clock.now - 40 * DAY,
      headers: { received: [`by mx.mycompany.example; ${new Date(h.clock.now - 40 * DAY + MINUTE).toUTCString()}`] },
    });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([stale.id]);
    expect(h.mail.ids(JUNK1)).toEqual([offline.id]);
  });

  it("never handles a message twice after an update: records of the earlier identity stay valid", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    const msg = h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + MINUTE });
    // An earlier version recorded the message without its size.
    await h.state.markProcessedMany("in", [await legacyProcessedId(msg)], h.clock.now);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
  });

  it("logs which copy it decided and where it was", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    const msg = h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ messageId: msg.headerMessageId, copy: await processedId(msg), folder: INBOX1 }]);
  });
});

describe("fast path for new mail", () => {
  async function ready(): Promise<Harness> {
    const h = await harness();
    h.protect();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    return h;
  }

  it("handles new mail in a monitored folder at once", async () => {
    const h = await ready();
    const msg = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    await h.engine.handleNewMail(INBOX1, await pages([msg]));
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    await h.engine.tick();
    expect(h.log()).toHaveLength(1);
  });

  it("reads the Sent folders for new mail from the last watch that read them, also beyond 48 hours, and then only what is new", async () => {
    const h = await ready();
    await h.engine.tick();
    // The periodic check is off and Thunderbird ran for days: the last watch is long ago.
    h.clock.now += 5 * DAY;
    h.mail.put(SENT1, { recipients: ["old@history.example"], date: h.clock.now - 3 * DAY });
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now - HOUR });
    const reply = h.mail.put(INBOX1, { author: "anna@customer.example", date: h.clock.now + MINUTE });
    h.clock.now += 2 * MINUTE;
    const since: number[] = [];
    const read = h.mail.messagesSince.bind(h.mail);
    h.mail.messagesSince = (folder, from, until) => {
      if (folder.path === "/Sent") {
        since.push(from);
      }
      return read(folder, from, until);
    };
    await h.engine.handleNewMail(INBOX1, await pages([reply]));
    expect(h.log()).toMatchObject([{ outcome: "trusted" }]);
    expect(h.state.entries.get(entryKey("domain", "history.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    // The next new message reads only from this watch on, minus the window for mail that reaches a Sent folder late.
    since.length = 0;
    const next = h.mail.put(INBOX1, { author: "anna@customer.example", date: h.clock.now + MINUTE });
    h.clock.now += 2 * MINUTE;
    await h.engine.handleNewMail(INBOX1, await pages([next]));
    expect(since.every((from) => from >= h.clock.now - 2 * MINUTE - 48 * HOUR)).toBe(true);
    expect((await reload(h.store)).sentWatched.get("account1")).toBe(h.clock.now);
  });

  it("reads the Sent folders before it judges new mail, so a reply to mail sent from a phone is never sent for scoring", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint()];
    // Sent from the phone: Thunderbird sees it only as a message in the Sent folder, and no tick ran since.
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now + MINUTE });
    const reply = h.mail.put(INBOX1, { author: "anna@customer.example", date: h.clock.now + 2 * MINUTE });
    h.clock.now += 3 * MINUTE;
    await h.engine.handleNewMail(INBOX1, await pages([reply]));
    expect(h.ai.calls).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "trusted", reason: "white-domain", detail: "customer.example [all]" }]);
    expect(h.state.entries.get(entryKey("domain", "customer.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("decides mail from unknown senders of an account at once while its Sent folder cannot be read, and brings it back from Spam when it can", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.99;
    await h.engine.tick();
    h.clock.now += 3 * DAY;
    const read = h.mail.messagesSince.bind(h.mail);
    let broken = true;
    h.mail.messagesSince = (folder, from, until) => {
      if (broken && folder.path === "/Sent" && folder.accountId === "account1") {
        throw new Error("IMAP connection lost");
      }
      return read(folder, from, until);
    };
    // Sent from the phone two days ago; Thunderbird cannot read the Sent folder now.
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now - 2 * DAY });
    const reply = h.mail.put(INBOX1, { author: "anna@customer.example", date: h.clock.now + MINUTE });
    const blocked = h.mail.put(INBOX1, { author: "x@blocked.example", date: h.clock.now + MINUTE });
    const other = h.mail.put(INBOX2, { author: "stranger@unknown.example", date: h.clock.now + MINUTE });
    h.clock.now += 2 * MINUTE;
    await h.engine.handleNewMail(INBOX1, await pages([reply, blocked]));
    await h.engine.handleNewMail(INBOX2, await pages([other]));
    // Obvious spam would stay in the Inbox otherwise.
    expect(h.ai.calls).toHaveLength(2);
    expect(h.mail.ids(INBOX1)).toEqual([]);
    expect(h.mail.ids(JUNK1)).toContain(reply.id);

    // Readable again: the watch reads from the last one that read the folder, three days back, and learns Anna.
    broken = false;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "customer.example", "all"))?.list).toBe("white");
    expect(h.log().at(-1)).toMatchObject({ outcome: "released", sender: "anna@customer.example", reason: "whitelisted" });
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
    expect(h.ai.calls).toHaveLength(2);
  });

  it("does not hold mail back for a chosen Sent folder that no longer exists", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.sentFoldersAdded = [{ accountId: "account1", path: "/Gone" }];
    const msg = h.mail.put(INBOX1, { author: "stranger@unknown.example", date: h.clock.now + MINUTE });
    await h.engine.handleNewMail(INBOX1, await pages([msg]));
    expect(h.log()).toMatchObject([{ outcome: "passed" }]);
  });

  it("ignores folders that are not monitored, and everything while protection is off", async () => {
    const h = await ready();
    const other = h.mail.addFolder({ accountId: "account1", path: "/Other" });
    const msg = h.mail.put(other, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    await h.engine.handleNewMail(other, await pages([msg]));
    expect(h.mail.ids(other)).toEqual([msg.id]);

    h.state.settings.protection = false;
    const inbox = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now + MINUTE });
    await h.engine.handleNewMail(INBOX1, await pages([inbox]));
    expect(h.mail.ids(INBOX1)).toEqual([inbox.id]);
  });

  it("handles backdated mail that arrived after protection was switched on, by its Received header", async () => {
    const h = await ready();
    const arrival = new Date(h.clock.now + MINUTE).toUTCString();
    const backdated = h.mail.put(INBOX1, {
      author: "a@blocked.example",
      date: Date.UTC(2020, 0, 1),
      headers: { received: [`from mx.outreach.example by mx.mycompany.example; ${arrival}`, "from a by b; Wed, 1 Jan 2020 00:00:00 +0000"] },
    });
    const old = h.mail.put(INBOX1, {
      author: "b@blocked.example",
      date: Date.UTC(2020, 0, 1),
      headers: { received: ["by mx.mycompany.example; Wed, 01 Jan 2020 00:00:05 +0000 (UTC)"] },
    });
    const unknown = h.mail.put(INBOX1, { author: "c@blocked.example", date: Date.UTC(2020, 0, 1) });
    h.clock.now += 2 * MINUTE;
    await h.engine.handleNewMail(INBOX1, await pages([backdated, old, unknown]));
    expect(h.mail.ids(JUNK1)).toEqual([backdated.id]);
    expect(h.mail.ids(INBOX1)).toEqual([old.id, unknown.id]);
    expect(h.log()).toMatchObject([{ outcome: "blocked", sender: "a@blocked.example" }]);
    // Add-ons that wait are told of the messages left alone too.
    expect([...h.decided].sort()).toEqual([backdated.id, old.id, unknown.id].sort());
  });

  it("tells whether a decided message was moved: an add-on that waits must not see it without its lock before it is gone", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.99;
    h.state.entries.set(entryKey("domain", "blocked.example", "all"), { list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual", addedAt: 1 });
    h.state.entries.set(entryKey("domain", "friend.example", "all"), { list: "white", kind: "domain", value: "friend.example", scope: "all", source: "manual", addedAt: 1 });
    h.clock.now += HOUR;
    const put = (author: string) => h.mail.put(INBOX1, { author, date: h.clock.now });
    const [blocked, friend, spam] = [put("a@blocked.example"), put("b@friend.example"), put("c@spam.example")];
    await h.engine.tick();
    expect(h.mail.ids(JUNK1).sort()).toEqual([blocked.id, spam.id].sort());
    expect(h.decided).toEqual(expect.arrayContaining([blocked.id, friend.id, spam.id]));
    expect(h.moved.sort()).toEqual([blocked.id, spam.id].sort());
    // Observed, nothing moves.
    h.state.settings.observation = true;
    h.moved.length = 0;
    h.clock.now += HOUR;
    put("d@blocked.example");
    await h.engine.tick();
    expect(h.moved).toEqual([]);
  });

  it("tells which new mail a check is about to decide: not what was decided, not old mail, and it lets go of what it leaves alone", async () => {
    const h = await harness();
    h.protect();
    h.clock.now += 3 * DAY;
    const known = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now });
    await h.engine.tick();
    h.deciding.length = h.decided.length = 0;
    h.mail.put(INBOX1, { author: "old@prospect.example", date: h.clock.now - 2 * DAY });
    const fresh = h.mail.put(INBOX1, { author: "new@prospect.example", date: h.clock.now + MINUTE });
    // Dated now, and arrived long before protection: found out only when its headers are read.
    const early = h.mail.put(INBOX1, { author: "early@prospect.example", date: h.clock.now + MINUTE, headers: { received: ["by mx.mycompany.example; Wed, 01 Jan 2020 00:00:05 +0000 (UTC)"] } });
    h.clock.now += 2 * MINUTE;
    await h.engine.tick();
    expect([...new Set(h.deciding.flat())].sort()).toEqual([fresh.id, early.id].sort());
    expect(h.decided).toContain(fresh.id);
    expect(h.left).toContain(early.id);
    expect(h.deciding.flat()).not.toContain(known.id);
  });

  describe("tells of a message that waits", () => {
    const silent: Harness["others"]["answer"] = { is: "silent", by: "AI Responder" };
    async function waiting(change: (h: Harness) => void, more: Parameters<Harness["mail"]["put"]>[1] = {}): Promise<{ h: Harness; id: number }> {
      const h = await harness();
      h.state.accessPoints = [accessPoint()];
      h.ai.score = async (_point, _prompt, _payload, guard) => sendThrough(guard).then(() => 0.2);
      h.protect();
      const { id } = h.mail.put(INBOX1, { author: "new@prospect.example", date: h.clock.now + MINUTE, ...more });
      change(h);
      h.clock.now += 2 * MINUTE;
      await h.engine.tick();
      return { h, id };
    }

    it("that the next check decides it, and then that it is decided", async () => {
      const { h, id } = await waiting((it) => (it.others.answer = silent));
      expect([h.postponed, h.decided]).toEqual([[id], []]);
      h.others.answer = null;
      h.clock.now += 5 * MINUTE;
      await h.engine.tick();
      expect([h.postponed, h.decided]).toEqual([[id], [id]]);
    });

    it("that the check in a few seconds decides it, when it cannot be read, and nobody waits for a reply, which is decided at once", async () => {
      const unread = await waiting((it) => (it.mail.failBody = true), { size: 2000 });
      expect([unread.h.postponed, unread.h.decided, unread.h.soon]).toEqual([[unread.id], [], [3000]]);
      const reply = await waiting(() => undefined, { headers: { "in-reply-to": ["<never-sent@prospect.example>"] } });
      expect([reply.h.postponed, reply.h.decided]).toEqual([[], [reply.id]]);
    });

    it("that nobody has to wait for it, when its account is switched off meanwhile", async () => {
      const { h, id } = await waiting((it) => {
        it.others.answer = silent;
        const read = it.mail.headers.bind(it.mail);
        it.mail.headers = (messageId) => {
          it.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: 1 }];
          return read(messageId);
        };
      });
      expect([h.postponed, h.decided]).toEqual([[], [id]]);
    });
  });

  it("goes by the arrival the server wrote, as the periodic check does: mail that arrived before protection is never sent", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    const received = (time: number): Record<string, string[]> => ({ received: [`from mail.prospect.example by mx.mycompany.example; ${new Date(time).toUTCString()}`] });
    // Arrived an hour before protection was switched on, dated (by a sender's clock that runs fast) after it.
    const early = h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + 2 * HOUR, headers: received(h.clock.now - HOUR) });
    h.protect();
    const fresh = h.mail.put(INBOX1, { author: "y@prospect.example", date: h.clock.now + HOUR, headers: received(h.clock.now + MINUTE) });
    h.clock.now += 5 * MINUTE;
    // The new mail event comes before any periodic check has looked at the folder.
    expect(h.state.lastTick).toBeNull();
    await h.engine.handleNewMail(INBOX1, await pages([early, fresh]));
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.payload).toContain("y@prospect.example");
    expect(h.ai.calls[0]?.payload).not.toContain("x@prospect.example");
    expect(h.log()).toMatchObject([{ sender: "y@prospect.example" }]);
    // The decision used the headers read for the arrival: one read per message.
    expect(h.mail.headerReads).toBe(2);
    // The message left alone is recorded: neither the next event nor the periodic check reads it again.
    await h.engine.handleNewMail(INBOX1, await pages([early]));
    await h.engine.tick();
    expect(h.mail.headerReads).toBe(2);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1)).toEqual([early.id, fresh.id]);
  });

  it("handles new mail from the very second protection was switched on", async () => {
    const h = await ready();
    const second = Math.floor(h.clock.now / 1000) * 1000;
    h.state.settings.protectionOnAt = second + 400;
    const before = h.mail.put(INBOX1, { author: "a@blocked.example", date: second - 1000 });
    const same = h.mail.put(INBOX1, { author: "b@blocked.example", date: second });
    const arrival = new Date(second).toUTCString();
    const backdated = h.mail.put(INBOX1, {
      author: "c@blocked.example",
      date: Date.UTC(2020, 0, 1),
      headers: { received: [`from mx.outreach.example by mx.mycompany.example; ${arrival}`] },
    });
    await h.engine.handleNewMail(INBOX1, await pages([before, same, backdated]));
    expect(h.mail.ids(INBOX1)).toEqual([before.id]);
    expect(h.mail.ids(JUNK1)).toEqual([same.id, backdated.id]);
  });

  it("reads the arrival time of a Received header", () => {
    expect(receivedTime("from a by b with ESMTPS id x; Tue, 24 Nov 2026 12:00:00 +0100 (CET)")).toBe(Date.UTC(2026, 10, 24, 11));
    expect(receivedTime("from a by b")).toBe(0);
    expect(receivedTime("by b; not a date")).toBe(0);
  });

  it("skips mail dated before protection was switched on, but handles late arrivals after it", async () => {
    const h = await ready();
    const old = h.mail.put(INBOX1, { author: "a@blocked.example", date: h.clock.now - DAY });
    h.clock.now += 10 * DAY;
    await h.engine.tick();
    const delayed = h.mail.put(INBOX1, { author: "b@blocked.example", date: h.clock.now - 5 * DAY });
    await h.engine.handleNewMail(INBOX1, await pages([old, delayed]));
    expect(h.mail.ids(INBOX1)).toEqual([old.id]);
    expect(h.mail.ids(JUNK1)).toEqual([delayed.id]);
  });
});

describe("one check", () => {
  it("decides a message at most once, also when it reads the newest messages of the folder too", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.protect();
    const arrived = h.clock.now + MINUTE;
    h.mail.put(INBOX1, {
      author: "a@stalled.example",
      date: arrived,
      headers: { received: [`from mail.stalled.example by mx.mycompany.example; ${new Date(arrived).toUTCString()}`] },
    });
    h.mail.failBody = true;
    h.clock.now += 5 * MINUTE;
    // The first check after a start reads the newest messages of each folder too: the message is tried once there.
    await h.engine.tick({ sweep: true });
    expect(h.mail.bodyReads).toBe(1);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.bodyReads).toBe(2);
    expect(h.ai.calls).toHaveLength(0);
    // Then a try once each wait is over, and the last one scores it without its text.
    for (const wait of UNREADABLE_WAITS_MS.slice(1, -1)) {
      h.clock.now += wait;
      await h.engine.tick();
    }
    expect(h.mail.bodyReads).toBe(UNREADABLE_WAITS_MS.length);
    expect(h.ai.calls).toHaveLength(0);
    await lastTry(h);
    expect(h.ai.calls).toHaveLength(1);
  });

  it("decides a message that two monitored folders hold at most once", async () => {
    const h = await harness();
    const projects = h.mail.addFolder({ accountId: "account1", path: "/Projects" });
    h.state.settings.monitoredFoldersAdded = [projects];
    h.state.accessPoints = [accessPoint()];
    h.protect();
    const copy = { author: "a@stalled.example", date: h.clock.now + MINUTE, headerMessageId: "same@stalled.example", size: 2000 };
    h.mail.put(INBOX1, copy);
    h.mail.put(projects, copy);
    h.mail.failBody = true;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.bodyReads).toBe(1);
  });
});

describe("a monitored folder that is removed", () => {
  const PROJECTS: FolderRef = { accountId: "account1", path: "/Projects" };

  async function watching(): Promise<Harness> {
    const h = await harness();
    h.mail.addFolder(PROJECTS);
    h.state.settings.monitoredFoldersAdded = [PROJECTS];
    h.state.accessPoints = [accessPoint()];
    h.protect();
    return h;
  }

  /** Counts the pages of the folder that are read. */
  function countPages(h: Harness): { read: number } {
    const count = { read: 0 };
    const since = h.mail.messagesSince.bind(h.mail);
    h.mail.messagesSince = (folder, from, until) => {
      const all = since(folder, from, until);
      return (async function* () {
        for await (const page of all) {
          count.read += 1;
          yield page;
        }
      })();
    };
    return count;
  }

  it("lets no verdict act once the folder is removed, and reads none of its remaining pages", async () => {
    const h = await watching();
    const first = h.mail.put(PROJECTS, { author: "x@cold.example", date: h.clock.now + MINUTE });
    const others = [1, 2, 3, 4].map(() => h.mail.put(PROJECTS, { author: "y@cold.example", date: h.clock.now + MINUTE }));
    const pagesRead = countPages(h);
    // The user takes the folder off the list while the first message is scored.
    h.ai.replies["*"] = () => {
      h.state.settings.monitoredFoldersAdded = [];
      return 0.99;
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(PROJECTS)).toEqual([first.id, ...others.map((item) => item.id)]);
    expect(h.state.entries.has(entryKey("address", "x@cold.example", "all"))).toBe(false);
    // Where the mail went stays on the record, and the message is not recorded as handled.
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "undecided", sentTo: ["Primary"] }]);
    expect(pagesRead.read).toBe(1);
  });

  it("sends nothing of a message whose folder is removed while its text is read, and decides it once the folder is monitored again", async () => {
    const h = await watching();
    const msg = h.mail.put(PROJECTS, { author: "x@cold.example", date: h.clock.now + MINUTE });
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      h.state.settings.monitoredFoldersAdded = [];
      return body(id);
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.bodyReads).toBe(1);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(PROJECTS)).toEqual([msg.id]);
    expect(h.log()).toEqual([]);
    h.mail.bodyText = body;
    h.state.settings.monitoredFoldersAdded = [PROJECTS];
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
  });

  it("reads no further page of new mail once its folder is removed", async () => {
    const h = await watching();
    const first = h.mail.put(PROJECTS, { author: "x@cold.example", date: h.clock.now + MINUTE });
    const second = h.mail.put(PROJECTS, { author: "y@cold.example", date: h.clock.now + MINUTE });
    let pagesRead = 0;
    const newMail = (async function* () {
      for (const page of [[first], [second]]) {
        pagesRead += 1;
        yield page;
      }
    })();
    h.ai.replies["*"] = () => {
      h.state.settings.monitoredFoldersAdded = [];
      return 0.2;
    };
    await h.engine.handleNewMail(PROJECTS, newMail);
    expect(h.ai.calls).toHaveLength(1);
    expect(pagesRead).toBe(1);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "undecided" }]);
  });
});

describe("folders a check cannot read", () => {
  it("are kept with the time they were last read until a check reads them, one that is gone is not among them", async () => {
    const h = await harness();
    h.protect();
    await h.engine.tick();
    const last = h.clock.now;
    h.state.settings.monitoredFoldersAdded = [{ accountId: "account1", path: "/Gone" }];
    const since = h.mail.messagesSince.bind(h.mail);
    let offline = true;
    h.mail.messagesSince = (folder, from, until) => {
      if (offline && folder.accountId === "account1" && [INBOX1.path, SENT1.path].includes(folder.path)) {
        throw new Error("offline");
      }
      return since(folder, from, until);
    };
    for (let check = 0; check < 2; check += 1) {
      h.clock.now += 5 * MINUTE;
      await h.engine.tick();
      expect(h.state.unreadFolders).toHaveLength(2);
      // The Sent folder was last read by the check before it failed, and so was the Inbox: the time does not move.
      expect(h.state.unreadFolders).toContainEqual({ ...INBOX1, list: "monitored", last });
      expect(h.state.unreadFolders).toContainEqual({ ...SENT1, list: "sent", last });
    }
    // Stored: the background page is unloaded between checks.
    expect((await reload(h.store, h.clock.now)).unreadFolders).toEqual(h.state.unreadFolders);
    // Nothing of the Inbox is checked while protection is off; the Sent folders are.
    h.state.settings.protection = false;
    await h.engine.tick();
    expect(h.state.unreadFolders.map((folder) => folder.list)).toEqual(["sent"]);
    offline = false;
    h.state.settings.protection = true;
    await h.engine.tick();
    expect(h.state.unreadFolders).toEqual([]);
    expect(h.state.meta.unreadFolders).toBeUndefined();
  });

  it("are read leniently from the storage, as the warning they are", async () => {
    const h = await harness();
    await h.engine.tick();
    h.store.data[KEY_META] = { ...(h.store.data[KEY_META] as object), unreadFolders: [{ ...INBOX1, list: "monitored", last: "x" }, { path: "/x" }, 5, { ...SENT1, list: "other" }] };
    expect((await reload(h.store, h.clock.now)).unreadFolders).toEqual([{ ...INBOX1, list: "monitored", last: null }]);
  });
});

describe("a decision whose write fails", () => {
  /** Fails every write of the log while `failing.on` is set. */
  function failLogWrites(h: Harness): { on: boolean } {
    const failing = { on: true };
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (failing.on && Object.keys(items).some((key) => key.startsWith("log"))) {
        throw new Error("disk full");
      }
      return set(items);
    };
    return failing;
  }

  async function ready(): Promise<Harness> {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.protect();
    return h;
  }

  it("takes back the log row, the passed sender and the processed record, and the next check only writes them", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.2;
    const msg = h.mail.put(INBOX1, { author: "x@prospect.example", date: h.clock.now + MINUTE });
    const failing = failLogWrites(h);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toEqual([]);
    expect(h.state.passed.has({ kind: "address", value: "x@prospect.example" })).toBe(false);
    // The message was handled all the same: it is not decided again.
    expect(h.state.isProcessed("in", await processedId(msg))).toBe(true);
    // Another entry written meanwhile does not bring the failed row along.
    failing.on = false;
    await h.state.log(logEntry(msg, h.clock.now, "Work", { outcome: "error", reason: "failed" }));
    expect(h.log().map((entry) => entry.outcome)).toEqual(["error"]);

    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().map((entry) => entry.outcome)).toEqual(["error", "passed"]);
    expect(h.state.passed.has({ kind: "address", value: "x@prospect.example" })).toBe(true);
    // Stored with it: a restart knows the message as handled.
    expect((await reload(h.store)).isProcessed("in", await processedId(msg))).toBe(true);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.log()).toHaveLength(2);
  });

  it("moves a message once although its decision is written only at a later check", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.99;
    const msg = h.mail.put(INBOX1, { author: "x@cold.example", date: h.clock.now + MINUTE });
    const failing = failLogWrites(h);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    // Still failing: the decision waits for the next check, and a copy of the message found again is not decided again.
    h.mail.put(INBOX1, { ...msg, id: msg.id + 1000, folder: INBOX1 });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    failing.on = false;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.moves).toHaveLength(1);
    expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk", copy: await processedId(msg) }]);
    expect(h.log()).toHaveLength(1);
  });
});

describe("learning from sent mail", () => {
  it("learns recipients of messages sent after installation, from To, Cc and Bcc", async () => {
    const h = await harness();
    h.mail.put(SENT1, {
      author: "me@mycompany.example",
      recipients: ["Anna <anna@customer.example>", "me@mycompany.example"],
      ccList: ["friend@gmail.com"],
      bccList: ["Boss <boss@partner.example>"],
      date: h.clock.now + MINUTE,
    });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "customer.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.get(entryKey("address", "friend@gmail.com", "all"))?.list).toBe("white");
    expect(h.state.entries.get(entryKey("domain", "partner.example", "all"))?.list).toBe("white");
    expect((await reload(h.store)).entries.size).toBe(h.state.entries.size);
  });

  it("leaves older sent mail to the manual scan", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["old@history.example"], date: h.clock.now - HOUR });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "history.example", "all"))).toBe(false);
  });

  it("learns each sent message once", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    h.state.removeEntry(entryKey("domain", "customer.example", "all"));
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "customer.example", "all"))).toBe(false);
  });

  it("catches mail sent from a phone while Thunderbird was closed", async () => {
    const h = await harness();
    await h.engine.tick();
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now + 2 * DAY });
    h.clock.now += 4 * DAY;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "customer.example", "all"))).toBe(true);
  });

  it("uses the account of the Sent folder as scope when new entries are per account", async () => {
    const h = await harness();
    h.state.settings.newEntryScope = "account";
    h.mail.put(SENT2, { recipients: ["anna@customer.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "customer.example", "account2"))).toBe(true);
  });

  it("follows the user's Sent folder choices", async () => {
    const h = await harness();
    const archive = h.mail.addFolder({ accountId: "account1", path: "/Sent/Clients" });
    h.state.settings.sentFoldersAdded = [archive];
    h.state.settings.sentFoldersRemoved = [SENT2];
    h.mail.put(archive, { author: "Me <me@mycompany.example>", recipients: ["a@clients.example"], date: h.clock.now + MINUTE });
    h.mail.put(SENT2, { recipients: ["b@ignored.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "clients.example", "all"))).toBe(true);
    expect(h.state.entries.has(entryKey("domain", "ignored.example", "all"))).toBe(false);
  });

  it("learns from a Sent folder only mail the user wrote, and records the rest so that it is not read again", async () => {
    const h = await harness();
    // Filed into Sent by a server rule: written by a stranger, at a public provider and at a domain of the user's own.
    const stranger = h.mail.put(SENT1, { author: "Eve <eve@evil.example>", recipients: ["friend@evil-partner.example"], date: h.clock.now + MINUTE });
    h.mail.put(SENT1, { author: "eve@gmail.com", recipients: ["x@other.example"], date: h.clock.now + MINUTE });
    h.mail.put(SENT1, { author: "eve@evil.example, me@mycompany.example", recipients: ["y@other.example"], date: h.clock.now + MINUTE });
    h.mail.put(SENT1, { author: "Colleague <colleague@mycompany.example>", recipients: ["a@client.example"], date: h.clock.now + MINUTE });
    h.mail.put(SENT2, { author: "Me <ME@gmail.com>", recipients: ["b@partner.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect([...h.state.entries.values()].filter((entry) => entry.source === "sent").map((entry) => entry.value).sort()).toEqual(["client.example", "partner.example"]);
    expect(h.state.isProcessed("sent", await processedId(stranger))).toBe(true);

    // The scan says how many it read that the user did not write.
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 5, skipped: 3, errors: [] });
    expect(h.state.entries.has(entryKey("domain", "evil-partner.example", "all"))).toBe(false);
  });

  it("decides by every author of the From header, not by Thunderbird's author, which keeps only the first one", async () => {
    const h = await harness();
    const date = h.clock.now + MINUTE;
    // Thunderbird's author names the user alone; the From header names a stranger too.
    const mixed = h.mail.put(SENT1, { author: "Me <me@mycompany.example>", recipients: ["friend@evil-partner.example"], date, headers: { from: ["Me <me@mycompany.example>, Eve <eve@evil.example>"] } });
    // Two values of From, the second one a stranger's.
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["x@second-value.example"], date, headers: { from: ["me@mycompany.example", "eve@evil.example"] } });
    // Every author is the user's or at the user's own domain.
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["a@client.example"], date, headers: { from: ["me@mycompany.example, Colleague <colleague@mycompany.example>"] } });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect([...h.state.entries.values()].filter((entry) => entry.source === "sent").map((entry) => entry.value)).toEqual(["client.example"]);
    expect(h.state.isProcessed("sent", await processedId(mixed))).toBe(true);
    // The scan reads no headers: Thunderbird's author, which names the user in all three, decides alone.
    const reads = h.mail.headerReads;
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 3, skipped: 0, errors: [] });
    expect(h.mail.headerReads).toBe(reads);
  });

  it("scans by Thunderbird's author alone, without reading a header, also where the headers never come", async () => {
    const h = await harness();
    const date = h.clock.now - DAY;
    h.mail.put(SENT1, { author: "Me <me@mycompany.example>", recipients: ["anna@client.example"], date });
    h.mail.put(SENT1, { author: "Eve <eve@evil.example>", recipients: ["x@evil-partner.example"], date });
    h.mail.put(SENT2, { author: "me@gmail.com", recipients: ["bob@partner.example"], date });
    // An IMAP server that never gives the headers of a copy it does not keep offline.
    h.mail.headers = () => new Promise<never>(() => undefined);
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ running: false, scanned: 3, skipped: 1, errors: [] });
    expect([...h.state.entries.values()].filter((entry) => entry.source === "scan").map((entry) => entry.value).sort()).toEqual(["client.example", "partner.example"]);
  });

  it("waits for a sent message whose From header cannot be parsed or whose headers cannot be read, as for one whose recipients cannot be read", async () => {
    const h = await harness();
    const date = h.clock.now + MINUTE;
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["a@later.example"], date, headers: { from: ["me@mycompany.example, broken"] } });
    const parse = h.mail.parseAddresses.bind(h.mail);
    let failing = true;
    h.mail.parseAddresses = async (raw) => {
      if (failing && raw.includes("broken")) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    // Who wrote it is not known: nobody is learned, and the account's mail from unknown senders waits.
    expect(h.state.entries.has(entryKey("domain", "later.example", "all"))).toBe(false);
    expect(h.state.sentUnread.has("account1")).toBe(true);
    failing = false;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "later.example", "all"))).toBe(true);
    expect(h.state.sentUnread.has("account1")).toBe(false);
  });

  it("learns nothing from an automatic reply or a return receipt in Sent, and records it as read", async () => {
    const h = await harness();
    const date = h.clock.now + MINUTE;
    const vacation = h.mail.put(SENT1, { recipients: ["cold@outreach.example"], date, headers: { "auto-submitted": ["auto-replied (vacation)"] } });
    h.mail.put(SENT1, { recipients: ["notice@shop.example"], date, headers: { "auto-submitted": ["Auto-Generated; owner-email=me@mycompany.example"] } });
    h.mail.put(SENT1, { recipients: ["asked@receipt.example"], date, headers: { "content-type": ['multipart/report; report-type="disposition-notification"; boundary="b1"'] } });
    // Written by the user: Auto-Submitted "no", and another kind of report.
    h.mail.put(SENT1, { recipients: ["a@client.example"], date, headers: { "auto-submitted": ["no"] } });
    h.mail.put(SENT1, { recipients: ["b@partner.example"], date, headers: { "content-type": ["multipart/report; report-type=delivery-status; boundary=b2"] } });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect([...h.state.entries.values()].filter((entry) => entry.source === "sent").map((entry) => entry.value).sort()).toEqual(["client.example", "partner.example"]);
    expect(h.state.isProcessed("sent", await processedId(vacation))).toBe(true);
    // The scan reads no headers, so it cannot tell them: Thunderbird's author, the user, decides.
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 5, skipped: 0, errors: [] });
  });

  it("learns nothing from a copy in Sent that a receiving server delivered, unless the account's server verified the user as its author", async () => {
    const h = await harness();
    const date = h.clock.now + MINUTE;
    // Mail of somebody else in the user's name, filed into Sent by a server rule: the account's server failed it.
    const forged = h.mail.put(SENT1, {
      author: "Me <me@mycompany.example>",
      recipients: ["eve@attacker.example"],
      date,
      headers: { "delivered-to": ["me@mycompany.example"], "authentication-results": ["mx.mycompany.example; dmarc=fail header.from=mycompany.example"] },
    });
    // A colleague's mail delivered to the user and filed into Sent: a domain of the user's own is no proof then.
    const colleague = h.mail.put(SENT1, { author: "colleague@mycompany.example", recipients: ["me@mycompany.example", "x@colleague-client.example"], date, headers: { "x-original-to": ["me@mycompany.example"] } });
    // A header of another server verifies nothing.
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["y@foreign.example"], date, headers: { "authentication-results": ["mx.forged.example; dmarc=pass header.from=mycompany.example"] } });
    // The copy the mail program saved, and a copy of the user's own mail that the account's server delivered and verified.
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["a@saved.example"], date, headers: { received: ["from laptop (laptop [192.0.2.4]) by smtp.mycompany.example; x"] } });
    h.mail.put(SENT1, {
      author: "me@mycompany.example",
      recipients: ["b@verified.example"],
      date,
      headers: { "delivered-to": ["me@mycompany.example"], "authentication-results": ["mx.mycompany.example; dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example"] },
    });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect([...h.state.entries.values()].filter((entry) => entry.source === "sent").map((entry) => entry.value).sort()).toEqual(["saved.example", "verified.example"]);
    // What does not count is recorded as read: it holds nothing back.
    expect(h.state.isProcessed("sent", await processedId(forged))).toBe(true);
    expect(h.state.isProcessed("sent", await processedId(colleague))).toBe(true);
    expect(h.state.sentUnread.has("account1")).toBe(false);

    // The scan reads no headers, so only Thunderbird's author decides: it names the user, or a domain of the user's own.
    const reads = h.mail.headerReads;
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 5, skipped: 0, errors: [] });
    expect(h.mail.headerReads).toBe(reads);
  });

  it("tells a delivered copy in Sent also by SPF, ARC, the marks of a spam filter and Exchange's mark of mail from outside", async () => {
    const h = await harness();
    const date = h.clock.now + MINUTE;
    const delivered: Record<string, string[]>[] = [
      { "received-spf": ["Pass (mx.mycompany.example: domain of mycompany.example designates 192.0.2.4 as permitted sender)"] },
      { "arc-seal": ["i=1; a=rsa-sha256; d=relay.example; s=arc; cv=none; b=abc"] },
      { "arc-authentication-results": ["i=1; relay.example; dmarc=pass header.from=mycompany.example"] },
      { "x-spam-status": ["No, score=-0.1"] },
      { "x-spam-flag": ["NO"] },
      { "x-ms-exchange-organization-authas": ["Anonymous"] },
    ];
    for (const [index, headers] of delivered.entries()) {
      h.mail.put(SENT1, { author: "me@mycompany.example", recipients: [`x@delivered${index}.example`], date, headers });
    }
    // Received lines alone, and the mark of a message Exchange took from a signed-in user, are kept on submitted mail.
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["a@submitted.example"], date, headers: { received: ["from laptop (laptop [192.0.2.4]) by smtp.mycompany.example; x"] } });
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["b@internal.example"], date, headers: { "x-ms-exchange-organization-authas": ["Internal"] } });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect([...h.state.entries.values()].filter((entry) => entry.source === "sent").map((entry) => entry.value).sort()).toEqual(["internal.example", "submitted.example"]);
  });

  it("learns nothing from a delivered copy in Sent that only a DMARC pass vouches for, and judges a sent message whose headers do not come by its author", async () => {
    const h = await harness();
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["b@verified.example"], date: h.clock.now + MINUTE, headers: { "authentication-results": ["mx.mycompany.example; dmarc=pass header.from=mycompany.example"] } });
    const unread = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["c@later.example"], date: h.clock.now + MINUTE });
    const stranger = h.mail.put(SENT1, { author: "eve@evil.example", recipients: ["d@evil-partner.example"], date: h.clock.now + MINUTE });
    const headers = h.mail.headers.bind(h.mail);
    const waited: (number | undefined)[] = [];
    h.mail.headers = async (id, within) => {
      waited.push(within);
      return id === unread.id ? Promise.reject(new ReadTimedOut("Timed out reading message headers")) : headers(id);
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "verified.example", "all"))).toBe(false);
    // The watch waits a few seconds for headers, and then Thunderbird's author, the user, decides: it teaches at once.
    expect(waited.length).toBeGreaterThan(0);
    expect(waited.every((within) => within === SENT_HEADERS_MS)).toBe(true);
    expect(h.state.entries.has(entryKey("domain", "later.example", "all"))).toBe(true);
    expect(h.state.isProcessed("sent", await processedId(unread))).toBe(true);
    expect(h.state.sentUnread.has("account1")).toBe(false);
    // Somebody else's author still teaches nothing, and nothing of it is read.
    expect(h.state.entries.has(entryKey("domain", "evil-partner.example", "all"))).toBe(false);
    expect(h.state.isProcessed("sent", await processedId(stranger))).toBe(true);
  });

  it("decides a delivered copy of the user's own in Sent at once, by the header of the server that received it", async () => {
    const h = await harness();
    h.protect();
    const verified = { "authentication-results": ["mx.mycompany.example; dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example"] };
    const failed = { "authentication-results": ["mx.mycompany.example; dkim=fail header.d=mycompany.example; dmarc=fail header.from=mycompany.example"] };
    const copy = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["Anna <anna@client.example>", "me@mycompany.example"], date: h.clock.now + MINUTE, headers: verified });
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["eve@forged.example"], date: h.clock.now + MINUTE, headers: failed });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    // The copy the server verified teaches its recipients on the first watch; the other one teaches nothing.
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.has(entryKey("domain", "forged.example", "all"))).toBe(false);
    expect(h.state.isProcessed("sent", await processedId(copy))).toBe(true);
    // Nothing waits, and nothing about a server is stored.
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.store.data.pendingSentCopies).toBeUndefined();
    expect(h.store.data.authservIds).toBeUndefined();
  });

  it("decides the Sent copies that an earlier version kept waiting for the server of their account", async () => {
    const verified = { "authentication-results": ["mx.mycompany.example; dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example"] };
    const failed = { "authentication-results": ["mx.mycompany.example; dkim=fail header.d=mycompany.example; dmarc=fail header.from=mycompany.example"] };
    // Copies from long before the watch reads: only the record of the earlier version names them.
    const fill = (h: Harness) => [
      h.mail.put(SENT1, { headerMessageId: "copy1@mycompany.example", author: "me@mycompany.example", recipients: ["Anna <anna@client.example>"], date: h.clock.now - 30 * DAY, headers: verified }),
      h.mail.put(SENT1, { headerMessageId: "copy2@mycompany.example", author: "me@mycompany.example", recipients: ["eve@forged.example"], date: h.clock.now - 30 * DAY, headers: failed }),
    ];
    const before = fill(await harness());
    const waiting = await Promise.all(
      before.map(async (copy, index) => ({
        accountId: "account1",
        messageId: copy.headerMessageId,
        copy: await processedId(copy),
        folder: SENT1,
        targets: [targetDigest("domain", index === 0 ? "client.example" : "forged.example")],
      })),
    );
    const h = await harness({ pendingSentCopies: waiting });
    fill(h);
    h.protect();
    expect(h.state.pendingSent.all()).toHaveLength(2);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.has(entryKey("domain", "forged.example", "all"))).toBe(false);
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.store.data.pendingSentCopies).toEqual([]);
  });

  /** A harness with one Sent copy that an earlier version kept waiting, and the copy itself. */
  async function waitingCopy(fields: Record<string, unknown> = {}): Promise<{ h: Harness; copy: ReturnType<Harness["mail"]["put"]> }> {
    const verified = { "authentication-results": ["mx.mycompany.example; dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example"] };
    const put = (h: Harness) =>
      h.mail.put(SENT1, { headerMessageId: "copy1@mycompany.example", subject: "Offer", author: "me@mycompany.example", recipients: ["Anna <anna@client.example>"], date: h.clock.now - 30 * DAY, headers: verified, ...fields });
    const before = put(await harness());
    const record = { accountId: "account1", messageId: before.headerMessageId, copy: await processedId(before), folder: SENT1, targets: [targetDigest("domain", "client.example")] };
    const h = await harness({ pendingSentCopies: [record] });
    const copy = put(h);
    h.protect();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.1;
    return { h, copy };
  }
  const anna = parseSender("anna@client.example") as NonNullable<ReturnType<typeof parseSender>>;

  it("keeps the mail of a recipient of such a copy away from AI services while the copy cannot be decided, and gives the copy up after three watches", async () => {
    const { h, copy } = await waitingCopy();
    const headers = h.mail.headers.bind(h.mail);
    // Thunderbird does not give the headers of the copy.
    h.mail.headers = async (id, within) => (id === copy.id ? Promise.reject(new Error("no headers")) : headers(id, within));
    h.clock.now += 5 * MINUTE;
    const first = h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now - MINUTE });
    h.mail.put(INBOX1, { author: "carl@stranger.example", date: h.clock.now - MINUTE });
    await h.engine.tick();
    // The copy still waits: the mail of its recipient stays where it is and goes nowhere, and the Log offers both ways.
    expect(h.state.pendingSent.all()).toHaveLength(1);
    expect(h.ai.calls.map((call) => call.payload.includes("carl@stranger.example"))).toEqual([true]);
    const row = h.log().find((entry) => entry.sender === "anna@client.example") as LogEntry;
    expect(row).toMatchObject({ outcome: "no-verdict", action: "none", reason: "sent-copy-pending" });
    expect(h.mail.ids(INBOX1)).toContain(first.id);
    expect([fittingAction(row), secondAction(row)]).toEqual(["block", "trust"]);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.pendingSent.holds(anna)).toBe(true);
    // The third watch that cannot read it forgets it: it costs no read any more, and holds nobody's mail.
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.state.pendingSent.holds(anna)).toBe(false);
    expect(h.state.entries.has(entryKey("domain", "client.example", "all"))).toBe(false);
  });

  it("keeps such a copy while a recipient of it cannot be read, and learns it at the watch that can", async () => {
    const { h } = await waitingCopy({ recipients: ["broken recipient", "Anna <anna@client.example>"] });
    const parse = h.mail.parseAddresses.bind(h.mail);
    let broken = true;
    h.mail.parseAddresses = async (raw) => (broken && raw.includes("broken") ? Promise.reject(new Error("parser failed")) : parse(raw));
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    // The copy is the user's, but who it went to is not known in full: it waits, and still holds its recipients' mail.
    expect(h.state.pendingSent.all()).toHaveLength(1);
    expect(h.state.pendingSent.holds(anna)).toBe(true);
    broken = false;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("finds such a copy without a Message-ID by its identity, in the folder it was kept in", async () => {
    const { h } = await waitingCopy({ headerMessageId: "" });
    expect(h.state.pendingSent.all()[0]?.messageId).toBe("");
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.pendingSent.all()).toEqual([]);
  });

  it("forgets such a copy that is no longer in a Sent folder of its account", async () => {
    const h = await harness({
      pendingSentCopies: [{ accountId: "account1", messageId: "gone@mycompany.example", copy: "account1 <gone@mycompany.example>", folder: SENT1, targets: [targetDigest("domain", "client.example")] }],
    });
    h.protect();
    expect(h.state.pendingSent.holds(anna)).toBe(true);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.state.pendingSent.holds(anna)).toBe(false);
  });

  it("keeps no copy waiting for the account's server in a scan, which reads no headers", async () => {
    const h = await harness();
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - DAY, headers: { "delivered-to": ["me@mycompany.example"] } });
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["bob@partner.example"], date: h.clock.now - DAY });
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["me@mycompany.example"], date: h.clock.now - DAY, headers: { "delivered-to": ["me@mycompany.example"] } });
    const progress = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(progress).toMatchObject({ scanned: 3, skipped: 0, added: 2, errors: [] });
    expect(h.state.pendingSent.all()).toEqual([]);
    expect(h.state.entries.has(entryKey("domain", "client.example", "all"))).toBe(true);
  });

  it("learns at once from a live send, in observation mode and with protection off", async () => {
    const h = await harness();
    h.state.settings.observation = true;
    await h.engine.learnFromSend("account1", ["Anna <anna@customer.example>, b@gmail.com", "me@mycompany.example"]);
    expect(h.state.entries.get(entryKey("domain", "customer.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.get(entryKey("address", "b@gmail.com", "all"))?.list).toBe("white");
    expect(h.state.entries.size).toBe(2);
    expect((await reload(h.store)).entries.size).toBe(2);
  });

  it("never overrides a manual block and replaces an AI block", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "manual.example", scope: "all", source: "manual" }, 1);
    h.state.addEntry({ list: "black", kind: "domain", value: "ai.example", scope: "all", source: "ai" }, 1);
    await h.engine.learnFromSend("account1", ["a@manual.example", "b@ai.example"]);
    expect(h.state.entries.get(entryKey("domain", "manual.example", "all"))).toMatchObject({ list: "black", source: "manual" });
    expect(h.state.entries.get(entryKey("domain", "ai.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });
});

describe("a Sent folder taken off the list", () => {
  it("teaches nothing more once it is taken off the list while it is read", async () => {
    const h = await harness();
    const shared = h.mail.addFolder({ accountId: "account1", path: "/Shared sent" });
    h.state.settings.sentFoldersAdded = [shared];
    for (const recipient of ["a@one.example", "b@two.example", "c@three.example"]) {
      h.mail.put(shared, { author: "Me <me@mycompany.example>", recipients: [recipient], date: h.clock.now + MINUTE });
    }
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => {
      if (raw === "a@one.example") {
        h.state.settings.sentFoldersAdded = [];
      }
      return parse(raw);
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "one.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.has(entryKey("domain", "two.example", "all"))).toBe(false);
    expect(h.state.entries.has(entryKey("domain", "three.example", "all"))).toBe(false);
  });
});

describe("screening sweep", () => {
  /** Protection is on: the sweep releases nothing while it is off. */
  async function screening(): Promise<Harness> {
    const h = await harness();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    h.state.settings.protection = true;
    h.state.settings.protectionOnAt = h.clock.now - 2 * HOUR;
    return h;
  }

  it("moves messages from newly whitelisted senders to the Inbox of their account", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "Anna <anna@customer.example>" });
    const other = h.mail.put(SCREEN1, { author: "x@unknown.example" });
    await h.engine.learnFromSend("account1", ["sales@customer.example"]);
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
    expect(h.mail.ids(SCREEN1)).toEqual([other.id]);
    expect(h.log()).toMatchObject([
      { outcome: "released", action: "inbox", reason: "whitelisted", sender: "anna@customer.example", detail: "customer.example [all]" },
    ]);
    expect(h.state.whiteAdded).toBe(false);
  });

  it("runs after the Sent folder watch added an entry", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    h.mail.put(SENT1, { recipients: ["anna@customer.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
  });

  it("leaves a blocked address in screening even inside a trusted domain", async () => {
    const h = await screening();
    h.state.addEntry({ list: "black", kind: "address", value: "news@customer.example", scope: "all", source: "manual" }, 1);
    const news = h.mail.put(SCREEN1, { author: "news@customer.example" });
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([news.id]);
  });

  it("leaves a message in screening whose From names several authors, or whose forward names another author on a list", async () => {
    const h = await screening();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 1);
    h.state.addEntry({ list: "white", kind: "domain", value: "partner.example", scope: "all", source: "sent" }, 1);
    // The first author is a client, and the From names another one: such mail is spam by its shape, whoever the other is.
    const blocked = h.mail.put(SCREEN1, { author: "anna@customer.example, cold@outreach.example" });
    const trusted = h.mail.put(SCREEN1, { author: "anna@customer.example, bob@partner.example" });
    // A wrapped forward whose original sender is a client, with a blocked mailbox in the same header.
    h.state.settings.forwardingMailboxes = ["office@forwarder.example"];
    h.state.refreshDerived();
    const forward = h.mail.put(SCREEN1, { author: "office@forwarder.example", headers: { "x-original-from": ["anna@customer.example, cold@outreach.example"] } });
    // The client alone is released.
    const alone = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const unknown = h.mail.put(SCREEN1, { author: "anna@customer.example, x@unknown.example" });
    await h.engine.learnFromSend("account1", ["sales@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([blocked.id, trusted.id, forward.id, unknown.id]);
    expect(h.mail.ids(INBOX1)).toEqual([alone.id]);
    expect(h.log().map((entry) => entry.copy)).toEqual([await processedId(alone)]);
  });

  it("releases a forward whose original sender is trusted although it names one of the user's own addresses, on whatever list that is", async () => {
    for (const list of ["white", "black"] as const) {
      const h = await screening();
      h.state.addEntry({ list, kind: "address", value: "me@mycompany.example", scope: "all", source: "manual" }, 1);
      h.state.settings.forwardingMailboxes = ["office@forwarder.example"];
      h.state.refreshDerived();
      const forward = h.mail.put(SCREEN1, { author: "office@forwarder.example", headers: { "x-original-from": ["anna@customer.example, me@mycompany.example"] } });
      await h.engine.learnFromSend("account1", ["sales@customer.example"]);
      expect(h.mail.ids(INBOX1)).toEqual([forward.id]);
      expect(h.log()).toMatchObject([{ outcome: "released", sender: "anna@customer.example" }]);
    }
  });

  it("leaves a message in screening whose other author was blocked while the folder was read", async () => {
    const h = await screening();
    const pair = h.mail.put(SCREEN1, { author: "anna@customer.example, dave@else.example" });
    const read = h.mail.allMessages.bind(h.mail);
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      h.state.addEntry({ list: "black", kind: "address", value: "dave@else.example", scope: "all", source: "manual" }, 2);
    };
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([pair.id]);
    expect(h.log()).toEqual([]);
  });

  it("does nothing without a white list change", async () => {
    const h = await screening();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.state.whiteAdded = false;
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    await h.engine.tick();
    // The identity entries of the first tick trigger one sweep.
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
    const later = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(SCREEN1)).toEqual([later.id]);
  });

  it("checks the screening folders at startup also without a new white list entry", async () => {
    const h = await screening();
    await h.engine.tick();
    // An entry stored just before Thunderbird closed, whose sweep never ran.
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.state.whiteAdded = false;
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
  });

  it("logs a failed move and leaves the message in screening", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    h.mail.failMoves = true;
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    expect(h.log()).toMatchObject([{ outcome: "released", action: "none", reason: "move-failed" }]);
  });

  it("moves nothing in observation mode: it logs the release it would make, once", async () => {
    const h = await screening();
    h.state.settings.observation = true;
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    await h.engine.learnFromSend("account1", ["bob@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    expect(h.log()).toMatchObject([{ outcome: "released", action: "inbox", observed: true, sender: "anna@customer.example", copy: await processedId(anna) }]);
    // Once observation ends, the next tick releases the message.
    h.state.settings.observation = false;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
    expect(h.log().map((entry) => entry.observed)).toEqual([true, false]);
  });

  it("checks again right before the move: a block, or observation, switched on in the meantime wins", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const bob = h.mail.put(SCREEN1, { author: "bob@partner.example" });
    h.state.addEntry({ list: "white", kind: "domain", value: "partner.example", scope: "all", source: "sent" }, 1);
    const read = h.mail.allMessages.bind(h.mail);
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      // While the folder was read, the user blocked Anna.
      h.state.addEntry({ list: "black", kind: "address", value: "anna@customer.example", scope: "all", source: "manual" }, 2);
    };
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    expect(h.mail.ids(INBOX1)).toEqual([bob.id]);

    const carl = h.mail.put(SCREEN1, { author: "carl@partner.example" });
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      h.state.settings.observation = true;
    };
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id, carl.id]);
    expect(h.log().at(-1)).toMatchObject({ sender: "carl@partner.example", observed: true });
  });

  it("moves only the copies still in the screening folder, and nothing a folder found once it is no longer the screening folder", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const bob = h.mail.put(SCREEN1, { author: "bob@customer.example" });
    const read = h.mail.allMessages.bind(h.mail);
    let reads = 0;
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      reads += 1;
      if (reads === 1) {
        // While the folder was read, the user moved Anna's message to another folder.
        await h.mail.move([anna.id], JUNK1);
      }
    };
    await h.engine.learnFromSend("account1", ["sales@customer.example"]);
    expect(h.mail.ids(JUNK1)).toEqual([anna.id]);
    expect(h.mail.ids(INBOX1)).toEqual([bob.id]);
    expect(h.log()).toMatchObject([{ sender: "bob@customer.example", outcome: "released", action: "inbox" }]);

    // The account's screening folder is changed while the sweep reads it: what was found there stays and is not logged.
    const carl = h.mail.put(SCREEN1, { author: "carl@customer.example" });
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      h.state.settings.screeningFolders = [];
    };
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toEqual([carl.id]);
    expect(h.log().filter((entry) => entry.outcome === "released")).toHaveLength(1);
  });

  it("releases nothing while protection is off, and the first check after it is switched on again releases what was screened before", async () => {
    const h = await screening();
    const before = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    // Protection is paused, and the sender is trusted meanwhile.
    h.state.settings.protection = false;
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toEqual([before.id]);
    expect(h.log()).toEqual([]);
    expect(h.state.whiteAdded).toBe(true);
    // Switched on again: the first check sweeps, the mail that was screened before the pause included.
    h.protect();
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([before.id]);
    expect(h.state.whiteAdded).toBe(false);
  });

  it("releases nothing in an account whose protection is switched off, and the rest all the same", async () => {
    const h = await screening();
    const screen2: FolderRef = { accountId: "account2", path: "/Screening" };
    h.mail.addFolder(screen2);
    h.state.settings.screeningFolders = [SCREEN1, screen2];
    const off = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const on = h.mail.put(screen2, { author: "anna@customer.example" });
    h.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: h.clock.now }];
    await h.engine.learnFromSend("account2", ["anna@customer.example"]);
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toEqual([off.id]);
    expect(h.mail.ids(INBOX2)).toEqual([on.id]);
    expect(h.log().filter((entry) => entry.outcome === "released")).toMatchObject([{ accountId: "account2" }]);
    // The other account is not swept again at every check because of it.
    expect(h.state.whiteAdded).toBe(false);
    // Switched on again: the sweep releases what was screened before.
    h.clock.now += HOUR;
    h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: h.clock.now }];
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(INBOX1)).toEqual([off.id]);
  });

  it("moves nothing when the account is switched off while its folder is read", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const read = h.mail.allMessages.bind(h.mail);
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      h.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: h.clock.now }];
    };
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    expect(h.log()).toEqual([]);
  });

  it("releases only mail that arrived after the folder became the screening folder, by its newest Received header, else its Date", async () => {
    const h = await screening();
    const received = (time: number): Record<string, string[]> => ({ received: [`from mail.customer.example by mx.mycompany.example; ${new Date(time).toUTCString()}`] });
    // The state keeps per account when its folder became the screening folder (meta.screeningSince).
    const chosenAt = h.clock.now - 30 * MINUTE;
    Object.defineProperty(h.state, "meta", { configurable: true, get: () => ({ screeningSince: { account1: chosenAt } }) });
    const early = h.mail.put(SCREEN1, { author: "anna@customer.example", date: chosenAt - HOUR });
    const backdated = h.mail.put(SCREEN1, { author: "anna@customer.example", date: chosenAt - HOUR, headers: received(chosenAt + MINUTE) });
    const aheadOfArrival = h.mail.put(SCREEN1, { author: "anna@customer.example", date: chosenAt + MINUTE, headers: received(chosenAt - HOUR) });
    const atTheSecond = h.mail.put(SCREEN1, { author: "anna@customer.example", date: Math.floor(chosenAt / 1000) * 1000 });
    // Arrived before protection was switched on, after the folder was chosen: released all the same.
    h.state.settings.protectionOnAt = chosenAt + 10 * MINUTE;
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect([...h.mail.ids(INBOX1)].sort((a, b) => a - b)).toEqual([backdated.id, atTheSecond.id]);
    expect(h.mail.ids(SCREEN1)).toEqual([early.id, aheadOfArrival.id]);

    // Without a known time, the sweep releases what the folder holds.
    Reflect.deleteProperty(h.state, "meta");
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toEqual([]);
  });

  it("moves only messages that lie in the screening folder itself, never one a virtual folder shows there", async () => {
    const h = await screening();
    const own = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    // A saved search lists a message of another account's Inbox among its own.
    const elsewhere = message({ accountId: "account2", folder: INBOX2, author: "anna@customer.example" });
    h.mail.folder(SCREEN1).messages.push(elsewhere);
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.moves).toEqual([{ ids: [own.id], to: INBOX1 }]);
    expect(h.log()).toMatchObject([{ outcome: "released", copy: await processedId(own) }]);
  });

  it("moves nothing when protection is switched off while the folder is read, and sweeps again once it is on", async () => {
    const h = await screening();
    const anna = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    const read = h.mail.allMessages.bind(h.mail);
    h.mail.allMessages = async function* (folder) {
      yield* read(folder);
      h.state.settings.protection = false;
    };
    await h.engine.learnFromSend("account1", ["anna@customer.example"]);
    expect(h.mail.ids(SCREEN1)).toEqual([anna.id]);
    expect(h.log()).toEqual([]);
    expect(h.state.whiteAdded).toBe(true);
  });
});

describe("manual scan", () => {
  function collect(): { progress: ScanProgress[]; onProgress: (progress: ScanProgress) => void } {
    const progress: ScanProgress[] = [];
    return { progress, onProgress: (item) => progress.push(item) };
  }

  it("scans every configured Sent folder, old mail included, with counts", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["a@one.example"], date: h.clock.now - 400 * DAY });
    h.mail.put(SENT1, { recipients: ["b@two.example", "c@two.example"], date: h.clock.now - 30 * DAY });
    h.mail.put(SENT1, { recipients: ["me@mycompany.example"], date: h.clock.now - 10 * DAY });
    h.mail.put(SENT2, { recipients: ["d@gmail.com"], date: h.clock.now - DAY });
    const { progress, onProgress } = collect();
    const result = await h.engine.scan({ from: null, to: null }, onProgress, () => false);
    expect(result).toMatchObject({ running: false, cancelled: false, folderCount: 2, scanned: 4, added: 3, errors: [], untilEndDate: false });
    expect(h.state.entries.get(entryKey("domain", "one.example", "all"))).toMatchObject({ list: "white", source: "scan" });
    expect(h.state.entries.get(entryKey("address", "d@gmail.com", "all"))?.source).toBe("scan");
    expect(progress[0]).toMatchObject({ running: true, scanned: 0 });
    expect(progress.at(-1)).toMatchObject({ running: false, scanned: 4 });
    expect((await reload(h.store)).entries.size).toBe(3);
  });

  it("says how many messages it will read when the folders tell, so that the progress can be drawn", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["a@one.example"] });
    h.mail.put(SENT1, { recipients: ["b@two.example"] });
    h.mail.put(SENT2, { recipients: ["d@gmail.com"] });
    const { progress, onProgress } = collect();
    const result = await h.engine.scan({ from: null, to: null }, onProgress, () => false);
    expect(result.total).toBe(3);
    // The first report comes before the folders were asked.
    expect(progress[0]?.total).toBeNull();
    expect(progress[1]).toMatchObject({ total: 3, scanned: 0 });
  });

  it("does not guess the total for a date range, or when a folder does not tell its size", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["a@one.example"], date: h.clock.now - DAY });
    expect((await h.engine.scan({ from: h.clock.now - 2 * DAY, to: null }, () => undefined, () => false)).total).toBeNull();
    h.mail.countsKnown = false;
    expect((await h.engine.scan({ from: null, to: null }, () => undefined, () => false)).total).toBeNull();
  });

  it("limits the scan to a date range", async () => {
    const h = await harness();
    const start = h.clock.now - 20 * DAY;
    const end = h.clock.now - 10 * DAY;
    h.mail.put(SENT1, { recipients: ["a@before.example"], date: start - DAY });
    h.mail.put(SENT1, { recipients: ["b@inside.example"], date: start + DAY });
    h.mail.put(SENT1, { recipients: ["c@after.example"], date: end + DAY });
    // An end date leaves newer sent mail unread, and the result says so.
    expect(await h.engine.scan({ from: start, to: end }, () => undefined, () => false)).toMatchObject({ untilEndDate: true });
    expect([...h.state.entries.values()].map((entry) => entry.value)).toEqual(["inside.example"]);

    await h.engine.scan({ from: null, to: start }, () => undefined, () => false);
    expect(h.state.entries.has(entryKey("domain", "before.example", "all"))).toBe(true);
    expect(h.state.entries.has(entryKey("domain", "after.example", "all"))).toBe(false);

    await h.engine.scan({ from: end, to: null }, () => undefined, () => false);
    expect(h.state.entries.has(entryKey("domain", "after.example", "all"))).toBe(true);

    // An end date that has not passed reads everything up to now, like no end date.
    expect(await h.engine.scan({ from: null, to: h.clock.now + DAY }, () => undefined, () => false)).toMatchObject({ untilEndDate: false });
  });

  it("ignores the processed set, so running it again is harmless", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["a@one.example"], date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    h.state.removeEntry(entryKey("domain", "one.example", "all"));
    const first = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    const second = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(first.added).toBe(1);
    expect(second.added).toBe(0);
    expect(h.state.entries.get(entryKey("domain", "one.example", "all"))?.source).toBe("scan");
  });

  it("keeps the entries learned before a cancel", async () => {
    const h = await harness();
    for (let index = 0; index < 10; index += 1) {
      h.mail.put(SENT1, { recipients: [`a@domain${index}.example`], date: h.clock.now - index * DAY });
    }
    let scanned = 0;
    const result = await h.engine.scan(
      { from: null, to: null },
      (progress) => {
        scanned = progress.scanned;
      },
      () => scanned >= 4,
    );
    expect(result.cancelled).toBe(true);
    expect(result.scanned).toBe(4);
    expect(h.state.entries.size).toBe(4);
    expect((await reload(h.store)).entries.size).toBe(4);
  });

  /** Counts the writes of the lists, and fails them while `failing` says so. */
  function watchEntryWrites(h: Harness, failing = false): { writes: number } {
    const seen = { writes: 0 };
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items) {
        seen.writes += 1;
        if (failing) {
          throw new Error("disk full");
        }
      }
      await set(items);
    };
    return seen;
  }

  it("stores what it learned every few seconds and at the end of each folder, not after every page", async () => {
    const h = await harness();
    for (let index = 0; index < 6; index += 1) {
      h.mail.put(SENT1, { recipients: [`a@domain${index}.example`], date: h.clock.now - index * DAY });
    }
    h.mail.put(SENT2, { recipients: ["b@other.example"] });
    const seen = watchEntryWrites(h);
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 7, added: 7, errors: [] });
    // Three pages in the first folder and one in the second: one write for each folder.
    expect(seen.writes).toBe(2);
    expect((await reload(h.store)).entries.size).toBe(7);
    // Once five seconds have passed, the next page is stored too.
    h.mail.put(SENT1, { recipients: ["c@third.example"] });
    h.mail.put(SENT1, { recipients: ["d@fourth.example"] });
    h.mail.put(SENT1, { recipients: ["e@fifth.example"] });
    const later = watchEntryWrites(h);
    await h.engine.scan({ from: null, to: null }, () => {
      h.clock.now += 6000;
    }, () => false);
    expect(later.writes).toBeGreaterThan(1);
  });

  it("is not complete when what it learned cannot be stored", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["a@one.example"] });
    watchEntryWrites(h, true);
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.at(-1)).toBe("disk full");
  });

  it("runs the screening sweep once, at the end", async () => {
    const h = await harness();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    // The sweep releases nothing while protection is off.
    h.state.settings.protection = true;
    h.state.settings.protectionOnAt = h.clock.now - 2 * HOUR;
    const waiting = h.mail.put(SCREEN1, { author: "a@one.example" });
    h.mail.put(SENT1, { recipients: ["a@one.example"], date: h.clock.now - 5 * DAY });
    h.mail.put(SENT1, { recipients: ["b@two.example"], date: h.clock.now - 4 * DAY });
    h.mail.put(SENT1, { recipients: ["c@three.example"], date: h.clock.now - 3 * DAY });
    await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(h.mail.ids(INBOX1)).toEqual([waiting.id]);
    expect(h.mail.moves).toHaveLength(1);
  });

  it("parses each distinct recipient value once", async () => {
    const h = await harness();
    for (let index = 0; index < 30; index += 1) {
      h.mail.put(SENT1, { recipients: ["Anna <anna@customer.example>"], ccList: index % 2 === 0 ? ["bob@partner.example"] : [], date: h.clock.now - index * DAY });
    }
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result).toMatchObject({ scanned: 30, added: 2 });
    // The author once, and each recipient value once.
    expect(h.mail.parseCalls).toBe(3);
  });

  it("reports a folder that cannot be read and continues", async () => {
    const h = await harness();
    h.state.settings.sentFoldersAdded = [{ accountId: "account1", path: "/Gone" }];
    h.mail.put(SENT2, { recipients: ["a@one.example"], date: h.clock.now - DAY });
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("/Gone");
    expect(result.added).toBe(1);
  });

  it("is not complete when the address parser fails for a message, and learns the rest", async () => {
    const h = await harness();
    h.mail.put(SENT1, { recipients: ["broken@one.example"], date: h.clock.now - DAY });
    h.mail.put(SENT1, { recipients: ["a@two.example"], date: h.clock.now - DAY });
    h.mail.put(SENT1, { recipients: ["broken@three.example"], date: h.clock.now - DAY });
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => {
      if (raw.startsWith("broken")) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    const result = await h.engine.scan({ from: null, to: null }, () => undefined, () => false);
    // One line for the folder, however many of its messages failed.
    // Said by the add-on, so that the page can say it in its language; the platform's words go to the console.
    expect(result.errors).toEqual([`/Sent: ${DIAGNOSTICS.addressesUnreadable}`]);
    expect(result.scanned).toBe(3);
    expect(h.state.entries.get(entryKey("domain", "two.example", "all"))?.list).toBe("white");
  });

  it("tries a sent message again whose recipients the parser could not read", async () => {
    const h = await harness();
    await h.engine.tick();
    h.mail.put(SENT1, { recipients: ["x@one.example"], date: h.clock.now + MINUTE });
    const parse = h.mail.parseAddresses.bind(h.mail);
    let fail = true;
    h.mail.parseAddresses = async (raw) => {
      if (fail) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "one.example", "all"))).toBe(false);
    fail = false;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "one.example", "all"))?.list).toBe("white");
  });
});

describe("a sent message whose recipients cannot be read", () => {
  async function failing(h: Harness): Promise<{ stop(): void }> {
    const parse = h.mail.parseAddresses.bind(h.mail);
    let fail = true;
    h.mail.parseAddresses = async (raw) => {
      if (fail && raw.includes("broken")) {
        throw new Error("parser failed");
      }
      return parse(raw);
    };
    return {
      stop() {
        fail = false;
      },
    };
  }

  it("holds the account's checkpoint for three watches, not its mail, then records it and says so in the Log", async () => {
    const h = await harness();
    h.protect();
    h.state.accessPoints = [accessPoint()];
    await h.engine.tick();
    const checkpoint = h.state.sentWatched.get("account1");
    await failing(h);
    // A client the user wrote to, whose address the parser cannot read, answers on the same tick.
    const sent = h.mail.put(SENT1, { recipients: ["Anna <broken-anna@client.example>"], subject: "Offer", date: h.clock.now + MINUTE });
    h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now + 2 * MINUTE });
    const other = h.mail.put(INBOX2, { author: "cold@outreach.example", date: h.clock.now + 2 * MINUTE });
    for (let watch = 1; watch < 3; watch += 1) {
      h.clock.now += 5 * MINUTE;
      await h.engine.tick();
      expect(h.state.sentWatched.get("account1")).toBe(checkpoint);
      expect(h.log().map((entry) => entry.accountId)).toEqual(["account1", "account2"]);
    }
    expect(h.mail.ids(INBOX2)).toEqual([other.id]);
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.log().slice(2)).toMatchObject([{ outcome: "error", reason: REASON_SENT_UNREADABLE, sender: "me@mycompany.example", subject: "Offer", copy: await processedId(sent) }]);
    expect(h.state.sentWatched.get("account1")).toBe(h.clock.now);
    // Recorded: it is not read again.
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.log()).toHaveLength(3);
  });

  it("keeps the moment the account was read from before its first full watch, so that the message stays in reach", async () => {
    const h = await harness();
    h.protect();
    h.state.settings.installedAt = h.clock.now - 10 * DAY;
    const parser = await failing(h);
    h.mail.put(SENT1, { recipients: ["broken@client.example"], date: h.clock.now - HOUR });
    const lastTick = h.clock.now - 2 * HOUR;
    h.state.lastTick = lastTick;
    await h.engine.tick();
    expect(h.state.sentWatched.get("account1")).toBe(lastTick);
    expect(h.state.sentWatched.get("account2")).toBe(h.clock.now);
    // Days later the parser reads it: the watch still reaches back to it and learns the client.
    h.clock.now += 3 * DAY;
    parser.stop();
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))?.list).toBe("white");
  });

  it("waits when a recipient of the user's message that a reply answers cannot be read, five times at most", async () => {
    const h = await harness();
    h.protect();
    // With replies sent to AI services: kept from them, the reply would stay local after the last try.
    h.state.settings.neverSendReplies = false;
    h.state.accessPoints = [accessPoint()];
    await failing(h);
    const mine = h.mail.put(SENT1, { recipients: ["broken@client.example"], date: h.clock.now - 30 * DAY });
    h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now + MINUTE, headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    for (let tick = 1; tick <= 4; tick += 1) {
      h.clock.now += 5 * MINUTE;
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(0);
      expect(h.log()).toEqual([]);
    }
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
  });
});

describe("test tools", () => {
  it("scores selected messages regardless of the lists, moving nothing and creating no entries", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = (_point, payload) => (payload.includes("customer.example") ? 0.1 : 0.95);
    const trusted = h.mail.put(INBOX1, { author: "anna@customer.example" });
    const unknown = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const before = h.state.entries.size;
    const summary = await h.engine.scoreSelected([trusted, unknown]);
    expect(summary).toEqual({ scored: 2, failed: 0 });
    expect(h.mail.moves).toHaveLength(0);
    expect(h.state.entries.size).toBe(before);
    expect(h.log()).toMatchObject([
      { test: true, outcome: "passed", score: 0.1, action: "none", sender: "anna@customer.example", accessPoint: "Primary" },
      { test: true, outcome: "spam", score: 0.95, action: "none", sender: "cold@outreach.example" },
    ]);
  });

  it("does not send mail of an account kept away from AI services, also in a test, and counts it as not scored", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.accountSwitches = withAccountAi(h.state.settings.accountSwitches, "account2", false);
    const kept = h.mail.put(INBOX2, { author: "cold@outreach.example" });
    const asked = h.mail.put(INBOX1, { author: "other@outreach.example" });
    h.mail.bodyReads = 0;
    expect(await h.engine.scoreSelected([kept, asked])).toEqual({ scored: 1, failed: 1 });
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.payload).toContain("From: other@outreach.example");
    expect(h.mail.bodyReads).toBe(1);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "ai-off-account", score: null, accountId: "account2", sender: "cold@outreach.example" });
    expect(h.log()[0]?.sentTo).toBeUndefined();
  });

  it("sends nothing more of a test once its account is kept away from AI services meanwhile", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    h.ai.score = async (_point: unknown, _prompt: string, _payload: string, guard?: SendGuard) => {
      h.state.settings.accountSwitches = withAccountAi(h.state.settings.accountSwitches, "account1", false);
      await sendThrough(guard);
      return 0.9;
    };
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason: "ai-off-account" }]);
    expect(h.log()[0]?.sentTo).toBeUndefined();
  });

  it("sends only the messages the user confirmed: an account that asks AI services only after the question stays left out", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    const kept = h.mail.put(INBOX2, { author: "cold@outreach.example" });
    const asked = h.mail.put(INBOX1, { author: "other@outreach.example" });
    expect(await h.engine.scoreSelected([kept, asked], { eligible: new Set([asked.id]) })).toEqual({ scored: 1, failed: 1 });
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual(["From: other@outreach.example"]);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "ai-off-account", sender: "cold@outreach.example" });
  });

  it("sends no message whose sender could not be read, and says so in the Log", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.1;
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => (raw.includes("broken") ? Promise.reject(new Error("parser failed")) : parse(raw));
    const broken = h.mail.put(INBOX1, { author: "broken" });
    // A wrapped forward: the part that names its original sender cannot be read.
    h.state.settings.forwardingMailboxes = ["office@forwarder.example"];
    h.state.refreshDerived();
    const forward = h.mail.put(INBOX1, { author: "office@forwarder.example" });
    h.mail.forwardTexts = async () => Promise.reject(new Error("offline"));
    const other = h.mail.put(INBOX1, { author: "x@unknown.example" });
    expect(await h.engine.scoreSelected([broken, forward, other])).toEqual({ scored: 1, failed: 2 });
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toMatchObject([
      { test: true, outcome: "no-verdict", reason: "unreadable", sender: "", via: "" },
      { test: true, outcome: "no-verdict", reason: "unreadable", sender: "", via: "office@forwarder.example" },
      { test: true, outcome: "passed", sender: "x@unknown.example" },
    ]);
    expect(h.log()[0]?.sentTo).toBeUndefined();
  });

  it("keeps a forward whose original sender cannot be found away from AI services in a test, when the user chose so, also meanwhile", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.forwardingMailboxes = ["office@partner.example"];
    h.state.refreshDerived();
    h.state.settings.forwardUnresolved = "never";
    const first = h.mail.put(INBOX1, { author: "office@partner.example", body: "No header block here." });
    expect(await h.engine.scoreSelected([first])).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls).toEqual([]);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "forward-unresolved", via: "office@partner.example" });

    h.state.settings.forwardUnresolved = "score";
    h.ai.score = async (_point: unknown, _prompt: string, _payload: string, guard?: SendGuard) => {
      h.state.settings.forwardUnresolved = "never";
      await sendThrough(guard);
      return 0.9;
    };
    const second = h.mail.put(INBOX1, { author: "office@partner.example", body: "Nor here." });
    expect(await h.engine.scoreSelected([second])).toEqual({ scored: 0, failed: 1 });
    expect(h.log()[1]).toMatchObject({ test: true, reason: "forward-unresolved" });
    expect(h.log()[1]?.sentTo).toBeUndefined();
  });

  it("keeps replies to the user's own messages away from AI services in a test while the user keeps them so, and learns nobody from them", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.neverSendReplies = true;
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - 30 * DAY });
    const reply = h.mail.put(INBOX1, { author: "eve@other.example", headers: { references: [`<${mine.headerMessageId}>`] } });
    const other = h.mail.put(INBOX1, { author: "cold@outreach.example", headers: { "in-reply-to": ["<never-sent@outreach.example>"] } });
    const before = h.state.entries.size;
    h.mail.bodyReads = 0;
    expect(await h.engine.scoreSelected([reply, other])).toEqual({ scored: 1, failed: 1 });
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual(["From: cold@outreach.example"]);
    expect(h.mail.bodyReads).toBe(1);
    expect(h.state.entries.size).toBe(before);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "reply-to-own", sender: "eve@other.example" });
    expect(h.log()[0]?.sentTo).toBeUndefined();

    // A lookup that fails keeps it too; switched off, the reply is sent as before.
    const find = h.mail.findByMessageId.bind(h.mail);
    h.mail.findByMessageId = () => {
      throw new Error("lookup failed");
    };
    expect(await h.engine.scoreSelected([reply])).toEqual({ scored: 0, failed: 1 });
    expect(h.log()[2]).toMatchObject({ test: true, outcome: "no-verdict", reason: "reply-unchecked" });
    h.mail.findByMessageId = find;
    h.state.settings.neverSendReplies = false;
    expect(await h.engine.scoreSelected([reply])).toEqual({ scored: 1, failed: 0 });
    expect(h.ai.calls).toHaveLength(2);

    // Switched on after the lookup was left out: the check right before the request sees it, and nothing is sent.
    h.ai.score = async (_point: unknown, _prompt: string, _payload: string, guard?: SendGuard) => {
      h.state.settings.neverSendReplies = true;
      await sendThrough(guard);
      return 0.9;
    };
    expect(await h.engine.scoreSelected([reply])).toEqual({ scored: 0, failed: 1 });
    expect(h.log().at(-1)).toMatchObject({ test: true, outcome: "no-verdict", reason: "undecided" });
    expect(h.log().at(-1)?.sentTo).toBeUndefined();
    expect(h.state.entries.size).toBe(before);
  });

  it("keeps a reply whose original message is not found away from AI services in a test while both reply switches keep it so, as filtering does", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.neverSendReplies = true;
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
    const missing = h.mail.put(INBOX1, { author: "cold@outreach.example", headers: { "in-reply-to": ["<never-sent@outreach.example>"] } });
    // A message that names no other one is no reply: it is scored.
    const plain = h.mail.put(INBOX1, { author: "new@prospect.example" });
    expect(await h.engine.scoreSelected([missing, plain])).toEqual({ scored: 1, failed: 1 });
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual(["From: new@prospect.example"]);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "reply-not-found", sender: "cold@outreach.example" });
    expect(h.log()[0]?.sentTo).toBeUndefined();
    // Without the option, or without the switch for replies, the option counting only under it, such a reply is scored.
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = false;
    expect(await h.engine.scoreSelected([missing])).toEqual({ scored: 1, failed: 0 });
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
    h.state.settings.neverSendReplies = false;
    expect(await h.engine.scoreSelected([missing])).toEqual({ scored: 1, failed: 0 });
    expect(h.ai.calls).toHaveLength(3);
    // The option ticked after the lookup: the check right before the request sees it, and nothing is sent.
    h.state.settings.neverSendReplies = true;
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = false;
    h.ai.score = async (_point: unknown, _prompt: string, _payload: string, guard?: SendGuard) => {
      (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
      await sendThrough(guard);
      return 0.9;
    };
    expect(await h.engine.scoreSelected([missing])).toEqual({ scored: 0, failed: 1 });
    expect(h.log().at(-1)).toMatchObject({ test: true, outcome: "no-verdict", reason: "undecided" });
    expect(h.log().at(-1)?.sentTo).toBeUndefined();
  });

  it("keeps a reply in a conversation with a trusted sender away from AI services in a test while the switch for replies is on", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.neverSendReplies = true;
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "sent" }, 1);
    const client = h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now - 30 * DAY });
    const reply = h.mail.put(INBOX1, { author: "eve@other.example", headers: { "in-reply-to": [`<${client.headerMessageId}>`] } });
    const before = h.state.entries.size;
    expect(await h.engine.scoreSelected([reply])).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls).toHaveLength(0);
    expect(h.state.entries.size).toBe(before);
    expect(h.log()[0]).toMatchObject({ test: true, outcome: "no-verdict", reason: "reply-in-trusted-thread", sender: "eve@other.example" });
    h.state.settings.neverSendReplies = false;
    expect(await h.engine.scoreSelected([reply])).toEqual({ scored: 1, failed: 0 });
  });

  it("sends nothing more of a test once a reset began or its service was switched off, and says that it was not decided", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint()];
    let reset = false;
    const sent: string[] = [];
    h.ai.score = async (point: AccessPoint, _prompt: string, payload: string, guard?: SendGuard) => {
      if (payload.includes("first@outreach.example")) {
        reset = true;
      }
      if (payload.includes("third@outreach.example")) {
        point.enabled = false;
      }
      await sendThrough(guard);
      sent.push(payload.split("\n")[0] ?? "");
      return 0.9;
    };
    const first = h.mail.put(INBOX1, { author: "first@outreach.example" });
    const second = h.mail.put(INBOX1, { author: "second@outreach.example" });
    expect(await h.engine.scoreSelected([first, second], { stopped: () => reset })).toEqual({ scored: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason: "undecided" }]);

    const third = h.mail.put(INBOX1, { author: "third@outreach.example" });
    expect(await h.engine.scoreSelected([third])).toEqual({ scored: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(h.log()[1]).toMatchObject({ test: true, outcome: "no-verdict", reason: "undecided" });
    expect(h.store.data["pendingDispatches"] ?? []).toEqual([]);
  });

  it("asks the services the question named in its order, and says that something changed when all of them changed since", async () => {
    const h = await harness();
    const local = accessPoint({ id: "local", name: "Local", endpoint: "http://localhost:11434/v1" });
    const cloud = accessPoint({ id: "cloud", name: "Cloud" });
    // The cloud service was moved up after the question named the local one first.
    h.state.accessPoints = [cloud, local];
    const named = (points: readonly AccessPoint[]): AccessPoint[] => ["local", "cloud"].flatMap((id) => points.filter((point) => point.id === id && point.model === "model-1"));
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    expect(await h.engine.scoreSelected([msg], { services: named })).toEqual({ scored: 1, failed: 0 });
    expect(h.ai.calls.map((call) => call.point)).toEqual(["local"]);
    // Both got another model since: nothing is sent, and the Log does not say that no service is on.
    local.model = "model-2";
    cloud.model = "model-2";
    expect(await h.engine.scoreSelected([msg], { services: named })).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()[1]).toMatchObject({ test: true, outcome: "no-verdict", reason: "undecided" });
  });

  it("logs a test without a verdict", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason: "no-ai" }]);

    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = unauthorized();
    await h.engine.scoreSelected([msg]);
    expect(h.log()[1]).toMatchObject({ test: true, outcome: "no-verdict", reason: "ai-failed", detail: "Primary: HTTP 401" });
  });

  it("asks no later service in a test once an answer was cut off, and says so", async () => {
    const h = await harness();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
    h.ai.replies = { a: new AccessPointError("cut-off", "the answer was cut off"), b: 0.1 };
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls.map((call) => call.point)).toEqual(["a", "a"]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason: "ai-cut-off", detail: "A: the answer was cut off" }]);
  });

  it("tests one access point with the built-in sample email", async () => {
    const h = await harness();
    const point = accessPoint({ needsAttention: true, cooldownUntil: 99, lastError: "HTTP 401" });
    h.state.accessPoints = [point];
    h.ai.replies["*"] = 0.97;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
    expect(h.ai.calls[0]?.payload).toContain("Subject: Quick question about your website traffic");
    expect(point).toMatchObject({ needsAttention: false, cooldownUntil: 0, lastError: "" });

    h.ai.replies["*"] = unauthorized();
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: "HTTP 401" });
    // Thunderbird could not name the permissions: the test says so, and the service is not blamed.
    const before = { ...point };
    h.ai.replies["*"] = new SendCancelled("permissions");
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: "Thunderbird could not say what Block Spam may send" });
    expect(parseDiagnostic("Thunderbird could not say what Block Spam may send")).toMatchObject({ code: "permissions-unread" });
    expect(point).toEqual(before);
  });

  it("scores the sample that is not spam too, and holds a service that gives both samples the same score above the cutoff", async () => {
    const h = await harness();
    const point = accessPoint({ type: "anthropic" });
    h.state.accessPoints = [point];
    // A service that answers 0.97 to every email.
    h.ai.replies["*"] = 0.97;
    h.ai.notSpam = null;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.97 });
    expect(h.ai.calls.map((call) => call.payload)).toEqual([SAMPLE_PAYLOAD, NOT_SPAM_SAMPLE_PAYLOAD]);
    expect(point).toMatchObject({ needsAttention: true, hold: "sample", lastError: DIAGNOSTICS.allSpam });
    expect(h.store.data.accessPoints).toEqual([point]);
    // A test whose sample that is not spam still scores above the cutoff keeps that hold, also with another score.
    h.ai.notSpam = 0.9;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.9 });
    expect(point).toMatchObject({ needsAttention: true, hold: "sample", lastError: DIAGNOSTICS.allSpam });
    // One that scores it at or below the cutoff shows that the service works again.
    h.ai.notSpam = 0.85;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.85 });
    expect(point).toMatchObject({ needsAttention: false, lastError: "" });
    expect(point.hold).toBeUndefined();
    // Scores that differ hold nothing, also above the cutoff: the page says that real mail would go to Spam.
    const other = accessPoint({ id: "ap2", type: "anthropic" });
    h.state.accessPoints = [other];
    h.ai.notSpam = 0.9;
    await h.engine.testAccessPoint(other);
    expect(other).toMatchObject({ needsAttention: false, lastError: "" });
    // The same score at or below the cutoff lets the sample spam email pass, which the page says: nothing is held.
    h.ai.replies["*"] = 0.2;
    h.ai.notSpam = null;
    await h.engine.testAccessPoint(other);
    expect(other).toMatchObject({ needsAttention: false, lastError: "" });
    // A tool hold stays as it is, and a service edited while it was tested keeps what it has.
    const held = accessPoint({ id: "ap3", type: "anthropic", needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    h.state.accessPoints = [held];
    h.ai.replies["*"] = 0.97;
    await h.engine.testAccessPoint(held);
    expect(held).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    const edited = accessPoint({ id: "ap4", type: "anthropic" });
    h.state.accessPoints = [edited];
    h.ai.notSpam = () => {
      edited.model = "model-2";
      return 0.97;
    };
    await h.engine.testAccessPoint(edited);
    expect(edited).toMatchObject({ needsAttention: false, lastError: "" });
  });

  it("holds a service whose Test fails whatever it carries, so that the next decision sends it nothing", async () => {
    const h = await harness();
    const point = accessPoint();
    h.state.accessPoints = [point];
    h.protect();
    await h.engine.tick();
    h.ai.replies["*"] = unauthorized();
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: "HTTP 401" });
    expect(point).toMatchObject({ needsAttention: true, hold: "sample", lastError: "HTTP 401" });
    expect(h.store.data.accessPoints).toEqual([point]);
    const tested = h.ai.calls.length;
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(tested);
    expect(h.log().at(-1)).toMatchObject({ outcome: "no-verdict" });

    // A failure that does not depend on the message holds; one that may pass by itself does not.
    const cases: [AccessPointError, boolean][] = [
      [new AccessPointError("setup", "HTTP 404: model_not_found", null, 404), true],
      [new AccessPointError("cut-off", DIAGNOSTICS.cutOff), true],
      // A missing sign-in already needs the user, and signing in is its remedy.
      [new AccessPointError("auth", DIAGNOSTICS.notSignedIn), false],
      [new AccessPointError("transient", "HTTP 500"), false],
      [quota(), false],
    ];
    for (const [failure, holds] of cases) {
      const other = await harness();
      const service = accessPoint({ type: "anthropic" });
      other.state.accessPoints = [service];
      other.ai.replies["*"] = failure;
      expect(await other.engine.testAccessPoint(service), failure.message).toEqual({ ok: false, error: failure.message });
      expect(service, failure.message).toMatchObject(holds ? { needsAttention: true, hold: "sample", lastError: failure.message } : { needsAttention: false, lastError: "" });
    }
    // A tool hold stays as it is, and a service edited while it was tested keeps what it has.
    const held = accessPoint({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    h.state.accessPoints = [held];
    h.ai.replies["*"] = unauthorized();
    await h.engine.testAccessPoint(held);
    expect(held).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    const edited = accessPoint();
    h.state.accessPoints = [edited];
    h.ai.replies["*"] = () => {
      edited.model = "model-2";
      throw unauthorized();
    };
    await h.engine.testAccessPoint(edited);
    expect(edited).toMatchObject({ needsAttention: false, lastError: "" });
    expect(edited.hold).toBeUndefined();
  });

  it("holds a service whose answer to the sample asks to use a tool, and keeps that hold after a sample that passes", async () => {
    const h = await harness();
    const point = accessPoint();
    h.state.accessPoints = [point];
    h.ai.replies["*"] = new AccessPointError("tool", DIAGNOSTICS.toolCall);
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: DIAGNOSTICS.toolCall });
    expect(point).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    point.cooldownUntil = 99;
    h.ai.replies["*"] = 0.97;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
    expect(point).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall, cooldownUntil: 0 });
  });

  it("keeps a hold that came while the Test ran, and changes nothing of a service edited meanwhile", async () => {
    // Another request held the service after a tool call while the sample was on its way: the passing Test keeps it.
    const h = await harness();
    const point = accessPoint();
    h.state.accessPoints = [point];
    h.ai.replies["*"] = () => {
      Object.assign(point, { needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
      return 0.97;
    };
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
    expect(point).toMatchObject({ needsAttention: true, hold: "tool", lastError: DIAGNOSTICS.toolCall });
    // Saved with another model while the sample was on its way, and held since for a failure of the new one: the Test
    // of the old one ends nothing; and a tool call of the old one holds nothing, because Save ended such a hold.
    for (const reply of [0.97, new AccessPointError("tool", DIAGNOSTICS.toolCall)]) {
      const edited = accessPoint();
      h.state.accessPoints = [edited];
      h.ai.replies["*"] = () => {
        Object.assign(edited, { model: "model-2", needsAttention: reply === 0.97, hold: reply === 0.97 ? "sample" : undefined, lastError: reply === 0.97 ? "HTTP 404" : "" });
        if (reply instanceof Error) {
          throw reply;
        }
        return reply;
      };
      await h.engine.testAccessPoint(edited);
      expect(edited, String(reply)).toMatchObject(reply === 0.97 ? { needsAttention: true, hold: "sample", lastError: "HTTP 404" } : { needsAttention: false, lastError: "" });
      expect(onToolHold(edited)).toBe(false);
    }
  });

  it("ends a hold for a failure that the sample got too when a Test passes, because the service works again", async () => {
    const h = await harness();
    const point = accessPoint({ needsAttention: true, hold: "sample", lastError: "HTTP 404: model_not_found" });
    h.state.accessPoints = [point];
    // A Test that fails keeps it.
    h.ai.replies["*"] = new AccessPointError("setup", "HTTP 404: model_not_found", null, 404);
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: "HTTP 404: model_not_found" });
    expect(point).toMatchObject({ needsAttention: true, hold: "sample" });
    h.ai.replies["*"] = 0.97;
    expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
    expect(point).toMatchObject({ needsAttention: false, lastError: "" });
    expect(point.hold).toBeUndefined();
    expect(h.store.data.accessPoints).toEqual([point]);
  });

  describe("learns the output cap of an OpenAI-compatible chat service with the sample", () => {
    /** A service that refuses the given caps with the given status, and scores the sample with any other. */
    function refusing(refused: Partial<Record<OutputCap, number>>): (point: AccessPoint, payload: string, cap?: OutputCap) => number {
      return (_point, _payload, cap) => {
        const status = cap === undefined ? undefined : refused[cap];
        if (status !== undefined) {
          throw new AccessPointError("setup", `HTTP ${status}`, null, status);
        }
        return 0.97;
      };
    }

    async function tested(refused: Partial<Record<OutputCap, number>>, partial: Partial<AccessPoint> = {}) {
      const h = await harness();
      const point = accessPoint(partial);
      h.state.accessPoints = [point];
      h.ai.replies["*"] = refusing(refused);
      const result = await h.engine.testAccessPoint(point);
      // The ladder is of the sample spam email; the sample that is not spam follows once, with the form it found.
      const caps = (sample: string) => h.ai.calls.filter((call) => call.payload === sample).map((call) => call.cap);
      return { h, point, result, tried: caps(SAMPLE_PAYLOAD), notSpam: caps(NOT_SPAM_SAMPLE_PAYLOAD) };
    }

    it("keeps the first form the service accepts, trying the next one after HTTP 400 or 422 only", async () => {
      const cases: [Partial<Record<OutputCap, number>>, OutputCap[], OutputCap][] = [
        [{}, ["completion-16000"], "completion-16000"],
        [{ "completion-16000": 400 }, ["completion-16000", "tokens-16000"], "tokens-16000"],
        [{ "completion-16000": 400, "tokens-16000": 422 }, ["completion-16000", "tokens-16000", "tokens-8192"], "tokens-8192"],
        [{ "completion-16000": 422, "tokens-16000": 400, "tokens-8192": 400 }, ["completion-16000", "tokens-16000", "tokens-8192", "none"], "none"],
      ];
      for (const [refused, order, kept] of cases) {
        const { h, point, result, tried, notSpam } = await tested(refused);
        expect(result, kept).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
        expect(tried, kept).toEqual(order);
        expect(notSpam, kept).toEqual([kept]);
        // Every request of the test is one of the built-in samples, never mail.
        expect(h.ai.calls.every((call) => call.payload === SAMPLE_PAYLOAD || call.payload === NOT_SPAM_SAMPLE_PAYLOAD), kept).toBe(true);
        expect(point.outputCap, kept).toBe(kept);
        expect((h.store.data.accessPoints as AccessPoint[])[0]?.outputCap, kept).toBe(kept);
      }
    });

    it("fails, keeping what it learned before, when every form is refused or the failure is not about the cap", async () => {
      const all = await tested({ "completion-16000": 400, "tokens-16000": 400, "tokens-8192": 400, none: 400 }, { outputCap: "tokens-16000" });
      expect(all.result).toEqual({ ok: false, error: "HTTP 400" });
      expect(all.tried).toEqual(["completion-16000", "tokens-16000", "tokens-8192", "none"]);
      expect(all.notSpam).toEqual([]);
      expect(all.point.outputCap).toBe("tokens-16000");
      // A model that does not exist, or a key that is refused: one request, and nothing learned.
      for (const status of [404, 401]) {
        const other = await tested({ "completion-16000": status });
        expect(other.result, String(status)).toEqual({ ok: false, error: `HTTP ${status}` });
        expect(other.tried, String(status)).toEqual(["completion-16000"]);
        expect(other.point.outputCap, String(status)).toBeUndefined();
      }
    });

    it("keeps the form it learned when the sample that is not spam fails afterwards", async () => {
      const h = await harness();
      const point = accessPoint();
      h.state.accessPoints = [point];
      h.ai.replies["*"] = refusing({ "completion-16000": 400 });
      h.ai.notSpam = new AccessPointError("transient", "HTTP 500");
      expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: "HTTP 500" });
      expect(point).toMatchObject({ outputCap: "tokens-16000", needsAttention: false });
      expect((h.store.data.accessPoints as AccessPoint[])[0]?.outputCap).toBe("tokens-16000");
      // A failure of that sample that does not depend on the message holds the service, as one of the first does.
      h.ai.notSpam = new AccessPointError("setup", DIAGNOSTICS.notNumber);
      expect(await h.engine.testAccessPoint(point)).toEqual({ ok: false, error: DIAGNOSTICS.notNumber });
      expect(point).toMatchObject({ needsAttention: true, hold: "sample", lastError: DIAGNOSTICS.notNumber });
    });

    it("learns no cap for other types, nor for a service edited while it was tested", async () => {
      for (const type of ["anthropic", "systemone", "openai-decisions", "chatgpt"] as const) {
        const { point, result, tried } = await tested({}, { type });
        expect(result, type).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
        expect(tried, type).toEqual([undefined]);
        expect(point.outputCap, type).toBeUndefined();
      }
      const h = await harness();
      const point = accessPoint();
      h.state.accessPoints = [point];
      h.ai.replies["*"] = () => {
        // Saved with another model while the sample was on its way: its own test learns its cap.
        point.model = "model-2";
        return 0.97;
      };
      expect(await h.engine.testAccessPoint(point)).toEqual({ ok: true, score: 0.97, notSpam: 0.05 });
      expect(point.outputCap).toBeUndefined();
    });

    it("sends mail with no cap of its own: the request reads what the service learned, and nothing is tried", async () => {
      const h = await harness();
      h.state.accessPoints = [accessPoint({ outputCap: "tokens-8192" })];
      h.protect();
      await h.engine.tick();
      h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now + MINUTE });
      h.clock.now += 5 * MINUTE;
      // The first request fails in a way that does not depend on the message: the sample that follows tries no cap either.
      let first = true;
      h.ai.replies["*"] = () => {
        if (first) {
          first = false;
          throw new AccessPointError("setup", "HTTP 400", null, 400);
        }
        return 0.1;
      };
      await h.engine.tick();
      expect(h.ai.calls.length).toBeGreaterThan(0);
      expect(h.ai.calls.map((call) => call.cap)).toEqual(h.ai.calls.map(() => undefined));
      expect(h.state.accessPoints[0]?.outputCap).toBe("tokens-8192");
    });
  });
});
