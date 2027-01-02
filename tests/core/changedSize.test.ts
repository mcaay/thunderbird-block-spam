// Thunderbird lists a new message with the size the server names and replaces it, once it has loaded the message, by the
// bytes it counted: 2 more when the last line has no line break, any number when the server names a wrong size. It stays
// the same message: a refused move is tried again, and it is decided once.

import { describe, expect, it } from "vitest";
import { validateLogEntry } from "../../src/core/log";
import { processedId } from "../../src/core/processed";
import { reload } from "../helpers/fakes";
import type { FakeMessage } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, JUNK1, SENT1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;
/** As Thunderbird counts a message of 1,000 bytes without a last line break, and as it corrects a server that estimates. */
const LOADED = [1002, 1742, 655];

async function ready(score = 0.99): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.ai.replies["*"] = score;
  await h.state.saveSettings();
  await h.state.saveAccessPoints();
  return h;
}

/** Lets `meanwhile` happen at the first move, which Thunderbird refuses. */
function refuseOnce(h: Harness, meanwhile: () => void = () => undefined): void {
  const move = h.mail.move.bind(h.mail);
  let refused = false;
  h.mail.move = async (ids, target) => {
    if (!refused) {
      refused = true;
      meanwhile();
      throw new Error("Message not found");
    }
    return move(ids, target);
  };
}

const spam = (h: Harness, more: Partial<FakeMessage> = {}): FakeMessage =>
  h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now - MINUTE, headerMessageId: "spam@test", ...more });

describe("a refused move of a message whose size changed", () => {
  it("is tried again, by the periodic check and for new mail", async () => {
    for (const loadedSize of LOADED) {
      for (const fast of [false, true]) {
        const h = await ready();
        const msg = spam(h, { loadedSize });
        refuseOnce(h);
        await (fast ? h.engine.handleNewMail(INBOX1, h.mail.allMessages(INBOX1)) : h.engine.tick());
        expect(h.mail.ids(INBOX1)).toEqual([]);
        expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
        expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk" }]);
      }
    }
  });

  it("is tried again also under a new id, when only a last line break makes the difference", async () => {
    const h = await ready();
    const msg = spam(h, { loadedSize: 1002 });
    refuseOnce(h, () => (msg.id += 10_000));
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
  });

  it("never moves another message: one that took the place or the id, or that copies all but the size", async () => {
    const others: Partial<FakeMessage>[] = [{ size: 1700 }, { size: 999 }, { author: "anna@client.example" }, { date: 5 }, { headerMessageId: "other@test" }];
    for (const other of others) {
      for (const sameId of [false, true]) {
        if (sameId && other.size !== undefined) {
          continue; // The same id, Message-ID, author and date: that is the message.
        }
        const h = await ready();
        const msg = spam(h);
        refuseOnce(h, () => {
          h.mail.folder(INBOX1).messages.length = 0;
          spam(h, { date: msg.date, ...other, ...(sameId ? { id: msg.id } : {}) });
        });
        await h.engine.tick();
        expect(h.mail.ids(INBOX1)).toHaveLength(1);
        expect(h.mail.ids(JUNK1)).toEqual([]);
      }
    }
  });
});

describe("a message whose size changed", () => {
  it("is decided once, also after a restart and when new mail and a check meet at it", async () => {
    for (const loadedSize of LOADED) {
      const h = await ready(0.01);
      spam(h, { loadedSize });
      await Promise.all([h.engine.handleNewMail(INBOX1, h.mail.allMessages(INBOX1)), h.engine.tick()]);
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(1);
      expect(h.log()).toHaveLength(1);
      const state = await reload(h.store, h.clock.now);
      const [listed] = h.mail.folder(INBOX1).messages;
      expect(listed?.size).toBe(loadedSize);
      expect(state.isProcessed("in", await processedId(listed as FakeMessage))).toBe(true);
    }
  });

  it("is not decided again when a version before this one recorded it with the size the server named", async () => {
    const h = await ready();
    const msg = spam(h);
    await h.state.markProcessedMany("in", [await processedId(msg)], h.clock.now);
    msg.size = 1002;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    // Another message that copies all but the size is decided.
    msg.size = 1700;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
  });

  it("is found by the record of it: from the Log, and when a moved reply comes back", async () => {
    for (const [listed, later] of [[1000, 1002], [1002, 1000]] as const) {
      const h = await ready();
      const reply = spam(h, { author: "anna@client.example", size: listed, headers: { "in-reply-to": ["<phone@mycompany.example>"] } });
      await h.engine.tick();
      expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
      reply.size = later;
      const entry = h.log()[0];
      expect(await h.engine.findMessage({ accountId: "account1", messageId: "spam@test", copy: entry?.copy ?? "" })).toMatchObject({ id: reply.id });
      expect((await h.engine.describeSender(reply)).copies).toContain(entry?.copy);
      h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - DAY, headerMessageId: "phone@mycompany.example" });
      h.clock.now += MINUTE;
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
    }
  });

  it("is found by either size its server and Thunderbird gave it: when a moved reply comes back, from the Log, and by every Undo", async () => {
    for (const later of [1000, 1742]) {
      for (const headerMessageId of ["spam@test", ""]) {
        const h = await ready();
        const reply = spam(h, { author: "anna@client.example", loadedSize: 1742, headerMessageId, headers: { "in-reply-to": ["<phone@mycompany.example>"] } });
        const msg = reply;
        /** Thunderbird lists it in its new folder with the one size or the other. */
        const listed = (): void => void Object.assign(msg, { size: later, loadedSize: later });
        await h.engine.tick();
        expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
        listed();
        // As it is stored, and read again after a restart.
        const state = await reload(h.store, h.clock.now);
        expect(state.movedReplies.all()).toEqual(h.state.movedReplies.all());
        const entry = validateLogEntry(structuredClone(h.log()[0]), "entry");
        if (headerMessageId !== "") {
          expect(await h.engine.findMessage(entry)).toMatchObject({ id: msg.id });
        }
        const trusted = await h.engine.runLogAction(entry, "trust");
        expect(trusted.move).toBe("moved");
        Object.assign(msg, { size: later === 1000 ? 1742 : 1000, loadedSize: undefined });
        expect(await h.engine.undoLogAction(trusted.undo)).toMatchObject({ move: "moved" });
        expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
        listed();
        h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - DAY, headerMessageId: "phone@mycompany.example" });
        h.clock.now += MINUTE;
        await h.engine.tick();
        expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      }
    }
  });

  it("is found by Undo of a command that loaded it", async () => {
    for (const later of [1000, 1742]) {
      const h = await ready();
      const msg = spam(h, { loadedSize: 1742 });
      const { undo } = await h.engine.runCommand("block-address", [{ ...msg }]);
      expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
      Object.assign(msg, { size: later });
      expect(await h.engine.undoCommand(undo)).toMatchObject({ moved: 1 });
    }
  });

  it("is not moved by its record when another message has its other size", async () => {
    const h = await ready();
    const msg = spam(h, { loadedSize: 1742 });
    await h.engine.tick();
    h.mail.put(JUNK1, { author: msg.author, headerMessageId: msg.headerMessageId, date: msg.date, size: 1000 });
    const entry = h.log()[0];
    expect(entry).toBeDefined();
    expect(entry === undefined ? null : await h.engine.runLogAction(entry, "trust")).toMatchObject({ move: "ambiguous" });
  });

  it("does not hide the very copy of a record behind one that differs by a line break", async () => {
    const h = await ready();
    const msg = h.mail.put(JUNK1, { author: "cold@outreach.example", headerMessageId: "spam@test" });
    const near = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "spam@test", date: msg.date, size: msg.size + 2 });
    const found = async (message: FakeMessage): Promise<unknown> => h.engine.findMessage({ accountId: "account1", messageId: "spam@test", copy: await processedId(message) });
    expect(await found(msg)).toMatchObject({ id: msg.id });
    expect(await found(near)).toMatchObject({ id: near.id });
  });
});
