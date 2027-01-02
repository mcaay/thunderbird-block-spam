// A message whose decision was put off is found again at each of its tries, whatever date its sender wrote: by what the
// record of tries keeps about it, and not by the date window of a check.

import { describe, expect, it } from "vitest";
import { Engine } from "../../src/core/engine";
import { KEY_TRIES } from "../../src/core/keys";
import { MessageTries, TRIES_KEEP_DAYS, TRIES_LIMIT, UNREAD_MS, UNREADABLE_WAITS_MS } from "../../src/core/recent";
import type { FolderRef, MessageInfo } from "../../src/core/types";
import { ReadTimedOut } from "../../src/core/ports";
import { reload } from "../helpers/fakes";
import type { FakeMessage } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, INBOX2, JUNK1, JUNK2, sendThrough } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const MORE1: FolderRef = { accountId: "account1", path: "/Customers" };

/** Protection on for 10 days, a service that says spam, and a check a moment ago. */
async function ready(atOnce = 1): Promise<Harness> {
  const h = await harness({}, atOnce);
  h.protect();
  h.clock.now += 10 * DAY;
  h.ai.replies["*"] = 0.97;
  const score = h.ai.score.bind(h.ai);
  h.ai.score = async (point, prompt, payload, guard, cap) => {
    await sendThrough(guard); // Right before it goes, the other add-ons are asked.
    return score(point, prompt, payload, guard, cap);
  };
  h.state.accessPoints = [accessPoint()];
  await h.state.saveSettings();
  await h.state.saveAccessPoints();
  await h.engine.tick();
  h.clock.now += MINUTE;
  return h;
}

/** A start of Thunderbird: the state as it was stored, and every message under the number that the next one had before. */
async function restarted(h: Harness): Promise<Harness> {
  [...h.mail.folders.values()].flatMap((folder) => folder.messages).forEach((message) => (message.id += 1));
  const state = await reload(h.store, h.clock.now);
  const engine = new Engine({
    state,
    mail: h.mail,
    ai: h.ai,
    routeApproved: () => true,
    exclusion: async () => h.others.answer,
    now: () => h.clock.now,
    soon: (ms) => h.soon.push(ms),
    warn: (message) => h.warnings.push(message),
  });
  return { ...h, state, engine };
}

const received = (time: number): Record<string, string[]> => ({ received: [`from mail.sender.example by mx.mycompany.example; ${new Date(time).toUTCString()}`] });
const spam = (h: Harness, date: number, more: Partial<FakeMessage> = {}): FakeMessage => h.mail.put(INBOX1, { author: "x@prospect.example", date, headers: received(h.clock.now), ...more });
const arrives = (h: Harness, message: MessageInfo, folder = INBOX1): Promise<void> =>
  h.engine.handleNewMail(
    folder,
    (async function* () {
      yield [message];
    })(),
  );
/** Another add-on does not answer whether the sender is excluded: the decision is put off. */
const silent = (h: Harness, is: boolean): void => {
  h.others.answer = is ? { is: "silent", by: "AI Translator" } : null;
};
const after = async (h: Harness, wait: number): Promise<void> => {
  h.clock.now += wait;
  await h.engine.tick();
};

describe.each([
  ["3 days before it arrived", -3 * DAY],
  ["in 2020", Date.UTC(2020, 0, 1) - Date.UTC(2026, 11, 1)],
  ["3 days after it arrived", 3 * DAY],
  ["a year ahead", 365 * DAY],
  ["when it arrived", 0],
])("a message dated %s whose decision was put off", (_name, off) => {
  it("is decided at the check after 3 seconds", async () => {
    const h = await ready();
    silent(h, true);
    const message = spam(h, h.clock.now + off);
    await arrives(h, message);
    expect(h.soon).toEqual([3 * SECOND]);
    silent(h, false);
    await after(h, 3 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk" }]);
    expect(h.store.data[KEY_TRIES]).toEqual([]);
  });

  it("is tried after 3 seconds, 15 seconds and at each periodic check, and decided at the one that can", async () => {
    const h = await ready();
    silent(h, true);
    const message = spam(h, h.clock.now + off);
    await arrives(h, message);
    for (const wait of [3 * SECOND, 15 * SECOND]) {
      const asked = h.others.asked.length;
      await after(h, wait);
      expect(h.others.asked.length).toBeGreaterThan(asked);
    }
    expect(h.soon).toEqual([3 * SECOND, 15 * SECOND]);
    expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    silent(h, false);
    await after(h, 5 * MINUTE);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is found after a start of Thunderbird, which gave its number to another message", async () => {
    let h = await ready();
    silent(h, true);
    const message = spam(h, h.clock.now + off);
    const other = h.mail.put(INBOX1, { author: "anna@customer.example", date: h.clock.now - 20 * DAY });
    await arrives(h, message);
    h = await restarted(h);
    silent(h, false);
    await after(h, MINUTE);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(h.mail.ids(INBOX1)).toEqual([other.id]);
  });

  it("is tried at each of the eight tries when it cannot be read, and then decided", async () => {
    const h = await ready();
    h.mail.failBody = true;
    const message = spam(h, h.clock.now + off);
    await arrives(h, message);
    for (const wait of UNREADABLE_WAITS_MS) {
      expect(h.log()).toEqual([]);
      const reads = h.mail.bodyReads;
      await after(h, wait);
      expect(h.mail.bodyReads).toBeGreaterThan(reads);
    }
    expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk", reason: "ai-text-unread" }]);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is decided at the first try that can read it", async () => {
    const h = await ready();
    h.mail.failBody = true;
    const message = spam(h, h.clock.now + off);
    await arrives(h, message);
    await after(h, 3 * SECOND);
    h.mail.failBody = false;
    await after(h, 15 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is decided once the exclusions of another computer can be read", async () => {
    const h = await ready();
    h.others.answer = { is: "silent", by: "AI Translator", elsewhere: true };
    const message = spam(h, h.clock.now + off);
    await arrives(h, message);
    expect(h.soon).toEqual([UNREAD_MS]);
    silent(h, false);
    await after(h, 20 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });
});

describe("a waiting message outside the dates a check reads", () => {
  /** One that waits, dated 3 days back. */
  async function waiting(atOnce = 1): Promise<{ h: Harness; message: FakeMessage }> {
    const h = await ready(atOnce);
    silent(h, true);
    const message = spam(h, h.clock.now - 3 * DAY);
    await arrives(h, message);
    silent(h, false);
    return { h, message };
  }

  it("is found by its number, without a search and without a read of the folder", async () => {
    const { h, message } = await waiting();
    const all = h.mail.allMessages.bind(h.mail);
    const lists: string[] = [];
    h.mail.allMessages = (folder) => (lists.push(folder.path), all(folder));
    const since = h.mail.messagesSince.bind(h.mail);
    const queries: [string, number][] = [];
    h.mail.messagesSince = (folder, from, until) => (queries.push([folder.path, from]), since(folder, from, until));
    await after(h, 3 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(lists).toEqual([]);
    expect(h.mail.idSearches).toBe(0);
    // The Inboxes and the Sent folders of the two accounts, as at every check.
    expect(queries).toHaveLength(4);
  });

  it("is still found when loading it changed its size by more than a line break", async () => {
    const h = await ready();
    silent(h, true);
    const message = spam(h, h.clock.now - 3 * DAY, { size: 1000, loadedSize: 1700 });
    await arrives(h, { ...message });
    await after(h, 3 * SECOND);
    silent(h, false);
    await after(h, 15 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(h.log()).toHaveLength(1);
    expect(h.store.data[KEY_TRIES]).toEqual([]);
  });

  it("is found in another monitored folder it was moved to, and no longer looked for once it left them all", async () => {
    for (const to of [MORE1, { accountId: "account1", path: "/Archive" }]) {
      const { h, message } = await waiting();
      h.mail.addFolder(to);
      h.state.settings.monitoredFoldersAdded = [MORE1];
      await h.mail.move([message.id], to);
      message.id += 100_000; // Thunderbird numbers a moved message anew.
      await after(h, 3 * SECOND);
      expect(h.mail.ids(JUNK1)).toEqual(to === MORE1 ? [message.id] : []);
      expect(h.store.data[KEY_TRIES]).toEqual(to === MORE1 ? [] : [[expect.any(String), expect.any(Number), { exclusion: 1 }]]);
      const reads = h.mail.headerReads;
      await after(h, 15 * SECOND);
      expect(h.mail.headerReads).toBe(reads);
    }
  });

  it("stays looked for while its folder cannot be read", async () => {
    let { h, message } = await waiting();
    h = await restarted(h);
    const since = h.mail.messagesSince.bind(h.mail);
    h.mail.messagesSince = () => {
      throw new Error("the folder is being compacted");
    };
    await after(h, 3 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([]);
    h.mail.messagesSince = since;
    await after(h, 15 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is left alone when protection, or its account, was switched off and on again since", async () => {
    for (const switched of ["protection", "account"]) {
      const { h, message } = await waiting();
      h.clock.now += MINUTE;
      if (switched === "protection") {
        h.protect();
      } else {
        h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: h.clock.now }];
      }
      await after(h, MINUTE);
      await after(h, 5 * MINUTE);
      expect(h.mail.ids(INBOX1)).toEqual([message.id]);
      expect(h.log()).toEqual([]);
    }
  });

  it("is not touched while its account waits for a scan, and decided once it is protected from the earlier moment again", async () => {
    for (const off of [-3 * DAY, 3 * DAY]) {
      const h = await ready();
      const from = h.clock.now - HOUR;
      silent(h, true);
      const message = spam(h, h.clock.now + off);
      await arrives(h, message);
      silent(h, false);
      h.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: h.clock.now, scan: "waiting", since: from }];
      await after(h, 3 * SECOND);
      expect(h.mail.ids(INBOX1)).toEqual([message.id]);
      h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: from }];
      await after(h, 15 * SECOND);
      expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    }
  });

  it("stays new mail when it reached the server over a month ago and Thunderbird only now", async () => {
    const h = await ready();
    h.state.settings.protectionOnAt = h.clock.now - 60 * DAY;
    silent(h, true);
    const message = spam(h, h.clock.now - 40 * DAY, { fresh: true, headers: received(h.clock.now - 40 * DAY) });
    await arrives(h, message);
    silent(h, false);
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is moved at once when its sender is blocked by hand while it cannot be read", async () => {
    const h = await ready();
    h.mail.failBody = true;
    const message = spam(h, h.clock.now - 3 * DAY);
    await arrives(h, message);
    await after(h, 3 * SECOND);
    await after(h, 15 * SECOND);
    await after(h, 5 * MINUTE);
    h.state.addEntry({ list: "black", kind: "address", value: "x@prospect.example", scope: "all", source: "manual" }, 1);
    await after(h, 5 * SECOND);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is decided once when it comes into the dates a check reads, and when several are decided at once", async () => {
    const { h, message } = await waiting(4);
    silent(h, true);
    const ahead = h.mail.put(INBOX2, { author: "y@prospect.example", date: h.clock.now + DAY + MINUTE, headers: received(h.clock.now) });
    await arrives(h, ahead, INBOX2);
    silent(h, false);
    await after(h, 5 * MINUTE);
    expect([h.mail.ids(JUNK1), h.mail.ids(JUNK2)]).toEqual([[message.id], [ahead.id]]);
    expect(h.log()).toHaveLength(2);
    expect(h.ai.calls).toHaveLength(2);
  });
});

describe("mail whose notice was missed, dated outside the dates a check reads", () => {
  it.each([-3 * DAY, -400 * DAY, 3 * DAY])("is found at the next check while Thunderbird marks it as new", async (off) => {
    const h = await ready();
    const message = spam(h, h.clock.now + off, { fresh: true });
    await after(h, 4 * MINUTE);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
  });

  it("is waited for like any other when its headers cannot be read yet", async () => {
    for (const notice of [false, true]) {
      const h = await ready();
      // Dated before protection was switched on: only its headers tell that it arrived after.
      const message = spam(h, h.clock.now - 400 * DAY, { fresh: !notice });
      const headers = h.mail.headers.bind(h.mail);
      h.mail.headers = async () => {
        throw new Error("Timed out reading message headers");
      };
      await (notice ? arrives(h, message) : h.engine.tick());
      expect(h.soon).toEqual([3 * SECOND]);
      await after(h, 3 * SECOND);
      expect(h.soon).toEqual([3 * SECOND, 15 * SECOND]);
      h.mail.headers = headers;
      await after(h, 15 * SECOND);
      expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    }
  });

  it("is left where it is after the last try, and the Log says that its arrival never became known", async () => {
    const h = await ready();
    const message = spam(h, h.clock.now - 400 * DAY, { fresh: true });
    const headers = h.mail.headers.bind(h.mail);
    let reads = 0;
    h.mail.headers = async () => {
      reads += 1;
      throw new ReadTimedOut("Timed out reading message headers");
    };
    await h.engine.tick();
    for (const wait of UNREADABLE_WAITS_MS) {
      expect(h.log()).toEqual([]);
      await after(h, wait);
    }
    expect(reads).toBe(UNREADABLE_WAITS_MS.length + 1);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "arrival-unread", sender: message.author.replace(/^.*<|>$/g, ""), subject: message.subject }]);
    expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    // Decided: it is not looked at again, also when its headers can be read later.
    h.mail.headers = headers;
    await after(h, DAY);
    expect(h.log()).toHaveLength(1);
    expect(h.ai.calls).toEqual([]);
  });

  it("is left alone when it arrived before protection was switched on, and is not read again", async () => {
    const h = await ready();
    const message = spam(h, h.clock.now - 400 * DAY, { fresh: true, headers: received(h.clock.now - 30 * DAY) });
    await after(h, 4 * MINUTE);
    const reads = h.mail.headerReads;
    spam(h, h.clock.now, { fresh: true });
    await after(h, 5 * MINUTE);
    expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    expect(h.mail.headerReads).toBe(reads + 1);
  });
});

describe("the stored places of waiting messages", () => {
  const place = { folder: INBOX1, date: 1, messageId: 7, since: 1000, also: [], byArrival: false };

  it("are kept with the tries, and go when the message is decided, under any of its identities", () => {
    const tries = new MessageTries();
    tries.wait(["a", "b"], place);
    tries.last("a", "exclusion", 5, 1000);
    tries.wait(["c"], place);
    const stored = tries.changes(1000);
    const again = new MessageTries();
    again.load(structuredClone(stored), 1000);
    expect([...again.places()]).toEqual([
      ["a", { ...place, also: ["b"] }],
      ["c", place],
    ]);
    again.forget("b", ["exclusion"]);
    again.forget("c", ["exclusion"]);
    expect([...again.places()]).toEqual([]);
    expect(again.changes(1000)).toEqual([]);
  });

  it("go on counting when loading the message changed its identity", () => {
    const tries = new MessageTries();
    tries.last("a", "unreadable", 8, 1000);
    tries.wait(["a", "b"], place);
    tries.last("b", "unreadable", 8, 2000);
    tries.wait(["b"], { ...place, messageId: 8, since: 2000 });
    expect(tries.changes(2000)).toEqual([["b", 2000, { unreadable: 2 }, { ...place, messageId: 8 }]]);
  });

  it("are read leniently, dropped with age, and limited in number", () => {
    const tries = new MessageTries();
    tries.load(
      [
        ["a", 1000, {}, place],
        ["b", 1000, { exclusion: 1 }, { ...place, folder: null }],
        ["c", 1000, {}, { ...place, date: "1" }],
        ["d", 1000, {}],
      ],
      1000,
    );
    expect([...tries.places()].map(([id]) => id)).toEqual(["a"]);
    expect(tries.changes(1000 + TRIES_KEEP_DAYS * DAY + 1)).toEqual([]);
    for (let index = 0; index <= TRIES_LIMIT; index += 1) {
      tries.wait([`m${index}`], place);
    }
    expect([...tries.places()]).toHaveLength(TRIES_LIMIT);
  });
});
