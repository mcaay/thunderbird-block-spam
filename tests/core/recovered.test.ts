// A sender that is only an address found in a From without a plain address (a quoted local part, a hidden character):
// what such a From shows is never taken for who sent the message.

import { describe, expect, it } from "vitest";
import { addressLike, parseSender } from "../../src/core/address";
import { entryKey } from "../../src/core/lists";
import { applyLogAction, fittingAction, logOffer, offersAction, secondAction } from "../../src/core/logAction";
import type { LogEntry } from "../../src/core/types";
import { logLabel } from "../../src/options/logLabels";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, SCREEN1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  // Somebody the user writes to, by address and by domain.
  h.state.addEntry({ list: "white", kind: "address", value: "anna@client.example", scope: "all", source: "sent" }, 1);
  h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
  return h;
}

const arrived = (h: Harness): number => h.clock.now - 10 * 60 * 1000;
const lists = (h: Harness): string[] => [...h.state.entries.values()].map((entry) => `${entry.list} ${entry.kind} ${entry.value}`).sort();
/** A From that shows a trusted address inside the quoted local part of an address at another domain. */
const QUOTED = '"<anna@client.example>"@evil.example';
/** The address such a From really is: at evil.example, with its quotes. */
const REAL = '"anna@client.example"@evil.example';

describe("an address written inside a quoted local part", () => {
  it("is never read as the address: the local part belongs to the host that follows it", () => {
    expect(addressLike(QUOTED)).toBe(REAL);
    expect(addressLike(`Anna <${QUOTED}>`)).toBe(REAL);
    expect(addressLike('"<me@mycompany.example>" @ evil.example')).toBe('"me@mycompany.example"@evil.example');
    expect(parseSender(addressLike(QUOTED) ?? "")).toMatchObject({ host: "evil.example", domain: "evil.example" });
    // Without a host that is one there is no address, and never the one inside the quotes.
    expect(addressLike('"<anna@client.example>"@evil..example')).toBeNull();
    expect(addressLike('"anna@client.example"@evil..example')).toBeNull();
    // Angle brackets right before an "@" stand where a local part does, with or without quotes around them.
    expect(addressLike("<anna@client.example>@evil.example")).toBe(REAL);
    expect(addressLike("<anna@client.example> @ evil.example")).toBe(REAL);
    expect(addressLike('<"x y"@client.example>@evil.example')).toBe('"xy@client.example"@evil.example');
    expect(addressLike("<anna@client.example>@evil..example")).toBeNull();
    expect(addressLike("<anna@client.example>@evil.example <real@other.example>")).toBe("real@other.example");
    // An angle address outside the quotes is the address, as before.
    expect(addressLike(`${QUOTED} <real@other.example>`)).toBe("real@other.example");
    expect(addressLike('"anna@client.example" <x y@other.example>')).toBe("y@other.example");
  });

  it("is judged by its real address: scored as mail from an unknown sender, and nobody is listed", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const before = lists(h);
    const msg = h.mail.put(INBOX1, { author: QUOTED, date: arrived(h) });
    // The same without the quotes, as a parser may give it.
    const bare = h.mail.put(INBOX1, { author: "<anna@client.example>@evil.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
    expect(h.ai.calls[0]?.payload).toContain(`From: ${REAL}\n`);
    expect(h.ai.calls[1]?.payload).toContain(`From: ${REAL}\n`);
    expect(h.log()).toMatchObject([
      { sender: REAL, outcome: "spam", action: "junk", reason: "ai-above", recovered: true },
      { sender: REAL, outcome: "spam", action: "junk", reason: "ai-above", recovered: true },
    ]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id, bare.id]);
    // The identity entries of the first check aside, the lists are as they were.
    expect(lists(h).filter((entry) => before.includes(entry))).toEqual(before);
    expect(lists(h).some((entry) => entry.startsWith("black"))).toBe(false);
  });

  it("does not make a message trusted when it is the user's own address", async () => {
    const h = await ready();
    const msg = h.mail.put(INBOX1, { author: '"<me@mycompany.example>"@evil.example', date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toMatchObject([{ sender: '"me@mycompany.example"@evil.example', outcome: "passed", reason: "ai-below", recovered: true }]);
    // Block moves it and lists nobody: the user's own address and domain stay as they are.
    const before = lists(h);
    const outcome = await h.engine.runCommand("block-address", [msg]);
    expect(outcome.plan).toMatchObject({ targets: [], lifted: [], recoveredSenders: 1, entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(lists(h)).toEqual(before);
  });

  it("is not read from the header block of a wrapped forward either, nor is an address in a quoted name", async () => {
    const h = await ready();
    h.state.settings.forwardingMailboxes = ["office@partner.example"];
    h.state.refreshDerived();
    const block = (from: string): string => `---------- Forwarded message ---------\nFrom: ${from}\nSubject: Offer\n\nText`;
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: block(QUOTED) });
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: block("<anna@client.example>@evil.example") });
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: block('"Anna <anna@client.example>" <cold@outreach.example>') });
    // A name in quotes before the address, and a name that is the address, are read as before.
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: block('"Anna Kowalska" <anna@client.example>') });
    h.mail.put(INBOX1, { author: "office@partner.example", date: arrived(h), body: block('"anna@client.example"') });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual([`From: ${REAL}`, `From: ${REAL}`, "From: cold@outreach.example"]);
    expect(h.log()).toMatchObject([
      { sender: REAL, via: "office@partner.example", outcome: "passed", recovered: true },
      { sender: REAL, via: "office@partner.example", outcome: "passed", recovered: true },
      { sender: "cold@outreach.example", via: "office@partner.example", outcome: "passed" },
      { sender: "anna@client.example", via: "office@partner.example", outcome: "trusted" },
      { sender: "anna@client.example", via: "office@partner.example", outcome: "trusted" },
    ]);
  });

  it("stays blocked behind a blocked domain", async () => {
    const h = await ready();
    h.state.addEntry({ list: "black", kind: "domain", value: "evil.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: QUOTED, date: arrived(h) });
    const spaced = h.mail.put(INBOX1, { author: '"x y"@evil.example', date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id, spaced.id]);
    expect(h.log()).toMatchObject([
      { sender: REAL, outcome: "blocked", reason: "black-domain" },
      { sender: '"xy"@evil.example', outcome: "blocked", reason: "black-domain" },
    ]);
  });
});

describe("a recovered address that is on the white list", () => {
  /** What a From shows when it hides a character in the local part: the address of somebody the user writes to. */
  const HIDDEN = "an​na@client.example";

  it("never makes a message trusted: the message is left where it is, not sent, and the entry stays", async () => {
    const h = await ready();
    h.state.settings.noVerdictAction = "junk";
    const hidden = h.mail.put(INBOX1, { author: HIDDEN, date: arrived(h) });
    const spaced = h.mail.put(INBOX1, { author: '"anna smith"@customer.example', date: arrived(h) });
    // A plain address of the same senders is trusted as always.
    h.mail.put(INBOX1, { author: "anna@client.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual(expect.arrayContaining([hidden.id, spaced.id]));
    expect(h.log()).toMatchObject([
      { sender: "anna@client.example", outcome: "no-verdict", action: "none", reason: "sender-recovered", detail: "anna@client.example [all]", recovered: true },
      { sender: '"annasmith"@customer.example', outcome: "no-verdict", action: "none", reason: "sender-recovered", detail: "customer.example [all]", recovered: true },
      { sender: "anna@client.example", outcome: "trusted", reason: "white-address" },
    ]);
    expect(h.log()[2]?.recovered).toBeUndefined();
  });

  it("is not released from a screening folder", async () => {
    const h = await harness();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    h.state.settings.protection = true;
    h.state.settings.protectionOnAt = h.clock.now - 2 * HOUR;
    const plain = h.mail.put(SCREEN1, { author: "Anna <anna@customer.example>" });
    const spaced = h.mail.put(SCREEN1, { author: '"anna smith"@customer.example' });
    await h.engine.learnFromSend("account1", ["sales@customer.example"]);
    expect(h.mail.ids(INBOX1)).toEqual([plain.id]);
    expect(h.mail.ids(SCREEN1)).toEqual([spaced.id]);
  });

  it("is never listed by Block, which moves the message and leaves the white list entry", async () => {
    const h = await ready();
    const first = h.mail.put(INBOX1, { author: HIDDEN, date: arrived(h) });
    const second = h.mail.put(INBOX1, { author: '"anna smith"@customer.example', date: arrived(h) });
    await h.engine.tick();
    const before = lists(h);
    // What the popup says beforehand: what the lists hold for the address the From shows, and that Block changes
    // nothing on them.
    const described = await h.engine.describeSender(first);
    expect(described.deciding).toMatchObject({ list: "white", value: "anna@client.example" });
    expect(described.effects["block-address"]).toMatchObject({ change: "none", lifted: [], moves: true, kept: { list: "white", value: "anna@client.example" } });
    expect(described.effects["block-address"]?.forged).toBeUndefined();
    const outcome = await h.engine.runCommand("block-address", [first]);
    expect(outcome.plan).toMatchObject({ targets: [], lifted: [], recoveredSenders: 1, entriesChanged: false, undo: { remove: [], restore: [] } });
    // "Block anyway" and the domain command list nothing either.
    expect((await h.engine.runCommand("block-domain", [second], true)).plan).toMatchObject({ targets: [], lifted: [], recoveredSenders: 1, entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([first.id, second.id]);
    expect(lists(h)).toEqual(before);
    expect(h.state.entries.get(entryKey("address", "anna@client.example", "all"))).toMatchObject({ list: "white" });
  });

  it("offers only to move the message in its Log row, and the background takes no Block for it", async () => {
    const h = await ready();
    h.mail.put(INBOX1, { author: HIDDEN, date: arrived(h) });
    h.mail.put(INBOX1, { author: QUOTED, date: arrived(h) });
    await h.engine.tick();
    const own = new Set(["me@mycompany.example", "me@gmail.com"]);
    const before = lists(h);
    for (const row of h.log() as LogEntry[]) {
      expect(row.recovered).toBe(true);
      expect(fittingAction(row)).toBe("spam");
      expect(secondAction(row)).toBeNull();
      expect(offersAction(row, "block")).toBe(false);
      const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: (accountId) => h.state.newEntryScope(accountId), own }, row, "spam");
      expect(offer).toMatchObject({ action: "spam", change: "message", recovered: true });
      expect(offer && logLabel(offer, true)).toMatchObject({ label: "move-junk", title: "move-junk-recovered", acts: true });
      expect(() => applyLogAction(h.state, row, "block", own, h.clock.now)).toThrow();
      expect(applyLogAction(h.state, row, "spam", own, h.clock.now)).toMatchObject({ change: "message", undo: { remove: [], restore: [] } });
    }
    expect(lists(h)).toEqual(before);
  });
});
