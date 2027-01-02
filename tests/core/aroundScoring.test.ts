// A From that names several authors, which goes to Spam as it is, and a forged From of a sender on the white list
// whose SPF failed where DMARC did not judge.

import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import { explicitFailure, trustFailure } from "../../src/core/authResults";
import { decideMessage } from "../../src/core/decision";
import { fittingAction, logOffer, secondAction } from "../../src/core/logAction";
import { logLabel } from "../../src/options/logLabels";
import { offersReport } from "../../src/core/senderReport";
import type { LogEntry } from "../../src/core/types";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, SCREEN1, SENT1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const SERVER = "mx.mycompany.example";

/** Protection on, one service, the account's server known, and a client the user writes to. */
async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
  return h;
}

const arrived = (h: Harness): number => h.clock.now - 10 * 60 * 1000;
const black = (h: Harness): string[] => [...h.state.entries.values()].filter((entry) => entry.list === "black").map((entry) => entry.value);
const results = (...values: string[]): Record<string, string[]> => ({ "authentication-results": values });
/** The lists that hold a value. */
const trustOf = (h: Harness, value: string): string[] => [...h.state.entries.values()].filter((entry) => entry.value === value).map((entry) => entry.list);

describe("a From that names several authors", () => {
  // Owner decision of 2026-12-02: mail programs write one author, so such a message is spam by its shape.
  it("goes to Spam without an AI service, whoever the authors are, and nobody is listed", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.02;
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const several = [
      // A stranger next to the user's own address, in either order, also one hidden behind an invisible character.
      "cold@outreach.example, me@mycompany.example",
      "me@mycompany.example, late@outreach.example",
      "pitch@leads.example, m​e@mycompany.example",
      // Two strangers, a stranger next to somebody the user writes to, and two people the user writes to.
      "first@unknown.example, second@other.example",
      "sales@outreach.example, anna@customer.example",
      "anna@customer.example, bob@customer.example",
      // Somebody blocked next to somebody trusted.
      "spam@blocked.example, anna@customer.example",
    ].map((author) => h.mail.put(INBOX1, { author, date: arrived(h), headers: results(`${SERVER}; dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example`) }));
    // A From of the user's own addresses alone is the user's, as before.
    const mine = h.mail.put(INBOX1, { author: "me@mycompany.example, me@gmail.com", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual(several.map((msg) => msg.id));
    expect(h.mail.ids(INBOX1)).toEqual([mine.id]);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.action, entry.reason, entry.detail])).toEqual([
      ["cold@outreach.example", "spam", "junk", "several-authors-spam", ""],
      ["late@outreach.example", "spam", "junk", "several-authors-spam", ""],
      ["pitch@leads.example", "spam", "junk", "several-authors-spam", ""],
      ["first@unknown.example", "spam", "junk", "several-authors-spam", ""],
      ["sales@outreach.example", "spam", "junk", "several-authors-spam", ""],
      ["anna@customer.example", "spam", "junk", "several-authors-spam", ""],
      ["spam@blocked.example", "spam", "junk", "several-authors-spam", ""],
      ["me@mycompany.example", "trusted", "none", "white-domain", "mycompany.example [all]"],
    ]);
    // Nobody was put on a list, and nobody was taken off one: only the user's own addresses joined the white list.
    expect(black(h)).toEqual(["blocked.example"]);
    expect([...h.state.entries.values()].filter((entry) => entry.list === "white").map((entry) => entry.value).sort()).toEqual(["customer.example", "me@gmail.com", "mycompany.example"]);
  });

  it("offers only to move the message back, and lists nobody from its row", async () => {
    const h = await ready();
    const msg = h.mail.put(INBOX1, { author: "anna@customer.example, cold@outreach.example", date: arrived(h) });
    await h.engine.tick();
    const row = h.log()[0] as LogEntry;
    expect(row).toMatchObject({ sender: "anna@customer.example", reason: "several-authors-spam", action: "junk" });
    expect([fittingAction(row), secondAction(row), offersReport(row)]).toEqual(["inbox", null, false]);
    // The button says that only the message moves, and why.
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "inbox");
    expect(offer).toMatchObject({ change: "message", several: true });
    expect(offer && logLabel(offer, true)).toMatchObject({ label: "move-inbox", title: "move-inbox-several", titleArgs: [], acts: true });
    const before = [...h.state.entries.keys()].sort();
    for (const action of ["trust", "block"] as const) {
      await expect(h.engine.runLogAction(row, action), action).rejects.toThrow("only moves its message");
    }
    expect(await h.engine.runLogAction(row, "inbox")).toMatchObject({ change: "message", move: "moved" });
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect([...h.state.entries.keys()].sort()).toEqual(before);
    // The message that went back is not decided a second time.
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
  });

  it("moves nothing in observation mode, and its row then offers the Spam folder", async () => {
    const h = await ready();
    h.state.settings.observation = true;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example, anna@customer.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    const row = h.log()[0] as LogEntry;
    expect(row).toMatchObject({ outcome: "spam", action: "junk", reason: "several-authors-spam", observed: true });
    expect([fittingAction(row), secondAction(row)]).toEqual(["spam", null]);
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "spam");
    expect(offer && logLabel(offer, true)).toMatchObject({ label: "move-junk", title: "move-junk-several", acts: true });
  });

  it("leaves Block and Trust of the selected message to the user: they act on the first author that is not the user's own", async () => {
    const h = await ready();
    const again = h.mail.put(JUNK1, { author: "me@mycompany.example, cold@outreach.example", date: arrived(h) });
    expect((await h.engine.describeSender(again)).address).toBe("cold@outreach.example");
    expect((await h.engine.runCommand("block-address", [again])).plan).toMatchObject({ targets: [{ kind: "address", value: "cold@outreach.example" }], movedOwn: 0 });
    expect(black(h)).toEqual(["cold@outreach.example"]);
    // The user's own copy of a message written with somebody else is left alone, as any own copy.
    const copy = h.mail.put(SENT1, { author: "me@mycompany.example, partner@agency.example", outgoing: true });
    expect((await h.engine.runCommand("block-address", [copy])).plan).toMatchObject({ targets: [], ignoredOwn: 1, moves: [], entriesChanged: false });
    expect(h.mail.ids(SENT1)).toEqual([copy.id]);
  });

  it("reads the user's addresses when the check gave none, and counts every author while they cannot be read", async () => {
    const h = await ready();
    await h.engine.tick();
    const deps = {
      state: h.state,
      mail: h.mail,
      ai: h.ai,
      routeApproved: () => true,
      now: () => h.clock.now,
      pause: async () => undefined,
      accountName: () => "Work",
      junkFolder: () => JUNK1,
      sentUnread: () => false,
      exclusion: async () => null, othersThere: () => false,
      specialFolders: { sent: [], inbox: [INBOX1], junk: [JUNK1] },
    };
    const reversed = h.mail.put(INBOX1, { author: "me@mycompany.example, late@outreach.example", date: arrived(h) });
    expect(await decideMessage(deps, reversed)).toMatchObject({ sender: "late@outreach.example", outcome: "spam", action: "junk", reason: "several-authors-spam" });
    const mine = h.mail.put(INBOX1, { author: "me@mycompany.example, me@gmail.com", date: arrived(h) });
    expect(await decideMessage(deps, mine)).toMatchObject({ outcome: "trusted" });
    // While the user's addresses cannot be read, a From of two of them is one of several authors as well.
    const unread = h.mail.put(INBOX1, { author: "me@mycompany.example, me@gmail.com", date: arrived(h) });
    h.mail.identities = async () => {
      throw new Error("identities unavailable");
    };
    expect(await decideMessage(deps, unread)).toMatchObject({ outcome: "spam", action: "junk", reason: "several-authors-spam" });
    expect(h.ai.calls).toHaveLength(0);
  });
});

describe("a From of a sender on the white list whose SPF failed while DMARC did not judge", () => {
  const FAILED = `${SERVER}; spf=fail smtp.mailfrom=bounce@customer.example`;

  it("is not trusted: an AI service decides it as mail of a sender on neither list, nobody is listed, and the Log says what the server found", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    // A server that writes "none" for a domain without a DMARC policy says the same.
    const none = h.mail.put(INBOX1, { author: "cfo@customer.example", date: arrived(h), headers: results(`${SERVER}; dmarc=none header.from=customer.example; spf=fail smtp.mailfrom=customer.example; dkim=pass header.d=mailer.example`) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
    expect(h.mail.ids(JUNK1)).toEqual([forged.id, none.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([
      { sender: "ceo@customer.example", outcome: "spam", action: "junk", reason: "sender-failed-spam", detail: "spf=fail smtp.mailfrom=customer.example" },
      { sender: "cfo@customer.example", outcome: "spam", action: "junk", reason: "sender-failed-spam", detail: "dmarc=none header.from=customer.example, spf=fail smtp.mailfrom=customer.example, dkim=pass header.d=mailer.example" },
    ]);
    // Nobody is listed, and the real sender stays on the white list.
    expect(black(h)).toEqual([]);
    expect(trustOf(h, "customer.example")).toEqual(["white"]);
    // Its Log row moves the message back, and offers nothing that lists anybody.
    expect(fittingAction(rows[0] as LogEntry)).toBe("inbox");
    expect(secondAction(rows[0] as LogEntry)).toBeNull();
    // In observation mode nothing moved: the row only moves the message to Spam.
    expect(fittingAction({ ...(rows[0] as LogEntry), observed: true })).toBe("spam");
    expect(secondAction({ ...(rows[0] as LogEntry), observed: true })).toBeNull();
  });

  it("stays where it is when the AI service does not call it spam, and such a pass trusts nobody", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.state.settings.trustPassedSenders = true;
    const first = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    const second = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([first.id, second.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([
      { outcome: "passed", action: "none", reason: "sender-failed-passed", detail: "spf=fail smtp.mailfrom=customer.example" },
      { outcome: "passed", action: "none", reason: "sender-failed-passed", detail: "spf=fail smtp.mailfrom=customer.example" },
    ]);
    expect(rows.map((row) => row.verifiedPass)).toEqual([undefined, undefined]);
    // Neither the address nor anybody else went on a list for it.
    expect(black(h)).toEqual([]);
    expect([...h.state.entries.values()].filter((entry) => entry.value.includes("ceo@"))).toEqual([]);
    expect(trustOf(h, "customer.example")).toEqual(["white"]);
    // Its Log row only moves the message to Spam, and Block lists nobody: the real sender stays on the white list.
    expect(fittingAction(rows[0] as LogEntry)).toBe("spam");
    expect(secondAction(rows[0] as LogEntry)).toBeNull();
  });

  it("stays where it is without an AI verdict, whatever the setting for mail without a verdict", async () => {
    const h = await ready();
    h.state.accessPoints = [];
    h.state.settings.noVerdictAction = "junk";
    const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([forged.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([{ sender: "ceo@customer.example", outcome: "no-verdict", action: "none", reason: "sender-failed", detail: "spf=fail smtp.mailfrom=customer.example" }]);
    // Its Log row only moves the message, and Block lists nobody: the real sender stays on the white list.
    expect(fittingAction(rows[0] as LogEntry)).toBe("spam");
    expect(secondAction(rows[0] as LogEntry)).toBeNull();
    const before = structuredClone([...h.state.entries]);
    expect((await h.engine.runCommand("block-domain", [forged])).plan).toMatchObject({ targets: [], lifted: [], failedSenders: ["ceo@customer.example"], entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([forged.id]);
    expect([...h.state.entries]).toEqual(before);
  });

  it("is kept away from AI services by the same switches as mail of a sender on neither list", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: 0, ai: false }];
    const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([forged.id]);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "sender-failed" }]);
  });

  it("keeps trusting real mail: a signature of the domain, a forwarder the server accepted, a list's own envelope, a soft result, or no result at all", async () => {
    const h = await ready();
    const trusted = [
      // Forwarded with the envelope sender kept: SPF fails at the last hop, the sender's signature still holds.
      `${SERVER}; spf=fail smtp.mailfrom=customer.example; dkim=pass header.d=customer.example`,
      `${SERVER}; spf=fail smtp.mailfrom=customer.example; dkim=pass header.i=@mail.customer.example`,
      // A forwarder whose ARC chain the server accepted.
      `${SERVER}; spf=fail smtp.mailfrom=customer.example; arc=pass (i=1 spf=pass dkim=pass)`,
      // A mailing list or a service that sends with an envelope sender of its own.
      `${SERVER}; spf=fail smtp.mailfrom=bounces@list.example; dkim=pass header.d=list.example`,
      // Results that say nothing certain.
      `${SERVER}; spf=softfail smtp.mailfrom=customer.example`,
      `${SERVER}; spf=neutral smtp.mailfrom=customer.example`,
      `${SERVER}; spf=none smtp.mailfrom=customer.example`,
      `${SERVER}; spf=fail smtp.helo=mail.customer.example`,
      // DMARC judged it: its verdict stands.
      `${SERVER}; spf=fail smtp.mailfrom=customer.example; dmarc=pass header.from=customer.example`,
      // No authentication at all for the domain.
      `${SERVER}; none`,
    ];
    for (const value of trusted) {
      h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: results(value) });
    }
    h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.outcome, entry.reason])).toEqual(Array.from({ length: trusted.length + 1 }, () => ["trusted", "white-domain"]));
  });

  it("is not cleared by a header in the server's name further down, and is not released from a screening folder", async () => {
    const h = await ready();
    h.mail.addFolder(SCREEN1);
    h.state.settings.screeningFolders = [SCREEN1];
    const lower = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED, `${SERVER}; dkim=pass header.d=customer.example`) });
    const screened = h.mail.put(SCREEN1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    const real = h.mail.put(SCREEN1, { author: "anna@customer.example", date: arrived(h) });
    h.ai.replies["*"] = 0.1;
    await h.engine.tick({ sweep: true });
    expect(h.log().find((entry) => entry.reason === "sender-failed-passed")).toMatchObject({ sender: "ceo@customer.example", outcome: "passed" });
    expect(h.mail.ids(INBOX1)).toEqual([lower.id, real.id]);
    expect(h.mail.ids(SCREEN1)).toEqual([screened.id]);
  });

  it("only withholds trust for a failure in a newest header of another server: nothing is sent, and the message stays", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    // A filtering service in front of the mailbox server writes the header: no receiving hop names its server.
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results("mx.other.example; spf=fail smtp.mailfrom=customer.example") });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.ai.calls).toHaveLength(0);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "sender-failed-unsure", detail: "spf=fail smtp.mailfrom=customer.example" }]);
    // Its row only moves the message, and it offers no report: the finding is not the receiving server's own.
    expect(fittingAction(rows[0] as LogEntry)).toBe("spam");
    expect(secondAction(rows[0] as LogEntry)).toBeNull();
    expect(offersReport(rows[0] as LogEntry)).toBe(false);
  });

  it("is scored in a test by hand with the same question as by itself", async () => {
    const failed = `${SERVER}; dmarc=fail header.from=customer.example`;
    const passed = `${SERVER}; spf=pass smtp.mailfrom=customer.example; dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example`;
    const h = await ready();
    h.ai.replies["*"] = 0.2;
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(failed) });
    await h.engine.tick();
    await h.engine.scoreSelected([msg]);
    expect(h.ai.calls).toHaveLength(2);
    expect(h.ai.calls[0]?.prompt).toContain("One exception for this email");
    expect(h.ai.calls[1]).toEqual(h.ai.calls[0]);
    // A contact the server confirmed, and a failed sender on no list, are asked about with the user's prompt alone.
    const real = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(passed) });
    const stranger = h.mail.put(INBOX1, { author: "x@stranger.example", date: arrived(h), headers: results(`${SERVER}; dmarc=fail header.from=stranger.example`) });
    await h.engine.scoreSelected([real, stranger]);
    expect(h.ai.calls.slice(2).map((call) => call.prompt)).toEqual([h.state.settings.prompt, h.state.settings.prompt]);
  });

  it("only withholds trust for a failure in a header below the server's own, which anybody on the way can write", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const passed = `${SERVER}; spf=pass smtp.mailfrom=customer.example; dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example`;
    const lower = `${SERVER}; dmarc=fail header.from=customer.example; dkim="please call +1 555 0100 before you change anything"`;
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(passed, lower) });
    await h.engine.tick();
    // The text of a real message that the server itself passed never goes to an AI service for such a header.
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "sender-failed-unsure" }]);
    // What is no result word is never kept as one.
    expect(rows[0]?.detail).not.toContain("please call");
    expect(offersReport(rows[0] as LogEntry)).toBe(false);
  });

  it("scores a From of the white list under a server header that cannot be read as the server wrote it", async () => {
    // Review of 2026-12-03: text of the sender that the server copies into a comment can end the comment or never
    // close one. Whoever sends the message chooses that, so it is the server's word that cannot be read (owner decision
    // of 2026-12-02): scored, nobody listed, and no message for the sender's IT, since the sender may have written
    // what was read.
    const spf = (local: string): string =>
      `${SERVER}; dkim=none; dmarc=fail header.from=customer.example; spf=pass (${SERVER}: domain of ${local}@attacker.example designates 203.0.113.5 as permitted sender) smtp.mailfrom=${local}@attacker.example`;
    const cases: [string, string][] = [
      // A "(" of the sender never closes.
      ["a(b", "sender-unchecked-spam"],
      // The sender ends the server's comment and opens one of its own, which the server's ")" closes: the same text
      // behind the comment then leaves a ")" that closes nothing.
      ["a) ; dmarc=pass header.from=customer.example (b", "sender-unchecked-spam"],
      // The same in a quoted local part, printed with its quotes: a quoted string whose parentheses do not pair up,
      // and one that holds a result.
      ['"a) ; dmarc=pass header.from=customer.example (b"', "sender-unchecked-spam"],
      // One quote pairs with the quote of the second copy, over the server's own ")".
      ['a") ; dmarc=pass header.from=customer.example ; x=y', "sender-unchecked-spam"],
      // No parenthesis and no quote: the copy in the comment shows the result the text holds.
      ["a ; dmarc=pass header.from=customer.example ; x=y", "sender-unchecked-spam"],
      // A quoted local part that holds none of this reads as the server wrote it, and its own failure stands.
      ['"a (b) c"', "sender-failed-spam"],
      ["bounce", "sender-failed-spam"],
    ];
    for (const [local, reason] of cases) {
      const h = await ready();
      h.ai.replies["*"] = 0.97;
      const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(spf(local)) });
      await h.engine.tick();
      expect(h.ai.calls, local).toHaveLength(1);
      expect(h.mail.ids(JUNK1), local).toEqual([msg.id]);
      const rows = h.log() as LogEntry[];
      expect(rows, local).toMatchObject([{ outcome: "spam", action: "junk", reason }]);
      // Nothing read in a header that cannot be read is told as what the server found: the row says its reason alone.
      expect(rows[0]?.detail, local).toBe(reason === "sender-failed-spam" ? "dkim=none, dmarc=fail header.from=customer.example, spf=pass smtp.mailfrom=attacker.example" : "");
      expect(offersReport(rows[0] as LogEntry), local).toBe(reason === "sender-failed-spam");
      expect([...h.state.entries.values()].filter((entry) => entry.source === "ai"), local).toEqual([]);
    }
  });

  it("counts an SPF failure that DMARC did not judge as the server's own word, apart from the explicit failure that also holds for senders on no white list", () => {
    const sender = parseSender("ceo@mail.customer.example");
    if (sender === null) {
      throw new Error("no sender");
    }
    const failed = [`${SERVER}; spf=fail smtp.mailfrom=bounce@news.customer.example`];
    expect(trustFailure(failed, sender, SERVER)).toEqual({ summary: "spf=fail smtp.mailfrom=news.customer.example", byServer: true });
    expect(explicitFailure(failed, sender, SERVER)).toBeNull();
    // A message that carries no header, or none of the server that is asked about, says nothing.
    expect(trustFailure(failed, sender, "mx.other.example")).toBeNull();
    expect(trustFailure(failed, sender, "")).toBeNull();
    expect(trustFailure(undefined, sender, SERVER)).toBeNull();
    expect(trustFailure([], sender, null)).toBeNull();
    // A newest header of another server (no receiving hop names it) is taken at its word, and only withholds trust.
    expect(trustFailure(failed, sender, null)).toEqual({ summary: "spf=fail smtp.mailfrom=news.customer.example", byServer: false });
    // Only the newest header is read: a signature in a second header in the server's name vouches for nobody.
    const two = [...failed, `${SERVER}; dkim=pass header.d=customer.example`];
    expect(trustFailure(two, sender, SERVER)).toEqual({ summary: "spf=fail smtp.mailfrom=news.customer.example", byServer: true });
    // A DMARC result about another From judged nothing here: the server read another From than Thunderbird shows.
    for (const other of ["attacker.example", "other.customer.example"]) {
      for (const result of ["pass", "fail"]) {
        expect(trustFailure([`${SERVER}; dmarc=${result} header.from=${other}; spf=fail smtp.mailfrom=customer.example`], sender, SERVER), `${result} ${other}`).toMatchObject({ byServer: true });
      }
    }
    // One that names no From is about this one.
    expect(trustFailure([`${SERVER}; dmarc=pass; spf=fail smtp.mailfrom=customer.example`], sender, SERVER)).toBeNull();
    // An explicit failure is the first word.
    const dmarc = [`${SERVER}; dmarc=fail header.from=mail.customer.example; spf=fail smtp.mailfrom=customer.example`];
    expect(trustFailure(dmarc, sender, SERVER)).toEqual({ summary: explicitFailure(dmarc, sender, SERVER), byServer: true });
  });
});
