// A reply is decided at once, also when the message it answers is not found (owner decision of 2027-01-01). One that was
// moved away comes back when that message turns up within ten minutes: the user sent it from another device, and
// Thunderbird loaded its Sent folder only then.

import { describe, expect, it } from "vitest";
import { Engine } from "../../src/core/engine";
import { KEY_MOVED_REPLIES } from "../../src/core/keys";
import { entryKey } from "../../src/core/lists";
import { MOVED_REPLIES_LIMIT, MovedReplies } from "../../src/core/recent";
import type { MessageInfo } from "../../src/core/types";
import { reload } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, JUNK1, SCREEN1, SENT1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;
const PHONE = "from-phone@mycompany.example";
const SERVER = "mx.mycompany.example";
const verifiedBy = (domain: string): Record<string, string[]> => ({
  "authentication-results": [`${SERVER}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`],
  received: [`from mail.${domain} by ${SERVER}; Sat, 21 Nov 2026 13:59:00 +0000`],
});

async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.ai.replies["*"] = 0.99;
  await h.state.saveSettings();
  await h.state.saveAccessPoints();
  return h;
}

/** A reply of this sender to a message the user wrote on the phone, which Thunderbird does not hold yet, goes to Spam. */
async function moved(h: Harness, author = "anna@client.example", headers: Record<string, string[]> = {}): Promise<MessageInfo> {
  const reply = h.mail.put(INBOX1, { author, date: h.clock.now - MINUTE, headers: { ...headers, "in-reply-to": [`<${PHONE}>`] } });
  await h.engine.tick();
  expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
  return reply;
}

/** Thunderbird loads the Sent folder that holds the user's message. */
function sentLoads(h: Harness, recipient = "anna@client.example"): void {
  h.mail.put(SENT1, { author: "me@mycompany.example", recipients: [recipient], date: h.clock.now - DAY, headerMessageId: PHONE });
}

async function after(h: Harness, minutes: number): Promise<void> {
  h.clock.now += minutes * MINUTE;
  await h.engine.tick();
}

const stored = (h: Harness): unknown[] => (h.store.data[KEY_MOVED_REPLIES] ?? []) as unknown[];

describe("a reply moved to Spam before the message it answers was found", () => {
  it("comes back unread when that message turns up, and its sender is trusted instead of blocked", async () => {
    const h = await ready();
    h.state.settings.markJunkRead = true;
    const reply = await moved(h, "anna@client.example", verifiedBy("client.example"));
    expect(reply.read).toBe(true);
    // The verdict blocked her address.
    expect(h.state.entries.get(entryKey("address", "anna@client.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    await after(h, 5);
    expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
    expect(reply.read).toBe(false);
    expect(h.state.entries.get(entryKey("address", "anna@client.example", "all"))).toBeUndefined();
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white" });
    expect(h.log().at(-1)).toMatchObject({ sender: "anna@client.example", outcome: "released", action: "inbox", reason: "reply-found" });
    expect(stored(h)).toEqual([]);
    // It was decided, and is not scored again.
    await after(h, 5);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
  });

  it("comes back from a colleague the user did not write to, who is then on neither list", async () => {
    const h = await ready();
    const reply = await moved(h, "eve@other.example", verifiedBy("other.example"));
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
    expect([...h.state.entries.values()].filter((entry) => entry.value.includes("other.example"))).toEqual([]);
  });

  it("stays in Spam for such a colleague while replies are scored by the user's choice", async () => {
    const h = await ready();
    h.state.settings.neverSendReplies = false;
    const reply = await moved(h, "eve@other.example");
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
  });

  it("comes back also when the background page was unloaded meanwhile", async () => {
    const h = await ready();
    const reply = await moved(h);
    sentLoads(h);
    h.clock.now += 5 * MINUTE;
    const state = await reload(h.store, h.clock.now);
    await new Engine({ state, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now }).tick();
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
  });

  it("is looked for at one more check after ten minutes, and then no longer", async () => {
    const late = await ready();
    const reply = await moved(late);
    sentLoads(late);
    await after(late, 3 * 60);
    expect(late.mail.ids(INBOX1)).toEqual([reply.id]);

    const h = await ready();
    const spam = await moved(h);
    await after(h, 5);
    expect(stored(h)).toHaveLength(1);
    await after(h, 5);
    expect(stored(h)).toEqual([]);
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(JUNK1)).toEqual([spam.id]);
  });

  it("stays where the user wants it: blocked by hand, taken out of Spam, or with protection off or observed", async () => {
    const blocked = await ready();
    const first = await moved(blocked);
    blocked.state.addEntry({ list: "black", kind: "address", value: "anna@client.example", scope: "all", source: "manual" }, blocked.clock.now);
    sentLoads(blocked);
    await after(blocked, 5);
    expect(blocked.mail.ids(JUNK1)).toEqual([first.id]);

    const filed = await ready();
    const second = await moved(filed);
    const PROJECTS = filed.mail.addFolder({ accountId: "account1", path: "/Projects" });
    await filed.mail.move([second.id], PROJECTS);
    sentLoads(filed);
    await after(filed, 5);
    expect(filed.mail.ids(PROJECTS)).toEqual([second.id]);

    for (const change of [{ protection: false }, { observation: true }]) {
      const h = await ready();
      const reply = await moved(h);
      Object.assign(h.state.settings, change);
      sentLoads(h);
      await after(h, 5);
      expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
    }
  });

  it("is tried again when the move back fails", async () => {
    const h = await ready();
    const reply = await moved(h);
    sentLoads(h);
    h.mail.failMoves = true;
    await after(h, 5);
    expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
    h.mail.failMoves = false;
    await after(h, 5);
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
  });

  it("comes back with the next reply of the same person, which the entry of its verdict moved", async () => {
    const h = await ready();
    const first = await moved(h, "anna@client.example", verifiedBy("client.example"));
    const second = h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now - MINUTE, headers: { ...verifiedBy("client.example"), "in-reply-to": [`<${PHONE}>`] } });
    await h.engine.tick();
    expect(h.log().at(-1)).toMatchObject({ outcome: "blocked", action: "junk" });
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(JUNK1)).toEqual([]);
    expect(h.mail.ids(INBOX1).sort()).toEqual([first.id, second.id].sort());
  });

  it("leaves the blocks that verdicts on other messages made, and stays in Spam behind them", async () => {
    const h = await ready();
    // Nobody verified the sender: the reply went to Spam, and nobody was listed.
    const reply = await moved(h, "eve@other.example");
    h.mail.put(INBOX1, { author: "eve@other.example", date: h.clock.now - MINUTE, headers: verifiedBy("other.example") });
    await h.engine.tick();
    const key = entryKey("address", "eve@other.example", "all");
    expect(h.state.entries.get(key)).toMatchObject({ list: "black", source: "ai" });
    sentLoads(h);
    await after(h, 5);
    expect(h.state.entries.get(key)).toMatchObject({ list: "black", source: "ai" });
    expect(h.mail.ids(JUNK1)).toContain(reply.id);
  });

  it("keeps the entry of its verdict while the move back fails", async () => {
    const h = await ready();
    await moved(h, "eve@other.example", verifiedBy("other.example"));
    sentLoads(h);
    h.mail.failMoves = true;
    await after(h, 5);
    expect(h.state.entries.get(entryKey("address", "eve@other.example", "all"))).toMatchObject({ list: "black", source: "ai" });
  });

  it("is searched for a few times a minute at most, however many references it names", async () => {
    const h = await ready();
    const references = Array.from({ length: 30 }, (_item, index) => `<r${index}@other.example>`).join(" ");
    await moved(h, "eve@other.example", { references: [references] });
    // In-Reply-To and ten references, in both accounts.
    expect(h.mail.idSearches).toBe(22);
    h.clock.now += 2 * MINUTE;
    await h.engine.tick();
    const after = h.mail.idSearches;
    h.clock.now += 2000;
    await h.engine.tick();
    expect(h.mail.idSearches).toBe(after);
  });

  it("is not kept from the AI service by ten copies of the Message-ID it names", async () => {
    const h = await ready();
    const TRASH = h.mail.addFolder({ accountId: "account1", path: "/Trash" });
    for (let index = 0; index < 12; index += 1) {
      h.mail.put(TRASH, { author: "eve@other.example", headerMessageId: PHONE, date: h.clock.now - DAY });
    }
    await moved(h, "eve@other.example");
  });

  it("comes back from the screening folder too", async () => {
    const h = await ready();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    h.state.settings.noVerdictAction = "screening";
    h.state.accessPoints = [];
    const reply = h.mail.put(INBOX1, { author: "eve@other.example", date: h.clock.now - MINUTE, headers: { "in-reply-to": [`<${PHONE}>`] } });
    await h.engine.tick();
    expect(h.mail.ids(SCREEN1)).toEqual([reply.id]);
    sentLoads(h);
    await after(h, 5);
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
  });

  it("is not noted for spam that answers nothing, or that the black list decided", async () => {
    const h = await ready();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now - MINUTE });
    h.mail.put(INBOX1, { author: "x@blocked.example", date: h.clock.now - MINUTE, headers: { "in-reply-to": [`<${PHONE}>`] } });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toHaveLength(2);
    expect(stored(h)).toEqual([]);
  });
});

it("the record of moved replies is read leniently and keeps its limit", () => {
  const record = new MovedReplies();
  const item = (copy: string, time: number) => ({ accountId: "account1", messageId: "m@x.example", copy, time, markedRead: false });
  record.load([item("a", 5 * DAY), item("old", 1), { copy: "b" }, null, "text"], 5 * DAY);
  expect(record.all().map((one) => one.copy)).toEqual(["a"]);
  for (let index = 0; index < MOVED_REPLIES_LIMIT; index += 1) {
    record.add(item(`n${index}`, 5 * DAY));
  }
  expect(record.all()).toHaveLength(MOVED_REPLIES_LIMIT);
  expect(record.all().some((one) => one.copy === "a")).toBe(false);
  record.load({ not: "a list" }, 1);
  expect(record.all()).toEqual([]);
});

describe("a move that Thunderbird refuses", () => {
  async function refusing(times: number, renumber = false): Promise<Harness> {
    const h = await ready();
    const move = h.mail.move.bind(h.mail);
    let left = times;
    h.mail.move = async (ids, target) => {
      if (left > 0) {
        left -= 1;
        if (renumber) {
          for (const message of h.mail.folders.get(`${INBOX1.accountId} ${INBOX1.path}`)?.messages ?? []) {
            message.id += 10_000;
          }
        }
        throw new Error("Message not found");
      }
      return move(ids, target);
    };
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now - MINUTE });
    await h.engine.tick();
    return h;
  }

  it("is tried again within seconds, also when Thunderbird gave the message a new id", async () => {
    for (const renumber of [false, true]) {
      const h = await refusing(1, renumber);
      expect(h.mail.ids(INBOX1)).toEqual([]);
      expect(h.mail.ids(JUNK1)).toHaveLength(1);
      expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk" }]);
    }
  });

  it("is given up after four tries, and the Log says so", async () => {
    const h = await refusing(4);
    expect(h.mail.ids(INBOX1)).toHaveLength(1);
    expect(h.log()).toMatchObject([{ reason: "move-failed" }]);
  });
});
