// Undo for the four commands, and what the popup learns about the sender of the selected message.

import { describe, expect, it } from "vitest";
import { undoneEntries } from "../../src/core/commands";
import { fittingAction } from "../../src/core/logAction";
import { KEY_ENTRIES } from "../../src/core/keys";
import { entryKey } from "../../src/core/lists";
import { processedId } from "../../src/core/processed";
import type { Entry, LogEntry } from "../../src/core/types";
import { harness, INBOX1, JUNK1, SCREEN1 } from "../helpers/harness";

const entries = (h: { state: { entries: Map<string, Entry> } }): Entry[] => [...h.state.entries.values()].map((entry) => ({ ...entry }));

describe("undoing a command", () => {
  it("removes the entry a block added and moves the message back", async () => {
    const h = await harness();
    const before = entries(h);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    expect(outcome.undo).toEqual({
      remove: [entryKey("address", "cold@outreach.example", "all")],
      restore: [],
      // What the command wrote, so that Undo can tell whether the key still holds it.
      written: [h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))],
      // The exact copy that was moved, not only its Message-ID, which the sender writes.
      moves: [{ accountId: "account1", messageId: msg.headerMessageId, copy: await processedId(msg), from: INBOX1, to: JUNK1, readBefore: false }],
    });
    // The outcome says where the message is again, so that the line after Undo can name the place.
    expect(await h.engine.undoCommand(outcome.undo)).toEqual({
      moved: 1,
      notFound: 0,
      ambiguous: 0,
      failures: [],
      back: [{ place: "inbox", folder: INBOX1 }],
      entries: [{ value: "cold@outreach.example", list: null }],
      kept: [],
    });
    expect(entries(h)).toEqual(before);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.mail.ids(JUNK1)).toEqual([]);
  });

  it("puts back exactly the entries a command replaced or removed, with their source and date", async () => {
    const h = await harness();
    // The domain was blocked by the AI, one address inside it was trusted by hand.
    h.state.addEntry({ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "ai" }, 5);
    h.state.addEntry({ list: "white", kind: "address", value: "anna@outreach.example", scope: "all", source: "sent" }, 6);
    const before = entries(h);
    const msg = h.mail.put(JUNK1, { author: "mike@outreach.example" });
    // Trusting the domain moves its entry to the white list.
    const trusted = await h.engine.runCommand("trust-domain", [msg]);
    expect(trusted.undo.remove).toEqual([]);
    expect(trusted.undo.restore).toEqual([{ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "ai", addedAt: 5 }]);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    await h.engine.undoCommand(trusted.undo);
    expect(entries(h)).toEqual(before);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);

    // Blocking the address of a trusted sender removes the white entry that decided it.
    const anna = h.mail.put(INBOX1, { author: "anna@outreach.example" });
    const blocked = await h.engine.runCommand("block-address", [anna]);
    expect(h.state.entries.get(entryKey("address", "anna@outreach.example", "all"))?.list).toBe("black");
    await h.engine.undoCommand(blocked.undo);
    expect(entries(h)).toEqual(before);
  });

  it("records nothing to take back when the command changed nothing", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 5);
    const msg = h.mail.put(JUNK1, { author: "cold@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    expect(outcome.undo).toEqual({ remove: [], restore: [], written: [], moves: [] });
  });

  it("takes back a command on several messages, and leaves alone a message that was moved on since", async () => {
    const h = await harness();
    const a = h.mail.put(INBOX1, { author: "a@outreach.example" });
    const b = h.mail.put(INBOX1, { author: "b@outreach.example" });
    const outcome = await h.engine.runCommand("block-domain", [a, b]);
    expect(h.mail.ids(JUNK1)).toEqual([a.id, b.id]);
    // The user deletes one of them from Junk before pressing Undo.
    h.mail.folder(JUNK1).messages = h.mail.folder(JUNK1).messages.filter((item) => item.id !== b.id);
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 1, notFound: 1, ambiguous: 0, failures: [], back: [{ place: "inbox", folder: INBOX1 }] });
    expect(h.mail.ids(INBOX1)).toEqual([a.id]);
    expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
  });

  it("reports a move that failed and still restores the lists", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    h.mail.failMoves = true;
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, notFound: 0, ambiguous: 0, failures: ["move refused"], back: [] });
    expect(h.state.entries.size).toBe(0 + [...h.state.entries.values()].filter((entry) => entry.source === "identity").length);
  });
});

describe("what is true again after a command was taken back", () => {
  it("says for every entry which list it is on again, or that it is on neither", async () => {
    const h = await harness();
    h.state.addEntry({ list: "white", kind: "address", value: "anna@outreach.example", scope: "all", source: "sent" }, 6);
    const anna = h.mail.put(INBOX1, { author: "anna@outreach.example" });
    // Blocking the domain adds its entry and removes the white address that would still decide Anna.
    const blocked = await h.engine.runCommand("block-domain", [anna]);
    expect(undoneEntries(blocked.undo, h.state.entries)).toEqual([
      { value: "outreach.example", list: null },
      { value: "anna@outreach.example", list: "white" },
    ]);
    await h.engine.undoCommand(blocked.undo);

    // Blocking the address moves its entry to the black list: taken back, it is on the white list again.
    const moved = await h.engine.runCommand("block-address", [h.mail.put(INBOX1, { author: "anna@outreach.example" })]);
    expect(undoneEntries(moved.undo, h.state.entries)).toEqual([{ value: "anna@outreach.example", list: "white" }]);
  });

  it("names an added entry also when it was removed by hand since, and leaves out an entry of which only the source goes back", async () => {
    const h = await harness();
    const outcome = await h.engine.runCommand("block-address", [h.mail.put(INBOX1, { author: "cold@outreach.example" })]);
    h.state.removeEntry(entryKey("address", "cold@outreach.example", "all"));
    expect(undoneEntries(outcome.undo, h.state.entries)).toEqual([{ value: "cold@outreach.example", list: null }]);

    // Trusting a sender who was learned from sent mail only marks the entry as made by hand: it never leaves its list.
    h.state.addEntry({ list: "white", kind: "address", value: "anna@customer.example", scope: "all", source: "sent" }, 6);
    const trusted = await h.engine.runCommand("trust-address", [h.mail.put(INBOX1, { author: "anna@customer.example" })]);
    expect(trusted.undo.restore).toHaveLength(1);
    expect(undoneEntries(trusted.undo, h.state.entries)).toEqual([]);
  });

  it("says where a message is again: the Spam folder, the Inbox, or the folder it came from", async () => {
    const h = await harness();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    const junked = await h.engine.runCommand("trust-address", [h.mail.put(JUNK1, { author: "a@customer.example" })]);
    expect((await h.engine.undoCommand(junked.undo)).back).toEqual([{ place: "junk", folder: JUNK1 }]);
    const screened = await h.engine.runCommand("trust-address", [h.mail.put(SCREEN1, { author: "b@customer.example" })]);
    expect((await h.engine.undoCommand(screened.undo)).back).toEqual([{ place: "folder", folder: SCREEN1 }]);
  });
});

describe("the entry a command leaves in place", () => {
  it("is the entry of the other list that decides the sender and that the target beats", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "ai" }, 5);
    const msg = h.mail.put(JUNK1, { author: "mike@outreach.example" });
    const { effects } = await h.engine.describeSender(msg);
    // Trusting the address leaves the entry of the domain on the black list: the next sender of that domain is blocked again.
    expect(effects["trust-address"]?.kept).toEqual({ value: "outreach.example", list: "black" });
    // Trusting the domain moves that very entry, and a block is on the same side as the entry.
    expect(effects["trust-domain"]?.kept).toBeNull();
    expect(effects["block-address"]?.kept).toBeNull();
    expect(effects["block-domain"]?.kept).toBeNull();
  });

  it("is none when the command removes the deciding entry, or when the sender is on neither list", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "anna@customer.example" });
    expect(Object.values((await h.engine.describeSender(msg)).effects).map((effect) => effect.kept)).toEqual([null, null, null, null]);
    h.state.addEntry({ list: "white", kind: "address", value: "anna@customer.example", scope: "all", source: "sent" }, 5);
    const { effects } = await h.engine.describeSender(msg);
    // A white address beats a black domain, so the block of the domain removes it: nothing that decides is left in place.
    expect(effects["block-domain"]).toMatchObject({ lifted: [{ kind: "address", value: "anna@customer.example" }], kept: null });
    expect(effects["block-address"]?.kept).toBeNull();
  });
});

describe("what the lists say about the sender of a message", () => {
  it("names the deciding entry, the message, and the commands that would change nothing", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "mike@mail.outreach.example" });
    expect(await h.engine.describeSender(msg)).toMatchObject({
      deciding: null,
      accountId: "account1",
      messageId: msg.headerMessageId,
      copy: await processedId(msg),
      unchanged: [],
    });

    h.state.addEntry({ list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "sent" }, 5);
    const trusted = await h.engine.describeSender(msg);
    expect(trusted.deciding).toMatchObject({ list: "white", kind: "domain", value: "outreach.example" });
    // In the Inbox and already trusted: neither trust command would change anything.
    expect(trusted.unchanged).toEqual(["trust-address", "trust-domain"]);
  });

  it("still offers trust for a trusted sender whose message sits in Junk or a screening folder", async () => {
    const h = await harness();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    h.state.addEntry({ list: "white", kind: "address", value: "anna@customer.example", scope: "all", source: "manual" }, 5);
    const junked = h.mail.put(JUNK1, { author: "anna@customer.example" });
    const screened = h.mail.put(SCREEN1, { author: "anna@customer.example" });
    expect((await h.engine.describeSender(junked)).unchanged).toEqual([]);
    expect((await h.engine.describeSender(screened)).unchanged).toEqual([]);
  });

  it("offers the domain command while only the address is on the list, and block only until the message is in Junk", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 5);
    const inbox = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const junk = h.mail.put(JUNK1, { author: "cold@outreach.example" });
    // In the Inbox a block still moves the message.
    expect((await h.engine.describeSender(inbox)).unchanged).toEqual([]);
    // In Junk the address is done, the domain as a whole is not blocked yet.
    expect((await h.engine.describeSender(junk)).unchanged).toEqual(["block-address"]);
    h.state.addEntry({ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 6);
    expect((await h.engine.describeSender(junk)).unchanged).toEqual(["block-address", "block-domain"]);
  });

  it("finds the copy of a message by its identity, not by the Message-ID alone", async () => {
    const h = await harness();
    const msg = h.mail.put(JUNK1, { author: "cold@outreach.example", headerMessageId: "shared@test" });
    // Another message reuses the Message-ID, the author and the date: its size tells it apart.
    const forged = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "shared@test", date: msg.date, size: msg.size + 1 });
    const copy = await processedId(msg);
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "shared@test", copy })).toMatchObject({ id: msg.id });
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "shared@test", copy: await processedId(forged) })).toMatchObject({ id: forged.id });
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "gone@test", copy })).toBeNull();
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "" })).toBeNull();
    // An entry logged before the identity was kept: copies that differ make it unclear which one is meant.
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "shared@test" })).toBe("ambiguous");
  });

  it("opens any copy of one message, the one in the folder it was decided in first", async () => {
    const h = await harness();
    const all = h.mail.addFolder({ accountId: "account1", path: "/All Mail" });
    // Gmail shows a message in every folder of its labels: the copies share the identity.
    const archived = h.mail.put(all, { author: "anna@customer.example", headerMessageId: "one@test" });
    const inbox = h.mail.put(INBOX1, { author: "anna@customer.example", headerMessageId: "one@test", date: archived.date, size: archived.size });
    const copy = await processedId(inbox);
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "one@test", copy, folder: INBOX1 })).toMatchObject({ id: inbox.id });
    expect(await h.engine.findMessage({ accountId: "account1", messageId: "one@test", copy, folder: all })).toMatchObject({ id: archived.id });
    expect([inbox.id, archived.id]).toContain((await h.engine.findMessage({ accountId: "account1", messageId: "one@test", copy }) as { id: number }).id);
    // Also for an entry logged before the identity was kept.
    expect([inbox.id, archived.id]).toContain((await h.engine.findMessage({ accountId: "account1", messageId: "one@test" }) as { id: number }).id);
  });
});

describe("undo that checks what is there now", () => {
  it("leaves an entry alone that was changed since, says so, and still takes back the rest", async () => {
    const h = await harness();
    h.state.addEntry({ list: "white", kind: "address", value: "anna@outreach.example", scope: "all", source: "sent" }, 6);
    const anna = h.mail.put(INBOX1, { author: "anna@outreach.example" });
    // Blocking the domain adds its entry and removes the white address that would still decide Anna.
    const blocked = await h.engine.runCommand("block-domain", [anna]);
    // Later the user trusts the domain by hand: the newer decision.
    h.state.addEntry({ list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 9);
    const outcome = await h.engine.undoCommand(blocked.undo);
    expect(outcome.kept).toEqual(["outreach.example"]);
    expect(outcome.entries).toEqual([{ value: "anna@outreach.example", list: "white" }]);
    expect(h.state.entries.get(entryKey("domain", "outreach.example", "all"))).toMatchObject({ list: "white", addedAt: 9 });
    expect(h.state.entries.get(entryKey("address", "anna@outreach.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.mail.ids(INBOX1)).toEqual([anna.id]);
  });

  it("puts nothing back over an entry that learning or the user put there since", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    // Removed by hand and then learned from sent mail.
    h.state.removeEntry(entryKey("address", "cold@outreach.example", "all"));
    h.state.addEntry({ list: "white", kind: "address", value: "cold@outreach.example", scope: "all", source: "sent" }, 9);
    const undone = await h.engine.undoCommand(outcome.undo);
    expect(undone.kept).toEqual(["cold@outreach.example"]);
    expect(h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("knows what the command wrote from the moment of the change, also when the entry changes while it is stored", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const key = entryKey("address", "cold@outreach.example", "all");
    // While the block is being written, the sender is trusted by hand elsewhere: the newer decision.
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items && h.state.entries.get(key)?.list === "black") {
        h.state.addEntry({ list: "white", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 9);
      }
      await set(items);
    };
    const outcome = await h.engine.runCommand("block-address", [msg]);
    h.store.set = set;
    expect(outcome.undo.written).toEqual([{ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual", addedAt: h.clock.now }]);
    const undone = await h.engine.undoCommand(outcome.undo);
    expect(undone.kept).toEqual(["cold@outreach.example"]);
    expect(undone.entries).toEqual([]);
    expect(h.state.entries.get(key)).toMatchObject({ list: "white", addedAt: 9 });
  });

  it("knows what a log action wrote from the moment of the change, also when the entry changes while it is stored", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 2);
    const msg = h.mail.put(JUNK1, { author: "cold@outreach.example" });
    const key = entryKey("address", "cold@outreach.example", "all");
    // While the trust is being written, the sender is blocked by hand again elsewhere: the newer decision.
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items && h.state.entries.get(key)?.list === "white") {
        h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 9);
      }
      await set(items);
    };
    const logged: LogEntry = {
      time: 1,
      accountId: "account1",
      account: "Work",
      sender: "cold@outreach.example",
      via: "",
      subject: "",
      outcome: "blocked",
      action: "junk",
      score: null,
      accessPoint: "",
      reason: "black-address",
      detail: "cold@outreach.example [all]",
      observed: false,
      test: false,
      messageId: msg.headerMessageId,
    };
    const outcome = await h.engine.runLogAction(logged, "trust");
    h.store.set = set;
    expect(outcome.undo.written).toMatchObject([{ list: "white", value: "cold@outreach.example" }]);
    expect((await h.engine.undoLogAction(outcome.undo)).kept).toEqual(["cold@outreach.example"]);
    expect(h.state.entries.get(key)).toMatchObject({ list: "black", addedAt: 9 });
  });

  it("puts the lists back when Undo cannot be stored, but leaves an entry that changed again meanwhile", async () => {
    const h = await harness();
    const cold = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const spam = h.mail.put(INBOX1, { author: "spam@other.example" });
    const outcome = await h.engine.runCommand("block-address", [cold, spam]);
    const coldKey = entryKey("address", "cold@outreach.example", "all");
    const spamKey = entryKey("address", "spam@other.example", "all");
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items) {
        // While the Undo is being written, the user trusts one of the senders by hand: the newer decision.
        h.state.addEntry({ list: "white", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 9);
        throw new Error("disk full");
      }
      await set(items);
    };
    await expect(h.engine.undoCommand(outcome.undo)).rejects.toThrow("disk full");
    h.store.set = set;
    expect(h.state.entries.get(coldKey)).toMatchObject({ list: "white", addedAt: 9 });
    expect(h.state.entries.get(spamKey)).toMatchObject({ list: "black", source: "manual" });
  });

  it("compares the source for a command stored before what it wrote was kept", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const { undo } = await h.engine.runCommand("block-address", [msg]);
    const older = { remove: undo.remove, restore: undo.restore, moves: undo.moves.map(({ copy: _copy, ...move }) => move) };
    h.state.entries.set(entryKey("address", "cold@outreach.example", "all"), { list: "white", kind: "address", value: "cold@outreach.example", scope: "all", source: "scan", addedAt: 9 });
    expect((await h.engine.undoCommand(older)).kept).toEqual(["cold@outreach.example"]);
    // A single copy with the Message-ID is still moved back.
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
  });
});

describe("undo that moves only the exact copy", () => {
  it("leaves a message alone that reuses the Message-ID, the author and the date", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "shared@test" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    const forged = h.mail.put(JUNK1, { author: "cold@outreach.example", headerMessageId: "shared@test", date: msg.date, size: msg.size + 7 });
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 1, notFound: 0, ambiguous: 0 });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.mail.ids(JUNK1)).toEqual([forged.id]);
  });

  it("moves nothing when more than one copy matches, and says so", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "twice@test" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    h.mail.put(JUNK1, { author: "cold@outreach.example", headerMessageId: "twice@test", date: msg.date, size: msg.size });
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, notFound: 0, ambiguous: 1 });
    expect(h.mail.ids(INBOX1)).toEqual([]);
    // A command stored before the copy was kept: several messages with the Message-ID are ambiguous too.
    const older = { ...outcome.undo, moves: outcome.undo.moves.map(({ copy: _copy, ...move }) => move) };
    expect(await h.engine.undoCommand(older)).toMatchObject({ moved: 0, ambiguous: 1 });
  });
});

describe("undo of a record that names no copy", () => {
  /** A command stored before the copy was kept: only the Message-ID can be compared. */
  const older = (undo: { remove: string[]; restore: Entry[]; moves: { copy?: string }[] }) => ({ ...undo, moves: undo.moves.map(({ copy: _copy, ...move }) => move) }) as never;

  it("moves nothing when the account holds another message with the Message-ID anywhere, and still takes back the lists", async () => {
    const h = await harness();
    const archive = h.mail.addFolder({ accountId: "account1", path: "/Archive" });
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "shared@test" });
    const { undo } = await h.engine.runCommand("block-address", [msg]);
    // The message was filed elsewhere since, and another one with its Message-ID came into Spam.
    await h.mail.move([msg.id], archive);
    const other = h.mail.put(JUNK1, { author: "other@else.example", headerMessageId: "shared@test" });
    const readChanges = h.mail.readChanges.length;
    expect(await h.engine.undoCommand(older(undo))).toMatchObject({ moved: 0, notFound: 0, ambiguous: 1, entries: [{ value: "cold@outreach.example", list: null }] });
    expect(h.mail.ids(JUNK1)).toEqual([other.id]);
    expect(h.mail.ids(archive)).toEqual([msg.id]);
    expect(h.mail.readChanges).toHaveLength(readChanges);
    expect(h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))).toBeUndefined();
  });

  it("still moves back the one message whose copies share its identity, wherever they are", async () => {
    const h = await harness();
    const all = h.mail.addFolder({ accountId: "account1", path: "/All Mail" });
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "one@test" });
    const { undo } = await h.engine.runCommand("block-address", [msg]);
    // Gmail shows the message in the folder of each of its labels: the copies share the identity.
    h.mail.put(all, { author: msg.author, headerMessageId: "one@test", date: msg.date, size: msg.size });
    expect(await h.engine.undoCommand(older(undo))).toMatchObject({ moved: 1, ambiguous: 0 });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
  });

  it("acts the same for a log entry and a log action of an earlier version", async () => {
    const h = await harness();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 2);
    const msg = h.mail.put(JUNK1, { author: "cold@outreach.example", headerMessageId: "shared@test" });
    const other = h.mail.put(INBOX1, { author: "x@else.example", headerMessageId: "shared@test" });
    const logged: LogEntry = {
      time: 1,
      accountId: "account1",
      account: "Work",
      sender: "cold@outreach.example",
      via: "",
      subject: "",
      outcome: "blocked",
      action: "junk",
      score: null,
      accessPoint: "",
      reason: "black-address",
      detail: "cold@outreach.example [all]",
      observed: false,
      test: false,
      messageId: "shared@test",
    };
    const outcome = await h.engine.runLogAction(logged, "trust");
    expect(outcome).toMatchObject({ move: "ambiguous", undo: { move: null } });
    expect(h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))?.list).toBe("white");
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    // The Undo of a log action of an earlier version, which kept no copy either.
    const undo = { accountId: "account1", messageId: "shared@test", remove: [], restore: [], move: { from: JUNK1, to: INBOX1 } };
    expect(await h.engine.undoLogAction(undo)).toMatchObject({ move: "ambiguous" });
    expect(h.mail.ids(INBOX1)).toEqual([other.id]);
  });
});

describe("a command that cannot be stored", () => {
  it("puts the lists back and moves nothing, so that it can be tried again", async () => {
    const h = await harness();
    h.state.addEntry({ list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "sent" }, 5);
    const before = entries(h);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example" });
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if (KEY_ENTRIES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    await expect(h.engine.runCommand("block-domain", [msg])).rejects.toThrow("disk full");
    expect(entries(h)).toEqual(before);
    expect(h.mail.moves).toEqual([]);
    h.store.set = set;
    expect(await h.engine.runCommand("block-domain", [msg])).toMatchObject({ moved: 1 });
    expect(h.state.entries.get(entryKey("domain", "outreach.example", "all"))).toMatchObject({ list: "black", source: "manual" });
  });
});

describe("finding the copy that Undo moves back", () => {
  it("reads every page of the Message-ID, so that a second matching copy behind other messages makes Undo ambiguous", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "same@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    // Other messages that carry the Message-ID, and behind them a copy that matches the moved one in every way.
    for (let index = 0; index < 7; index += 1) {
      h.mail.put(JUNK1, { author: `x${index}@else.example`, headerMessageId: "same@outreach.example" });
    }
    const twin = h.mail.put(JUNK1, { author: msg.author, headerMessageId: msg.headerMessageId, date: msg.date, size: msg.size });
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, ambiguous: 1 });
    expect(h.mail.ids(JUNK1)).toContain(twin.id);

    // Without the second copy, the one copy is found behind them all and moved back.
    h.mail.folder(JUNK1).messages = h.mail.folder(JUNK1).messages.filter((item) => item.id !== twin.id);
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 1, ambiguous: 0 });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
  });

  it("stops reading at the second matching copy", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "same@outreach.example" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    h.mail.put(JUNK1, { author: msg.author, headerMessageId: msg.headerMessageId, date: msg.date, size: msg.size });
    for (let index = 0; index < 20; index += 1) {
      h.mail.put(JUNK1, { author: `x${index}@else.example`, headerMessageId: "same@outreach.example" });
    }
    h.mail.idPagesRead = 0;
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, ambiguous: 1 });
    expect(h.mail.idPagesRead).toBe(1);
  });
});

describe("undo of a message without a usable Message-ID", () => {
  const MINUTE = 60 * 1000;

  it("finds a message without a Message-ID by its copy where the command put it, and moves it back", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    // Another message without a Message-ID there, and one with a Message-ID, are not the message.
    h.mail.put(JUNK1, { author: msg.author, headerMessageId: "", subject: "Another", date: msg.date, size: msg.size });
    h.mail.put(JUNK1, { author: msg.author, subject: msg.subject, date: msg.date, size: msg.size });
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 1, notFound: 0, ambiguous: 0, back: [{ place: "inbox", folder: INBOX1 }] });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))).toBeUndefined();
  });

  it("moves nothing when another message there has the same copy, and says so", async () => {
    const h = await harness();
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: "" });
    const outcome = await h.engine.runCommand("block-address", [msg]);
    const twin = h.mail.put(JUNK1, { author: msg.author, headerMessageId: "", subject: msg.subject, date: msg.date, size: msg.size });
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, notFound: 0, ambiguous: 1 });
    expect(h.mail.ids(JUNK1)).toEqual([msg.id, twin.id]);
    // A message moved on since is not found, and a folder that is gone holds none.
    await h.mail.move([msg.id, twin.id], INBOX1);
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, notFound: 1, ambiguous: 0, failures: [] });
    h.mail.removeFolder(JUNK1);
    expect(await h.engine.undoCommand(outcome.undo)).toMatchObject({ moved: 0, notFound: 1, failures: [] });
  });

  it("offers the action of a decision whose Message-ID was too long to keep, and finds the message by its copy where the decision left it", async () => {
    const h = await harness();
    h.protect();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", headerMessageId: `${"x".repeat(400)}@test`, date: h.clock.now + MINUTE });
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    const logged = h.log().find((item) => item.outcome === "blocked");
    expect(logged).toMatchObject({ action: "junk", messageId: "", copy: await processedId(msg) });
    if (logged === undefined) {
      return;
    }
    expect(fittingAction(logged)).toBe("trust");
    const outcome = await h.engine.runLogAction(logged, "trust");
    expect(outcome).toMatchObject({ change: "move", move: "moved" });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(await h.engine.undoLogAction(outcome.undo)).toMatchObject({ move: "moved" });
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
  });
});
