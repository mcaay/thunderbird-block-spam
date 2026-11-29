// Two ways a stranger's message could skip scoring: the user's own address as a second author, and a forged From of a
// sender on the white list whose SPF failed where DMARC did not judge.

import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import { explicitFailure, spfFailure, trustFailure } from "../../src/core/authResults";
import { decideMessage } from "../../src/core/decision";
import { fittingAction, secondAction } from "../../src/core/logAction";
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
  for (let index = 0; index < 5; index += 1) {
    await h.state.authServ.record("account1", { id: SERVER, count: 1, domain: `client${index}.example`, time: index * 24 * 60 * 60 * 1000 });
  }
  h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
  return h;
}

const arrived = (h: Harness): number => h.clock.now - 10 * 60 * 1000;
const black = (h: Harness): string[] => [...h.state.entries.values()].filter((entry) => entry.list === "black").map((entry) => entry.value);
const results = (...values: string[]): Record<string, string[]> => ({ "authentication-results": values });

describe("the user's own address as another author in From", () => {
  it("does not keep a stranger's message from being scored, and nobody is listed", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example, me@mycompany.example", date: arrived(h), headers: results(`${SERVER}; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example`) });
    // Hidden behind an invisible character, it is the user's own address all the same.
    const hidden = h.mail.put(INBOX1, { author: "pitch@leads.example, m​e@mycompany.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual(["From: cold@outreach.example", "From: pitch@leads.example"]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id, hidden.id]);
    expect(h.log()).toMatchObject([
      { sender: "cold@outreach.example", outcome: "spam", action: "junk", reason: "ai-above", detail: "" },
      { sender: "pitch@leads.example", outcome: "spam", action: "junk", reason: "ai-above", detail: "" },
    ]);
    // Neither the stranger of a From with several authors nor the user's own address is put on the black list.
    expect(black(h)).toEqual([]);
  });

  it("is never the sender when it stands first: the first author that is not the user's own is", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "me@mycompany.example, cold@outreach.example", date: arrived(h) });
    // A From of the user's own addresses alone is the user's, as before.
    const mine = h.mail.put(INBOX1, { author: "me@mycompany.example, me@gmail.com", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toEqual(["From: cold@outreach.example"]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.mail.ids(INBOX1)).toEqual([mine.id]);
    expect(h.log()).toMatchObject([
      { sender: "cold@outreach.example", outcome: "spam", action: "junk", reason: "ai-above", detail: "" },
      { sender: "me@mycompany.example", outcome: "trusted" },
    ]);
    expect(black(h)).toEqual([]);
    // Block acts on the stranger too, never on the user's own address.
    const again = h.mail.put(INBOX1, { author: "me@mycompany.example, cold@outreach.example", date: arrived(h) });
    expect((await h.engine.describeSender(again)).address).toBe("cold@outreach.example");
    expect((await h.engine.runCommand("block-address", [again])).plan).toMatchObject({ targets: [{ kind: "address", value: "cold@outreach.example" }], movedOwn: 0 });
    expect(black(h)).toEqual(["cold@outreach.example"]);
    // The user's own copy of a message written with somebody else is left alone, as any own copy.
    const copy = h.mail.put(SENT1, { author: "me@mycompany.example, partner@agency.example", outgoing: true });
    expect((await h.engine.runCommand("block-address", [copy])).plan).toMatchObject({ targets: [], ignoredOwn: 1, moves: [], entriesChanged: false });
    expect(h.mail.ids(SENT1)).toEqual([copy.id]);
  });

  it("does not keep a blocked sender's message out of Spam", async () => {
    const h = await ready();
    h.state.addEntry({ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example, me@mycompany.example", date: arrived(h) });
    const first = h.mail.put(INBOX1, { author: "me@mycompany.example, spam@outreach.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id, first.id]);
    expect(h.log()).toMatchObject([
      { sender: "cold@outreach.example", outcome: "blocked", reason: "black-domain" },
      { sender: "spam@outreach.example", outcome: "blocked", reason: "black-domain" },
    ]);
  });

  it("still leaves a message where it is when another author is somebody the user writes to", async () => {
    const h = await ready();
    h.state.settings.noVerdictAction = "junk";
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example, me@mycompany.example, anna@customer.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", outcome: "no-verdict", action: "none", reason: "several-authors" }]);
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
      accountName: () => "Work",
      junkFolder: () => JUNK1,
      sentUnread: () => false,
      specialFolders: { sent: [], inbox: [INBOX1], junk: [JUNK1] },
    };
    const first = h.mail.put(INBOX1, { author: "cold@outreach.example, me@mycompany.example", date: arrived(h) });
    expect(await decideMessage(deps, first)).toMatchObject({ outcome: "passed", reason: "ai-below" });
    const reversed = h.mail.put(INBOX1, { author: "me@mycompany.example, late@outreach.example", date: arrived(h) });
    expect(await decideMessage(deps, reversed)).toMatchObject({ sender: "late@outreach.example", outcome: "passed", reason: "ai-below" });
    const second = h.mail.put(INBOX1, { author: "other@outreach.example, me@mycompany.example", date: arrived(h) });
    h.mail.identities = async () => {
      throw new Error("identities unavailable");
    };
    expect(await decideMessage(deps, second)).toMatchObject({ outcome: "no-verdict", action: "none", reason: "several-authors" });
  });
});

describe("a From of a sender on the white list whose SPF failed while DMARC did not judge", () => {
  const FAILED = `${SERVER}; spf=fail smtp.mailfrom=bounce@customer.example`;

  it("is not trusted: left where it is, not sent, and the Log says what the server found", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results(FAILED) });
    // A server that writes "none" for a domain without a DMARC policy says the same.
    const none = h.mail.put(INBOX1, { author: "cfo@customer.example", date: arrived(h), headers: results(`${SERVER}; dmarc=none header.from=customer.example; spf=fail smtp.mailfrom=customer.example; dkim=pass header.d=mailer.example`) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([forged.id, none.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([
      { sender: "ceo@customer.example", outcome: "no-verdict", action: "none", reason: "sender-failed", detail: "spf=fail smtp.mailfrom=customer.example" },
      { sender: "cfo@customer.example", outcome: "no-verdict", action: "none", reason: "sender-failed", detail: "dmarc=none header.from=customer.example, spf=fail smtp.mailfrom=customer.example, dkim=pass header.d=mailer.example" },
    ]);
    // Its Log row only moves the message, and Block lists nobody: the real sender stays on the white list.
    expect(fittingAction(rows[0] as LogEntry)).toBe("spam");
    expect(secondAction(rows[0] as LogEntry)).toBeNull();
    const before = structuredClone([...h.state.entries]);
    expect((await h.engine.runCommand("block-domain", [forged])).plan).toMatchObject({ targets: [], lifted: [], failedSenders: ["ceo@customer.example"], entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([forged.id]);
    expect([...h.state.entries]).toEqual(before);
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
    await h.engine.tick({ sweep: true });
    expect(h.log().find((entry) => entry.reason === "sender-failed")).toMatchObject({ sender: "ceo@customer.example", outcome: "no-verdict" });
    expect(h.mail.ids(INBOX1)).toEqual([lower.id, real.id]);
    expect(h.mail.ids(SCREEN1)).toEqual([screened.id]);
  });

  it("is read from the newest header alone while the account's server is not known yet", async () => {
    const h = await harness();
    h.protect();
    h.clock.now += HOUR;
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: results("mx.other.example; spf=fail smtp.mailfrom=customer.example") });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "sender-failed" }]);
  });

  it("is told by spfFailure, apart from the explicit failure that also holds for senders on no white list", () => {
    const sender = parseSender("ceo@mail.customer.example");
    if (sender === null) {
      throw new Error("no sender");
    }
    const failed = [`${SERVER}; spf=fail smtp.mailfrom=bounce@news.customer.example`];
    expect(spfFailure(failed, sender, SERVER)).toBe("spf=fail smtp.mailfrom=news.customer.example");
    expect(trustFailure(failed, sender, SERVER)).toBe("spf=fail smtp.mailfrom=news.customer.example");
    expect(explicitFailure(failed, sender, SERVER)).toBeNull();
    // Another server's header, a server that writes none, or no header: nothing is said.
    expect(spfFailure(failed, sender, "mx.other.example")).toBeNull();
    expect(spfFailure(failed, sender, "")).toBeNull();
    expect(spfFailure(undefined, sender, SERVER)).toBeNull();
    expect(spfFailure([], sender, null)).toBeNull();
    // A server that usually writes two headers: the signature in the second one counts, one in a third does not.
    const two = [...failed, `${SERVER}; dkim=pass header.d=customer.example`];
    expect(spfFailure(two, sender, SERVER, 2)).toBeNull();
    expect(spfFailure([failed[0] as string, `${SERVER}; dkim=none`, `${SERVER}; dkim=pass header.d=customer.example`], sender, SERVER, 2)).not.toBeNull();
    // An explicit failure is the first word.
    const dmarc = [`${SERVER}; dmarc=fail header.from=mail.customer.example; spf=fail smtp.mailfrom=customer.example`];
    expect(spfFailure(dmarc, sender, SERVER)).toBeNull();
    expect(trustFailure(dmarc, sender, SERVER)).toBe(explicitFailure(dmarc, sender, SERVER));
  });
});
