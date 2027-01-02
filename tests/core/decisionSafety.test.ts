import { describe, expect, it } from "vitest";
import { AccessPointError } from "../../src/core/chain";
import { decideMessage, trustOnPass } from "../../src/core/decision";
import { parseSender, registrableDomain } from "../../src/core/address";
import { RELAY_SERVICES } from "../../src/data/relayServices";
import { applyCommand, commandEffect } from "../../src/core/commands";
import { applyLogAction, expectsMove, fittingAction, logOffer, offersAction, secondAction } from "../../src/core/logAction";
import { offersReport } from "../../src/core/senderReport";
import { manualEntry } from "../../src/core/edit";
import { entryKey } from "../../src/core/lists";
import type { AiPort, MailPort, MimePart } from "../../src/core/ports";
import { ReadTimedOut } from "../../src/core/ports";
import { findProblems } from "../../src/core/problems";
import { PASSED_LIMIT, PassedIndex, SCORING_PER_DAY, SCORING_PER_HOUR, ScoringCeiling, UNREADABLE_WAITS_MS } from "../../src/core/recent";
import { validateLogEntry } from "../../src/core/log";
import { validateSettings, ValidationError } from "../../src/core/settings";
import type { AccessPoint, LogEntry } from "../../src/core/types";
import { logLabel, logResult } from "../../src/options/logLabels";
import { reload } from "../helpers/fakes";
import { accessPoint, DAY, harness, HOUR, INBOX1, INBOX2, JUNK1, JUNK2, lastTry, SCREEN1, SENT1, SENT2, sendThrough, triesBeforeLast } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const SERVER = "mx.mycompany.example";

async function ready(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  return h;
}

const arrived = (h: Harness): number => h.clock.now - 10 * 60 * 1000;
const verifiedBy = (domain: string): Record<string, string[]> => ({
  "authentication-results": [`${SERVER}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`],
});
/** The hop at which the account's server took a message of the domain in from the Internet. */
const hop = (domain: string): string => `from mail.${domain} (mail.${domain} [198.51.100.7]) by ${SERVER} (Postfix) with ESMTPS id 4F2; Tue, 24 Nov 2026 10:00:00 +0000`;
/** What the account's server writes into direct mail of the domain that it verified. */
const deliveredBy = (domain: string): Record<string, string[]> => ({ ...verifiedBy(domain), received: [hop(domain)] });
const blackEntries = (h: Harness): string[] => [...h.state.entries.values()].filter((entry) => entry.list === "black").map((entry) => entry.value);

/** An AI that asks the guard right before its request, as the AI layer does. */
/** A Log entry as the background reads one that a page sent back. */
const validateLogEntryForTest = (entry: LogEntry): LogEntry => validateLogEntry(JSON.parse(JSON.stringify(entry)), "entry");

function askingAi(h: Harness, reply: (point: AccessPoint) => number | Promise<number>): string[] {
  const sent: string[] = [];
  const ai: AiPort = {
    async score(point, _prompt, _payload, guard) {
      await sendThrough(guard);
      sent.push(point.name);
      return reply(point);
    },
  };
  h.ai.score = ai.score;
  return sent;
}

describe("an AI verdict never lists a service that carries other people's messages", () => {
  it("moves the message of a relay service and lists nothing", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "PayPal <service@paypal.com>", date: arrived(h), headers: verifiedBy("paypal.com") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", reason: "ai-relay" });
  });

  it("knows the country domains of a relay brand, and mail that a list, another sender or a Reply-To of another domain carried", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: "marketplace@amazon.de", date: arrived(h), headers: verifiedBy("amazon.de") });
    h.mail.put(INBOX1, { author: "invoice@stripe.com", date: arrived(h), headers: verifiedBy("stripe.com") });
    h.mail.put(INBOX1, { author: "news@club.example", date: arrived(h), headers: { ...verifiedBy("club.example"), "list-id": ["<news.club.example>"] } });
    h.mail.put(INBOX1, { author: "anna@shop.example", date: arrived(h), headers: { ...verifiedBy("shop.example"), sender: ["bounce@mailer.example"] } });
    // A booking site or a contact form writes in its own name and has the answer go to the person it carries.
    h.mail.put(INBOX1, { author: "noreply@forms.example", date: arrived(h), headers: { ...verifiedBy("forms.example"), "reply-to": ["Guest <guest@gmail.com>"] } });
    h.mail.put(INBOX1, { author: "deals@outlet.example", date: arrived(h), headers: { ...verifiedBy("outlet.example"), "reply-to": ["help@support.outlet.example"], sender: ["deals@mail.outlet.example"] } });
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-relay", "ai-relay", "ai-relay", "ai-relay", "ai-relay", "ai-above"]);
    expect(blackEntries(h)).toEqual(["deals@outlet.example"]);
  });

  it("knows booking, contact form, marketplace, help desk and signing services", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    for (const domain of ["booking.com", "typeform.com", "olx.ro", "support.zendesk.com", "docusign.com", "vinted.pl"]) {
      h.mail.put(INBOX1, { author: `noreply@${domain}`, date: arrived(h), headers: verifiedBy(domain) });
    }
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(Array.from({ length: 6 }, () => "ai-relay"));
    expect(blackEntries(h)).toEqual([]);
  });

  it("knows the work and community platforms that pass on messages of others from an address of their own", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const hosts = ["mail.notion.so", "email.figma.com", "engage.canva.com", "trello.com", "asana.com", "acme.atlassian.net", "miro.com", "writer.substack.com", "meetup.com", "discord.com"];
    for (const host of hosts) {
      h.mail.put(INBOX1, { author: `notify@${host}`, date: arrived(h), headers: verifiedBy(host) });
    }
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(hosts.map(() => "ai-relay"));
    expect(blackEntries(h)).toEqual([]);
  });

  it("holds a maintained set of relay services: registrable domains, each once, with the platforms that must stay", () => {
    const must = [
      "paypal.com", "google.com", "github.com", "microsoft.com", "slack.com", "zoom.us", "booking.com", "calendly.com", "typeform.com", "zendesk.com", "docusign.com",
      "notion.so", "figma.com", "canva.com", "trello.com", "asana.com", "atlassian.com", "atlassian.net", "miro.com", "substack.com", "meetup.com", "discord.com",
      "gitlab.com", "bitbucket.org", "clickup.com", "monday.com", "airtable.com", "basecamp.com", "loom.com", "medium.com", "patreon.com", "wordpress.com",
    ];
    expect(RELAY_SERVICES).toEqual(expect.arrayContaining(must));
    expect(new Set(RELAY_SERVICES).size).toBe(RELAY_SERVICES.length);
    for (const domain of RELAY_SERVICES) {
      expect(domain).toMatch(/^[a-z0-9.-]+$/);
      expect(registrableDomain(domain)).toBe(domain);
    }
  });

  it("keeps the senders whose mail passed under their own key, as digests, when the log is cleared or full", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.2;
    h.mail.put(INBOX1, { author: "alerts@bank.example", date: arrived(h), headers: verifiedBy("bank.example") });
    await h.engine.tick();
    expect(JSON.stringify(h.store.data.passedSenders)).not.toContain("bank");
    await h.state.clearLog();
    expect(h.log()).toEqual([]);
    const state = await reload(h.store);
    expect(state.passed.has({ kind: "domain", value: "bank.example" })).toBe(true);
    expect(state.passed.has({ kind: "address", value: "alerts@bank.example" })).toBe(true);
    // An installation from before builds it from the log once, and stores it.
    delete h.store.data.passedSenders;
    h.mail.put(INBOX1, { author: "news@shop.example", date: arrived(h), headers: verifiedBy("shop.example") });
    await h.engine.tick();
    delete h.store.data.passedSenders;
    expect((await reload(h.store)).passed.has({ kind: "domain", value: "shop.example" })).toBe(true);
    expect(h.store.data.passedSenders).toBeDefined();
    // The oldest go first once there are more than it keeps.
    const fresh = new PassedIndex();
    for (let index = 0; index < PASSED_LIMIT + 1; index += 1) {
      fresh.add({ outcome: "passed", test: false, sender: `a${index}@d${index}.example` });
    }
    expect(fresh.has({ kind: "domain", value: "d0.example" })).toBe(false);
    expect(fresh.has({ kind: "domain", value: `d${PASSED_LIMIT}.example` })).toBe(true);
  });

  it("lists the address alone when other mail of the domain passed, and nobody when its own passed, also after a reload of the log", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.2;
    h.mail.put(INBOX1, { author: "alerts@bank.example", date: arrived(h), headers: verifiedBy("bank.example") });
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "passed" });
    h.ai.replies["*"] = 0.95;
    const spam = h.mail.put(INBOX1, { author: "offers@bank.example", date: arrived(h), headers: verifiedBy("bank.example") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([spam.id]);
    expect(blackEntries(h)).toEqual(["offers@bank.example"]);
    h.mail.put(INBOX1, { author: "more@bank.example", date: arrived(h), headers: verifiedBy("bank.example") });
    await h.engine.tick();
    // A second address of it would list the whole domain otherwise.
    expect(blackEntries(h).sort()).toEqual(["more@bank.example", "offers@bank.example"]);
    h.mail.put(INBOX1, { author: "alerts@bank.example", date: arrived(h), headers: verifiedBy("bank.example") });
    await h.engine.tick();
    expect(blackEntries(h)).toHaveLength(2);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-passed-before" });
    // The index is built again from the stored log.
    const state = await reload(h.store);
    expect(state.passed.has({ kind: "domain", value: "bank.example" })).toBe(true);
    expect(state.passed.has({ kind: "domain", value: "other.example" })).toBe(false);
  });

  it("counts only real decisions that passed", () => {
    const index = new PassedIndex();
    index.add({ outcome: "passed", test: true, sender: "a@test.example" });
    index.add({ outcome: "spam", test: false, sender: "b@spam.example" });
    index.add({ outcome: "passed", test: false, sender: "c@mail.real.example" });
    expect(index.has({ kind: "domain", value: "test.example" })).toBe(false);
    expect(index.has({ kind: "domain", value: "spam.example" })).toBe(false);
    expect(index.has({ kind: "domain", value: "real.example" })).toBe(true);
    expect(index.has({ kind: "address", value: "c@mail.real.example" })).toBe(true);
    index.clear();
    expect(index.has({ kind: "domain", value: "real.example" })).toBe(false);
  });

  it("takes an add back exactly, the oldest digest it let go included", () => {
    const index = new PassedIndex();
    for (let index_ = 0; index_ < PASSED_LIMIT; index_ += 1) {
      index.add({ outcome: "passed", test: false, sender: `a${index_}@d${index_}.example` });
    }
    expect(index.added({ outcome: "spam", test: false, sender: "b@spam.example" })).toBeNull();
    const undo = index.added({ outcome: "passed", test: false, sender: "new@fresh.example" });
    expect(index.has({ kind: "domain", value: "d0.example" })).toBe(false);
    undo?.();
    expect(index.has({ kind: "domain", value: "fresh.example" })).toBe(false);
    expect(index.has({ kind: "domain", value: "d0.example" })).toBe(true);
    expect(index.stored().domains).toHaveLength(PASSED_LIMIT);
  });
});

describe("an AI verdict lists a sender only with the word of the account's server", () => {
  it("sends nothing while the headers cannot be read, and at its last try leaves the message where it is and says why", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    h.mail.headers = async () => {
      throw new Error("Message not found");
    };
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h) });
    await triesBeforeLast(h);
    expect(h.log()).toEqual([]);
    await lastTry(h);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()).toHaveLength(1);
    // What Thunderbird said when the read failed.
    expect(h.log()[0]).toMatchObject({ outcome: "no-verdict", action: "none", reason: "unreadable", detail: "Message not found" });
  });

  it("tries a message that cannot be read less and less often, and reads nothing of it before its next try is due", async () => {
    const h = await ready();
    let reads = 0;
    h.mail.headers = async () => {
      reads += 1;
      throw new ReadTimedOut("Timed out reading message headers");
    };
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h) });
    await h.engine.tick();
    const first = reads;
    expect(first).toBeGreaterThan(0);
    for (const [index, wait] of UNREADABLE_WAITS_MS.entries()) {
      // A check a little before the wait is over reads nothing of it: a read that does not come costs its time-out.
      h.clock.now += wait - 2 * 60 * 1000;
      await h.engine.tick();
      expect(reads).toBe(first * (index + 1));
      h.clock.now += 2 * 60 * 1000;
      await h.engine.tick();
      expect(reads).toBe(first * (index + 2));
    }
    // Six tries over about a day: the last one, which Thunderbird did not answer in time either, decides.
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "unreadable", detail: "timeout" }]);
    await h.engine.tick();
    expect(reads).toBe(first * (UNREADABLE_WAITS_MS.length + 1));
  });

  it("lists nothing when the newest header was written by another server", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const forged = "mx.outreach.example; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example";
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "authentication-results": [forged] } });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()[0]).toMatchObject({ reason: "ai-foreign" });
  });

  it("moves spam that only a DMARC pass verifies and lists nobody: a delegated or sibling host can give it", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const delegated = { "authentication-results": [`${SERVER}; spf=pass smtp.mailfrom=bounce.colleague.example; dkim=pass header.d=mailer.colleague.example; dmarc=pass header.from=colleague.example`], received: [hop("colleague.example")] };
    const msg = h.mail.put(INBOX1, { author: "boss@colleague.example", date: arrived(h), headers: delegated });
    // Its own signature verifies the address, as before.
    h.mail.put(INBOX1, { author: "pitch@outreach.example", date: arrived(h), headers: deliveredBy("outreach.example") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toContain(msg.id);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["boss@colleague.example", "ai-unverified"],
      ["pitch@outreach.example", "ai-above"],
    ]);
    // The Log names who authenticated it.
    expect(h.log()[0]?.detail).toBe("spf=pass smtp.mailfrom=bounce.colleague.example, dkim=pass header.d=mailer.colleague.example, dmarc=pass header.from=colleague.example");
    expect(h.log()[0]?.forged).toBeUndefined();
    expect(blackEntries(h)).toEqual(["pitch@outreach.example"]);
  });

  it("lists a verified sender on the first message of a fresh installation: which server received it is read in the message itself", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: deliveredBy("outreach.example") });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual(["cold@outreach.example"]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-above" });
    // Nothing about the server is learned or stored, for any account.
    expect(h.store.data.authservIds).toBeUndefined();
  });

  it("removes what an earlier version learned about the server of each account", async () => {
    const h = await ready();
    h.store.data.authservIds = { account1: { usual: null, samples: [[SERVER, 1, "0a1b2c3d", 20787]] } };
    await reload(h.store);
    expect(h.store.data.authservIds).toBeUndefined();
  });

  it("lists nobody for a header of another server than the one that received the message", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const forged = (domain: string): Record<string, string[]> => ({ "authentication-results": [`mx.forged.example; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`] });
    h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: forged("victim.example") });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual([]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-foreign" });
  });

  it("takes no header for the server's own when the hop that took the message in names another server", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.addEntry({ list: "white", kind: "domain", value: "alpha.example", scope: "all", source: "sent" }, 1);
    // A header in the name of a server the sender runs, and a Received of it below the hop of the account's server,
    // which took the message in from the sender's address.
    const forged = (domain: string): Record<string, string[]> => ({
      "authentication-results": [`mx.forged.example; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`],
      received: [
        `from mx.forged.example (mx.forged.example [203.0.113.66]) by ${SERVER} (Postfix) with ESMTP id 1; Tue, 24 Nov 2026 10:00:00 +0000`,
        "from relay.forged.example (relay.forged.example [203.0.113.67]) by mx.forged.example with ESMTP id 2; Tue, 24 Nov 2026 09:59:00 +0000",
      ],
    });
    h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: forged("victim.example") });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual([]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-foreign" });
    // Such a header verifies nobody; one that passes does not make a sender on the white list any less trusted.
    h.mail.put(INBOX1, { author: "boss@alpha.example", date: arrived(h), headers: forged("alpha.example") });
    await h.engine.tick();
    expect(h.log().at(-1)).toMatchObject({ outcome: "trusted", reason: "white-domain" });
  });

  it("lists nobody on a server that checks no senders: its mail carries no header of it", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { received: [hop("outreach.example")] } });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-no-header" });
  });

  it("does not cover a server that writes no header and leaves one in its own name in a message (owner decision: such servers are out of scope)", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // The server took the message in and wrote nothing; the header in its name came with the message. Nothing in the
    // message tells it from the server's own, so it is read as the server's own.
    h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: deliveredBy("victim.example") });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual(["billing@victim.example"]);
  });

  it("lists nobody for forged headers with the server's id under the server's own", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const own = `${SERVER}; spf=pass smtp.mailfrom=victim.example; dkim=none`;
    const forged = `${SERVER}; dkim=pass header.d=victim.example; dmarc=pass header.from=victim.example`;
    h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: { "authentication-results": [own, forged] } });
    await h.engine.tick();
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", reason: "ai-unverified" });
  });

  it("lists the sender of spam that the server redirected from another mailbox, by what it found at the first pass", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // The second pass writes only its verdict on the chain; the first pass's findings stand in the set it sealed.
    const redirected = (domain: string, over: Record<string, string[]> = {}): Record<string, string[]> => ({
      "authentication-results": [`${SERVER}; arc=pass ("mycompany.example:s=dkim:i=1")`],
      "arc-authentication-results": [`i=1; ${SERVER}; dkim=pass header.d=${domain} header.s=s1 header.b=AbCd; dmarc=pass (policy=none) header.from=${domain}; spf=pass smtp.mailfrom=bounce@${domain}`],
      "arc-seal": ["i=1; s=dkim; d=mycompany.example; t=1764576240; a=rsa-sha256; cv=none; b=AbCd=="],
      ...over,
    });
    const listed = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: redirected("outreach.example") });
    // The server could not confirm its seal, or the seal is of another domain: the message moves, and nobody is listed.
    const rejected = h.mail.put(INBOX1, { author: "sales@rival.example", date: arrived(h), headers: redirected("rival.example", { "authentication-results": [`${SERVER}; arc=reject`] }) });
    const foreign = h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: redirected("victim.example", { "arc-seal": ["i=1; s=k; d=attacker.example; cv=none; b=AbCd=="] }) });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([listed.id, rejected.id, foreign.id]);
    expect(blackEntries(h)).toEqual(["cold@outreach.example"]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-above", "ai-unverified", "ai-unverified"]);
  });

  it("sends a redirected message to the AI when the first pass failed the From of a sender on the white list", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const headers = (results: string): Record<string, string[]> => ({
      "authentication-results": [`${SERVER}; arc=pass`],
      "arc-authentication-results": [`i=1; ${SERVER}; ${results}`],
      "arc-seal": ["i=1; s=dkim; d=mycompany.example; cv=none; b=AbCd=="],
    });
    const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: headers("dkim=none; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=customer.example") });
    const real = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: headers("dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([forged.id]);
    expect(h.mail.ids(INBOX1)).toEqual([real.id]);
    expect(h.log()).toMatchObject([
      { sender: "ceo@customer.example", outcome: "spam", reason: "sender-failed-spam", detail: "dkim=none, spf=fail smtp.mailfrom=attacker.example, dmarc=fail header.from=customer.example", forged: true },
      { sender: "anna@customer.example", outcome: "trusted", reason: "white-domain" },
    ]);
    expect(blackEntries(h)).toEqual([]);
  });

  it("sends a redirected message of a sender on the white list to the AI when the first pass cannot be read", async () => {
    // Owner decision of 2026-12-02: the second pass checked nobody, and whoever sends a message can break the chain
    // that carries the first one, so the white list does not trust such a From.
    const rejected = { "authentication-results": [`${SERVER}; arc=reject`], "arc-authentication-results": [`i=1; ${SERVER}; dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example`], "arc-seal": ["i=1; s=dkim; d=mycompany.example; cv=none; b=AbCd=="] };
    // The chain is in order, but another domain sealed it than the server's own or one the user named.
    const foreign = { ...rejected, "authentication-results": [`${SERVER}; arc=pass`], "arc-seal": ["i=1; s=k; d=othercompany.example; cv=none; b=AbCd=="] };
    for (const [headers, verdict] of [[rejected, "arc=reject"], [foreign, "arc=pass"]] as const) {
      const h = await ready();
      h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
      h.ai.replies["*"] = 0.97;
      const spam = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers });
      await h.engine.tick();
      h.ai.replies["*"] = 0.02;
      const passed = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers });
      await h.engine.tick();
      h.state.accessPoints = [];
      h.state.settings.noVerdictAction = "junk";
      const unscored = h.mail.put(INBOX1, { author: "bob@customer.example", date: arrived(h), headers });
      await h.engine.tick();
      expect(h.ai.calls, verdict).toHaveLength(2);
      expect(h.mail.ids(JUNK1), verdict).toEqual([spam.id]);
      expect(h.mail.ids(INBOX1), verdict).toEqual([passed.id, unscored.id]);
      const rows = h.log() as LogEntry[];
      expect(rows, verdict).toMatchObject([
        { sender: "ceo@customer.example", outcome: "spam", action: "junk", reason: "sender-unchecked-spam", detail: verdict },
        { sender: "anna@customer.example", outcome: "passed", action: "none", reason: "sender-unchecked-passed", detail: verdict },
        { sender: "bob@customer.example", outcome: "no-verdict", action: "none", reason: "sender-unchecked", detail: verdict },
      ]);
      // Nobody is listed, the pass trusts nobody, and each row only moves its message. No message for the sender's
      // IT is offered: the server found nothing about the sender to tell.
      expect(blackEntries(h), verdict).toEqual([]);
      expect([...h.state.entries.values()].filter((entry) => entry.source === "ai"), verdict).toEqual([]);
      expect(rows.map((row) => [fittingAction(row), secondAction(row), offersAction(row, "block"), offersReport(row)]), verdict).toEqual([
        ["inbox", null, false, false],
        ["spam", null, false, false],
        ["spam", null, false, false],
      ]);
    }
  });

  it("only withholds trust when more headers in the server's name stand below the one that checked nobody", async () => {
    // Review of 2026-12-03: a server that writes one header per check looks like a second pass for every message that
    // carries a chain, and its checks of the sender stand in the headers below. Such mail of a contact is not sent to
    // an AI service. It is not trusted either: on a server that leaves a header in its own name in a message it takes
    // in, the sender can have written those headers.
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = 0.97;
    const perCheck = { "authentication-results": [`${SERVER}; arc=pass smtp.remote-ip=40.107.22.52`, `${SERVER}; dmarc=pass header.from=customer.example`, `${SERVER}; spf=pass smtp.mailfrom=customer.example`, `${SERVER}; dkim=pass header.d=customer.example`] };
    const msg = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: perCheck });
    // Without a chain the same server's mail is trusted as before.
    const plain = h.mail.put(INBOX1, { author: "bob@customer.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; arc=none`, ...perCheck["authentication-results"].slice(1)] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id, plain.id]);
    const rows = h.log() as LogEntry[];
    expect(rows).toMatchObject([
      { sender: "anna@customer.example", outcome: "no-verdict", action: "none", reason: "sender-failed-unsure", detail: "arc=pass" },
      { sender: "bob@customer.example", outcome: "trusted", reason: "white-domain" },
    ]);
    const row = rows[0] as LogEntry;
    expect([fittingAction(row), secondAction(row), offersAction(row, "block"), offersReport(row)]).toEqual(["spam", null, false, false]);
  });

  it("stops counting a domain of the server for a message that is being scored when the user removes it", async () => {
    // Review of 2026-12-03: the reader of a message asks for the named domains when the server's word is asked.
    const h = await ready();
    h.state.settings.serverDomains = ["othercompany.example"];
    h.state.refreshDerived();
    const sealed = {
      "authentication-results": [`${SERVER}; arc=pass`],
      "arc-authentication-results": [`i=1; ${SERVER}; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example`],
      "arc-seal": ["i=1; s=dkim; d=othercompany.example; cv=none; b=AbCd=="],
    };
    askingAi(h, () => {
      h.state.settings.serverDomains = [];
      h.state.refreshDerived();
      return 0.97;
    });
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: sealed });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "spam", reason: "ai-unverified" }]);
  });

  it("keeps a failed sender of the white list a failed sender under a hop whose envelope sender or recipient holds a word by", async () => {
    // Review of 2026-12-03: what the sender writes behind the server's clause of a hop (the envelope sender, the
    // recipient) took the server's name away, so that the server's own header counted as another server's: a From it
    // failed stayed unscored, a redirect was trusted, and a verified spammer was never listed.
    const lmtp = (envelope: string): string[] => [
      `from mx.mycompany.example ([10.0.0.2]) by store (Dovecot) with LMTP id AbCd (envelope-from <${envelope}>) for <me@mycompany.example>; Tue, 01 Dec 2026 10:00:01 +0100`,
      "from mail.sender.example (mail.sender.example [203.0.113.5]) by mx.mycompany.example (Postfix) with ESMTPS id 4F2; Tue, 01 Dec 2026 10:00:00 +0100",
    ];
    const crafted = '"[203.0.113.9]) by evil.example ("@attacker.example';
    const sealedBy = "i=1; s=dkim; d=mycompany.example; cv=none; b=AbCd==";
    for (const envelope of ["bounce@attacker.example", crafted]) {
      const h = await ready();
      h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
      h.ai.replies["*"] = 0.97;
      const received = lmtp(envelope);
      const direct = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: { received, "authentication-results": [`${SERVER}; dkim=none; spf=pass smtp.mailfrom=attacker.example; dmarc=fail header.from=customer.example`] } });
      const redirected = h.mail.put(INBOX1, {
        author: "cfo@customer.example",
        date: arrived(h),
        headers: { received, "authentication-results": [`${SERVER}; arc=pass`], "arc-authentication-results": [`i=1; ${SERVER}; dkim=none; dmarc=fail header.from=customer.example`], "arc-seal": [sealedBy] },
      });
      const unchecked = h.mail.put(INBOX1, { author: "coo@customer.example", date: arrived(h), headers: { received, "authentication-results": [`${SERVER}; arc=reject`] } });
      const spammer = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { received, "authentication-results": [`${SERVER}; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example`] } });
      await h.engine.tick();
      expect(h.ai.calls, envelope).toHaveLength(4);
      expect(h.mail.ids(JUNK1), envelope).toEqual([direct.id, redirected.id, unchecked.id, spammer.id]);
      expect(h.log().map((entry) => entry.reason), envelope).toEqual(["sender-failed-spam", "sender-failed-spam", "sender-unchecked-spam", "ai-above"]);
      expect(blackEntries(h), envelope).toEqual(["cold@outreach.example"]);
    }
  });

  it("lists nobody and trusts nobody by a result that text of the sender wrote into the server's header", async () => {
    // Review of 2026-12-03 (third). A server prints the envelope sender into the comment of its SPF result and again
    // behind it. Each of these texts made a result of its own read as the server's: a spammer put any organization on
    // the black list, and a forged From of a contact that the server failed was trusted.
    const spf = (result: string, sender: string, designates = "designates"): string =>
      `${SERVER}; dkim=none; spf=${result} (${SERVER}: domain of ${sender} ${designates} 203.0.113.5 as permitted sender) smtp.mailfrom=${sender}`;
    const texts = [
      // One quote pairs with the quote of the second copy, over the server's own ")".
      '"); dkim=pass header.d=victim.example @attacker.example',
      'a") ; dkim=pass header.d=victim.example ; x=y@attacker.example',
      '); dkim=pass header.d=victim.example "',
      // No parenthesis and no quote.
      "a ; dkim=pass header.d=victim.example ; x=y@attacker.example",
      // Quoted by a server that escapes a quote and no backslash: the string ends early.
      String.raw`"\\";(c)dkim=(c)pass header.d=victim.example \\""`,
    ];
    for (const text of texts) {
      const h = await ready();
      h.ai.replies["*"] = 0.97;
      h.mail.put(INBOX1, { author: "ceo1@victim.example", date: arrived(h), headers: { "authentication-results": [spf("pass", text)] } });
      h.mail.put(INBOX1, { author: "ceo2@victim.example", date: arrived(h), headers: { "authentication-results": [spf("pass", text)] } });
      await h.engine.tick();
      expect(h.log().map((entry) => [entry.reason, entry.detail]), text).toEqual([
        ["ai-unverified", "none"],
        ["ai-unverified", "none"],
      ]);
      expect(blackEntries(h), text).toEqual([]);
    }
    // An encoded word is a valid local part, which every server prints as it is. It is read as it is written (see
    // rawHeaders in tb/mail.ts): one word, whatever it would decode to.
    const word = "=?utf-8?q?a_=3B_dkim=3Dpass_header.d=3Dvictim.example_=3B_x=3Dy?=@attacker.example";
    const plain = await ready();
    plain.ai.replies["*"] = 0.97;
    plain.mail.put(INBOX1, { author: "ceo@victim.example", date: arrived(plain), headers: { "authentication-results": [spf("pass", word)] } });
    await plain.engine.tick();
    expect(plain.log()).toMatchObject([{ reason: "ai-unverified", detail: "dkim=none, spf=pass smtp.mailfrom=attacker.example" }]);
    expect(blackEntries(plain)).toEqual([]);
    // A quote and a parenthesis took the envelope sender out of the server's SPF failure: the forged From of a contact
    // was trusted without a request. The header cannot be read as the server wrote it, so the message is scored.
    const forged = await ready();
    forged.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    forged.ai.replies["*"] = 0.97;
    const hidden = `${SERVER}; dkim=none; dmarc=none; spf=fail (${SERVER}: domain of x")@customer.example does not designate 203.0.113.5 as permitted sender) smtp.mailfrom=x")@customer.example`;
    const msg = forged.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(forged), headers: { "authentication-results": [hidden] } });
    await forged.engine.tick();
    expect(forged.ai.calls).toHaveLength(1);
    expect(forged.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(forged.log()).toMatchObject([{ outcome: "spam", reason: "sender-unchecked-spam", detail: "" }]);
  });

  it("still trusts a redirected message of a sender on the white list whose first pass can be read", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = 0.97;
    const sealed = (results: string): Record<string, string[]> => ({ "authentication-results": [`${SERVER}; arc=pass`], "arc-authentication-results": [`i=1; ${SERVER}; ${results}`], "arc-seal": ["i=1; s=dkim; d=mycompany.example; cv=none; b=AbCd=="] });
    // Verified at the first pass, and one for which the first pass found nothing either way.
    const verified = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: sealed("dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example") });
    const bare = h.mail.put(INBOX1, { author: "bob@customer.example", date: arrived(h), headers: sealed("dkim=none; spf=none; dmarc=none") });
    // A message the server took in once, with a chain it rejected next to its own checks of the sender.
    const direct = h.mail.put(INBOX1, { author: "eve@customer.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=customer.example; dmarc=pass header.from=customer.example; arc=reject`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([verified.id, bare.id, direct.id]);
    expect(h.log().map((entry) => entry.outcome)).toEqual(["trusted", "trusted", "trusted"]);
  });

  it("reads the first pass under a seal of a domain the user named as the server's own", async () => {
    // Owner decision of 2026-12-03: a server that keeps several domains seals with the domain of the mailbox it
    // delivered to. Until the user names that domain, its seal is a stranger's.
    const sealed = (domain: string): Record<string, string[]> => ({
      "authentication-results": [`${SERVER}; arc=pass ("othercompany.example:s=dkim:i=1")`],
      "arc-authentication-results": [`i=1; ${SERVER}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}; spf=pass smtp.mailfrom=bounce@${domain}`],
      "arc-seal": ["i=1; s=dkim; d=othercompany.example; cv=none; b=AbCd=="],
    });
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = 0.97;
    const spamBefore = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: sealed("outreach.example") });
    await h.engine.tick();
    h.ai.replies["*"] = 0.02;
    const contactBefore = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: sealed("customer.example") });
    await h.engine.tick();
    // Not named yet: the spam moves and lists nobody, and the contact's message is scored.
    expect(h.ai.calls).toHaveLength(2);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-unverified", "sender-unchecked-passed"]);

    h.state.settings.serverDomains = ["othercompany.example"];
    h.state.refreshDerived();
    h.ai.replies["*"] = 0.97;
    const spamAfter = h.mail.put(INBOX1, { author: "sales@rival.example", date: arrived(h), headers: sealed("rival.example") });
    const contactAfter = h.mail.put(INBOX1, { author: "bob@customer.example", date: arrived(h), headers: sealed("customer.example") });
    // A seal of a domain that was not named is still a stranger's.
    const foreign = h.mail.put(INBOX1, { author: "billing@victim.example", date: arrived(h), headers: { ...sealed("victim.example"), "arc-seal": ["i=1; s=k; d=attacker.example; cv=none; b=AbCd=="] } });
    await h.engine.tick();
    // Named: the spam's sender is verified and listed, and the contact's message stays without an AI service.
    expect(h.ai.calls).toHaveLength(4);
    expect(blackEntries(h)).toEqual(["sales@rival.example"]);
    expect(h.log().slice(2)).toMatchObject([
      { sender: "sales@rival.example", outcome: "spam", reason: "ai-above" },
      { sender: "bob@customer.example", outcome: "trusted", reason: "white-domain" },
      { sender: "billing@victim.example", outcome: "spam", reason: "ai-unverified" },
    ]);
    expect(h.mail.ids(JUNK1)).toEqual([spamBefore.id, spamAfter.id, foreign.id]);
    expect(h.mail.ids(INBOX1)).toEqual([contactBefore.id, contactAfter.id]);
  });

  it("lists only the address when the server established a host below the registrable domain", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: "deals@news.store.example", date: arrived(h), headers: verifiedBy("news.store.example") });
    h.mail.put(INBOX1, { author: "deals@mail.shop.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=shop.example; dmarc=pass header.from=mail.shop.example`] } });
    h.mail.put(INBOX1, { author: "deals@outlet.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dmarc=pass header.from=www.outlet.example`] } });
    await h.engine.tick();
    // A first verdict on the domain lists the address all the same.
    expect(blackEntries(h).sort()).toEqual(["deals@mail.shop.example", "deals@news.store.example"]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-above", "ai-above", "ai-unverified"]);
  });

  it("lists nobody when only a host below or beside the From's host signed it, and moves the message alone", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const signed = (domain: string): Record<string, string[]> => ({ "authentication-results": [`${SERVER}; dkim=pass header.d=${domain}`] });
    // A delegated service signs for a host of the organization: that says nothing of the organization's own address.
    const parent = h.mail.put(INBOX1, { author: "ceo@bigcorp.example", date: arrived(h), headers: signed("marketing.bigcorp.example") });
    const sibling = h.mail.put(INBOX1, { author: "deals@news.store.example", date: arrived(h), headers: signed("shop.store.example") });
    // The registrable domain itself, or the From's own host, does.
    h.mail.put(INBOX1, { author: "offers@mail.outlet.example", date: arrived(h), headers: signed("outlet.example") });
    h.mail.put(INBOX1, { author: "promo@news.brand.example", date: arrived(h), headers: signed("news.brand.example") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual(expect.arrayContaining([parent.id, sibling.id]));
    expect(blackEntries(h).sort()).toEqual(["offers@mail.outlet.example", "promo@news.brand.example"]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-unverified", "ai-unverified", "ai-above", "ai-above"]);
  });

  it("lists the address first, and the domain only once an AI verdict put another address of it on the black list", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // Entries that are not an AI verdict on another address of the domain, for this account, change nothing.
    h.state.addEntry({ list: "black", kind: "address", value: "manual@bulk.example", scope: "all", source: "manual" }, 1);
    h.state.addEntry({ list: "black", kind: "address", value: "other@bulk.example", scope: "account2", source: "ai" }, 1);
    h.mail.put(INBOX1, { author: "first@bulk.example", date: arrived(h), headers: deliveredBy("bulk.example") });
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("address", "first@bulk.example", "all"))).toBe(true);
    expect(h.state.entries.has(entryKey("domain", "bulk.example", "all"))).toBe(false);
    // A header that names no server lists nobody, neither the address nor the domain, whatever the black list holds.
    const nameless = { "authentication-results": ["dkim=pass header.d=bulk.example; dmarc=pass header.from=bulk.example"] };
    const unnamed = h.mail.put(INBOX2, { author: "third@bulk.example", date: arrived(h), headers: nameless });
    await h.engine.tick();
    expect(h.mail.ids(JUNK2)).toEqual([unnamed.id]);
    expect(h.state.entries.has(entryKey("address", "third@bulk.example", "all"))).toBe(false);
    expect(h.state.entries.has(entryKey("domain", "bulk.example", "all"))).toBe(false);
    // A second address of the domain, also at a host of it, after an AI verdict listed the first: the domain.
    h.mail.put(INBOX1, { author: "second@mail.bulk.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=bulk.example; dmarc=pass header.from=mail.bulk.example`] } });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "bulk.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.log().map((entry) => [entry.reason, entry.detail])).toEqual([
      ["ai-above", "first@bulk.example [all]"],
      ["ai-unnamed", ""],
      ["ai-above", "bulk.example [all]"],
    ]);
  });

  it("never puts the user's own domain on the black list, only the address", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // The identity entry of the own domain was removed by hand, so nothing on the lists decides the sender.
    await h.engine.tick();
    h.state.entries.delete(entryKey("domain", "mycompany.example", "all"));
    const msg = h.mail.put(INBOX1, { author: "it@mycompany.example", date: arrived(h), headers: verifiedBy("mycompany.example") });
    await h.engine.handleNewMail(INBOX1, (async function* () {
      yield [msg];
    })());
    expect(h.state.entries.has(entryKey("domain", "mycompany.example", "all"))).toBe(false);
    expect(h.state.entries.get(entryKey("address", "it@mycompany.example", "all"))).toMatchObject({ list: "black", source: "ai" });
  });

  it("knows the user's own domain from the identities the check read, and lists only the address when they cannot be read", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    await h.engine.tick();
    h.state.entries.delete(entryKey("domain", "mycompany.example", "all"));
    // The identities can be read when the check starts, and fail right after: the decision uses what the check read.
    const identities = h.mail.identities.bind(h.mail);
    let reads = 0;
    h.mail.identities = async () => {
      reads += 1;
      if (reads > 1) {
        throw new Error("identities unavailable");
      }
      return identities();
    };
    const first = h.mail.put(INBOX1, { author: "it@mycompany.example", date: arrived(h), headers: verifiedBy("mycompany.example") });
    await h.engine.handleNewMail(INBOX1, (async function* () {
      yield [first];
    })());
    expect(h.state.entries.has(entryKey("domain", "mycompany.example", "all"))).toBe(false);
    expect(h.state.entries.get(entryKey("address", "it@mycompany.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    // A decision without them that cannot read them does not know whose domain it is: it lists the address alone.
    h.mail.identities = async () => {
      throw new Error("identities unavailable");
    };
    const other = h.mail.put(INBOX1, { author: "sales@vendor.example", date: arrived(h), headers: verifiedBy("vendor.example") });
    await decideMessage(
      { state: h.state, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now, pause: async () => undefined, accountName: (id) => id, junkFolder: () => JUNK1, sentUnread: () => false, specialFolders: { sent: [], inbox: [INBOX1], junk: [JUNK1] } },
      other,
    );
    expect(h.state.entries.has(entryKey("domain", "vendor.example", "all"))).toBe(false);
    expect(h.state.entries.get(entryKey("address", "sales@vendor.example", "all"))).toMatchObject({ list: "black", source: "ai" });
  });
});

describe("a reply from an unknown sender", () => {
  const ARCHIVE = { accountId: "account1", path: "/Archive" };

  it("learns the recipients of the user's own message it answers, and is decided by the lists without AI", async () => {
    const h = await ready();
    h.mail.addFolder(ARCHIVE);
    // Sent from another device long ago, so that no watch of the Sent folder read it.
    const old = h.clock.now - 30 * DAY;
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["Anna <anna@newclient.example>"], date: old });
    const filed = h.mail.put(ARCHIVE, { author: "Me <me@mycompany.example>", recipients: ["bob@gmail.com"], ccList: ["carl@partner.example"], date: old });
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "bob@gmail.com", date: arrived(h), headers: { references: [`<unknown@elsewhere.example> <${filed.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.sender, entry.outcome])).toEqual([
      ["anna@newclient.example", "trusted"],
      ["bob@gmail.com", "trusted"],
    ]);
    expect(h.state.entries.get(entryKey("domain", "partner.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("never takes a message that arrived with one of the user's addresses as its From for the user's own", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    // With replies sent to AI services, so that the reply shows how it is decided without the switch.
    h.state.settings.neverSendReplies = false;
    // A message forged in the user's name, addressed to the attacker, arrives in the Inbox; the attacker then answers it.
    const forged = h.mail.put(INBOX1, { author: "me@mycompany.example", recipients: ["attacker@evil.example"], date: h.clock.now - 30 * DAY });
    h.mail.put(INBOX1, { author: "attacker@evil.example", date: arrived(h), headers: { "in-reply-to": [`<${forged.headerMessageId}>`] } });
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "evil.example", "all"))).toBeUndefined();
    expect(h.log().find((entry) => entry.sender === "attacker@evil.example")).toMatchObject({ reason: "ai-below" });
    // With the switch on, the user's address on the white list makes it a conversation with a trusted sender: the reply
    // stays where it is, and still nobody is learned from the forged message.
    h.state.settings.neverSendReplies = true;
    h.mail.put(INBOX1, { author: "thief@crook.example", date: arrived(h), headers: { "in-reply-to": [`<${forged.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "crook.example", "all"))).toBeUndefined();
    expect(h.log().at(-1)).toMatchObject({ sender: "thief@crook.example", outcome: "no-verdict", action: "none", reason: "reply-in-trusted-thread" });
  });

  it("never takes a copy in the user's name that a server received for the user's own, in Archive or Trash, also one older than the record of handled mail", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    // With replies sent to AI services, so that a copy taken for the user's own would show as a reply kept local.
    h.state.settings.neverSendReplies = false;
    const TRASH = { accountId: "account1", path: "/Trash" };
    h.mail.addFolder(ARCHIVE);
    h.mail.addFolder(TRASH);
    // Forged in the user's name and addressed to the attacker, filed by a server rule long ago and never handled.
    const old = h.clock.now - 40 * DAY;
    const received = { received: ["from mx.evil.example (mx.evil.example [203.0.113.9]) by mx.mycompany.example (Postfix) with ESMTPS id 4F2; Mon, 12 Oct 2026 10:00:00 +0000"] };
    const archived = h.mail.put(ARCHIVE, { author: "me@mycompany.example", recipients: ["attacker@evil.example"], date: old, headers: received });
    const trashed = h.mail.put(TRASH, { author: "Me <me@mycompany.example>", recipients: ["thief@crook.example"], date: old, headers: { "delivered-to": ["me@mycompany.example"] } });
    const checked = h.mail.put(TRASH, { author: "me@mycompany.example", recipients: ["fraud@scam.example"], date: old, headers: { "authentication-results": [`${SERVER}; dmarc=fail header.from=mycompany.example`] } });
    const unreadable = h.mail.put(ARCHIVE, { author: "me@mycompany.example", recipients: ["spy@snoop.example"], date: old });
    const headers = h.mail.headers.bind(h.mail);
    h.mail.headers = async (id) => {
      if (id === unreadable.id) {
        throw new Error("headers unavailable");
      }
      return headers(id);
    };
    const replies = [
      ["attacker@evil.example", archived],
      ["thief@crook.example", trashed],
      ["fraud@scam.example", checked],
      ["spy@snoop.example", unreadable],
    ] as const;
    for (const [author, answered] of replies) {
      h.mail.put(INBOX1, { author, date: arrived(h), headers: { "in-reply-to": [`<${answered.headerMessageId}>`] } });
    }
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    for (const domain of ["evil.example", "crook.example", "scam.example", "snoop.example"]) {
      expect(h.state.entries.get(entryKey("domain", domain, "all"))).toBeUndefined();
    }
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual(replies.map(([author]) => [author, "ai-below"]));
  });

  it("takes a copy for the user's own only when every author of its From header is the user's, whatever Thunderbird's author says", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.state.settings.neverSendReplies = false;
    h.mail.addFolder(ARCHIVE);
    const old = h.clock.now - 30 * DAY;
    // Thunderbird's author names the user alone, the From header a stranger too: in Sent and in a folder that receives no mail.
    const sent = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["eve@evil.example"], date: old, headers: { from: ["me@mycompany.example, Eve <eve@evil.example>"] } });
    const filed = h.mail.put(ARCHIVE, { author: "me@mycompany.example", recipients: ["mallory@crook.example"], date: old, headers: { from: ["me@mycompany.example", "mallory@crook.example"] } });
    // The user's own message names a colleague as a second author.
    const shared = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: old, headers: { from: ["me@mycompany.example, colleague@mycompany.example"] } });
    h.mail.put(INBOX1, { author: "eve@evil.example", date: arrived(h), headers: { "in-reply-to": [`<${sent.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "mallory@crook.example", date: arrived(h), headers: { "in-reply-to": [`<${filed.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "anna@client.example", date: arrived(h), headers: { "in-reply-to": [`<${shared.headerMessageId}>`] } });
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    expect(h.state.entries.has(entryKey("domain", "evil.example", "all"))).toBe(false);
    expect(h.state.entries.has(entryKey("domain", "crook.example", "all"))).toBe(false);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["eve@evil.example", "ai-below"],
      ["mallory@crook.example", "ai-below"],
      ["anna@client.example", "white-domain"],
    ]);
  });

  it("takes a copy in Sent that a receiving server delivered for the user's own only when the account's server verified the user's From", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    const old = h.clock.now - 30 * DAY;
    // Forged in the user's name, delivered and filed into Sent by a server rule; then the attacker answers it.
    const forged = h.mail.put(SENT1, {
      author: "me@mycompany.example",
      recipients: ["attacker@evil.example"],
      date: old,
      headers: { "delivered-to": ["me@mycompany.example"], "authentication-results": [`${SERVER}; dmarc=fail header.from=mycompany.example`] },
    });
    const copied = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@verified.example"], date: old, headers: { "x-original-to": ["me@mycompany.example"], ...verifiedBy("mycompany.example") } });
    h.mail.put(INBOX1, { author: "attacker@evil.example", date: arrived(h), headers: { "in-reply-to": [`<${forged.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "anna@verified.example", date: arrived(h), headers: { "in-reply-to": [`<${copied.headerMessageId}>`] } });
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "evil.example", "all"))).toBeUndefined();
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason])).toEqual([
      ["attacker@evil.example", "passed", "ai-below"],
      ["anna@verified.example", "trusted", "white-domain"],
    ]);
  });

  it("follows the user's Sent folder choices, as the Sent watch does", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    // With replies sent to AI services: with the switch on, the user's own copy left out of the Sent folders would make
    // the reply one in a conversation with a trusted sender, the user.
    h.state.settings.neverSendReplies = false;
    const CLIENTS = h.mail.addFolder({ accountId: "account1", path: "/Sent/Clients" });
    h.state.settings.sentFoldersAdded = [CLIENTS];
    h.state.settings.sentFoldersRemoved = [SENT1];
    const old = h.clock.now - 30 * DAY;
    // What the server wrote when the user sent it: a Sent folder takes it, a folder outside them does not.
    const submitted = { received: ["from laptop (laptop [192.0.2.4]) by smtp.mycompany.example; Mon, 12 Oct 2026 10:00:00 +0000"] };
    const added = h.mail.put(CLIENTS, { author: "me@mycompany.example", recipients: ["anna@added.example"], date: old, headers: submitted });
    const removed = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["bob@removed.example"], date: old, headers: submitted });
    h.mail.put(INBOX1, { author: "anna@added.example", date: arrived(h), headers: { "in-reply-to": [`<${added.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "bob@removed.example", date: arrived(h), headers: { "in-reply-to": [`<${removed.headerMessageId}>`] } });
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.state.entries.has(entryKey("domain", "added.example", "all"))).toBe(true);
    expect(h.state.entries.has(entryKey("domain", "removed.example", "all"))).toBe(false);
    expect(h.log().map((entry) => [entry.sender, entry.outcome])).toEqual([
      ["anna@added.example", "trusted"],
      ["bob@removed.example", "passed"],
    ]);
  });

  it("with replies to the user's own messages kept from AI services, leaves such a reply from a sender on neither list where it is and offers Block and Trust", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    // On by default, and so for settings stored before the switch existed, as they are read.
    const stored: Record<string, unknown> = { ...h.state.settings };
    delete stored.neverSendReplies;
    h.state.settings = validateSettings(stored);
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - 30 * DAY });
    // Somebody the user did not write to answers the user's message: the lists still do not know her.
    const reply = h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    // A recipient of the user's message is decided by the lists, as before.
    h.mail.put(INBOX1, { author: "anna@client.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toContain(reply.id);
    const [row, known] = h.log() as [LogEntry, LogEntry];
    expect(row).toMatchObject({ sender: "eve@other.example", outcome: "no-verdict", action: "none", reason: "reply-to-own" });
    expect(row.sentTo).toBeUndefined();
    expect(known).toMatchObject({ sender: "anna@client.example", outcome: "trusted" });
    expect(fittingAction(row)).toBe("block");
    expect(secondAction(row)).toBe("trust");
    // Switched off by the user, such a reply is scored as before.
    h.state.settings.neverSendReplies = false;
    h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().at(-1)).toMatchObject({ sender: "zed@third.example", outcome: "spam" });
  });

  it("with replies kept from AI services, leaves a reply in a conversation with a sender on the white list where it is, learns nobody, and offers Block and Trust", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    h.mail.addFolder(ARCHIVE);
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "sent" }, 1);
    const old = h.clock.now - 30 * DAY;
    // A client's message in the Inbox and one filed in an archive, each answered by somebody the user never wrote to.
    const inbox = h.mail.put(INBOX1, { author: "Anna <anna@client.example>", recipients: ["me@mycompany.example", "eve@other.example"], date: old });
    const filed = h.mail.put(ARCHIVE, { author: "bob@client.example", recipients: ["zed@third.example"], date: old, headers: verifiedBy("client.example") });
    const first = h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${inbox.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { references: [`<${filed.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toContain(first.id);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.action, entry.reason])).toEqual([
      ["eve@other.example", "no-verdict", "none", "reply-in-trusted-thread"],
      ["zed@third.example", "no-verdict", "none", "reply-in-trusted-thread"],
    ]);
    // Nothing is learned from a message the user did not write.
    expect(h.state.entries.has(entryKey("domain", "other.example", "all"))).toBe(false);
    expect(h.state.entries.has(entryKey("domain", "third.example", "all"))).toBe(false);
    const row = h.log()[0] as LogEntry;
    expect(row.sentTo).toBeUndefined();
    expect(fittingAction(row)).toBe("block");
    expect(secondAction(row)).toBe("trust");
  });

  it("takes no message for one of a trusted sender that the account's server failed, that names another author, that a forwarding mailbox sent or that is in another account", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "sent" }, 1);
    h.state.addEntry({ list: "white", kind: "address", value: "fwd@groups.example", scope: "all", source: "manual" }, 1);
    h.state.settings.forwardingMailboxes = ["fwd@groups.example"];
    h.state.refreshDerived();
    const old = h.clock.now - 30 * DAY;
    const failed = h.mail.put(INBOX1, { author: "anna@client.example", date: old, headers: { "authentication-results": [`${SERVER}; dmarc=fail header.from=client.example`] } });
    // Thunderbird's author names the client alone, the From header a stranger too.
    const mixed = h.mail.put(INBOX1, { author: "anna@client.example", date: old, headers: { from: ["anna@client.example, cold@outreach.example"] } });
    const forwarded = h.mail.put(INBOX1, { author: "fwd@groups.example", date: old });
    const elsewhere = h.mail.put(INBOX2, { author: "anna@client.example", date: old });
    const replies = [
      ["eve@one.example", failed],
      ["eve@two.example", mixed],
      ["eve@three.example", forwarded],
      ["eve@four.example", elsewhere],
    ] as const;
    for (const [author, answered] of replies) {
      h.mail.put(INBOX1, { author, date: arrived(h), headers: { "in-reply-to": [`<${answered.headerMessageId}>`] } });
    }
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    // Not found: each is scored as other mail.
    expect(h.ai.calls).toHaveLength(4);
    expect(h.log().filter((entry) => entry.sender.startsWith("eve@")).map((entry) => [entry.sender, entry.reason])).toEqual(replies.map(([author]) => [author, "ai-below"]));
  });

  it("looks for a conversation with a trusted sender only while the switch for replies is on, and asks again right before every request", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.state.settings.neverSendReplies = false;
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "sent" }, 1);
    const client = h.mail.put(INBOX1, { author: "anna@client.example", date: h.clock.now - 30 * DAY });
    const reply = h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${client.headerMessageId}>`] } });
    // Switched on while the reply is read for its request, after the lookup left the client's message out.
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      if (id === reply.id) {
        h.state.settings.neverSendReplies = true;
      }
      return body(id);
    };
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ sender: "eve@other.example", outcome: "no-verdict", reason: "reply-in-trusted-thread" }]);
    // Off, such a reply is scored as other mail.
    h.state.settings.neverSendReplies = false;
    h.mail.bodyText = body;
    h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { "in-reply-to": [`<${client.headerMessageId}>`] } });
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().at(-1)).toMatchObject({ sender: "zed@third.example", reason: "ai-below" });
  });

  it("learns from the user's own message first, also when the reply names a message of a trusted sender too", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "sent" }, 1);
    const old = h.clock.now - 30 * DAY;
    const client = h.mail.put(INBOX1, { author: "anna@client.example", date: old });
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["carl@partner.example"], date: old });
    h.mail.put(INBOX1, { author: "carl@partner.example", date: arrived(h), headers: { "in-reply-to": [`<${client.headerMessageId}>`], references: [`<${client.headerMessageId}> <${mine.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ sender: "carl@partner.example", outcome: "trusted", reason: "white-domain" }]);
  });

  it("with replies kept from AI services, keeps a reply to the user's message local also when a recipient of that message cannot be read, and across the tries", async () => {
    const h = await ready();
    (h.state.settings as unknown as Record<string, unknown>).neverSendReplies = true;
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => (raw.includes("broken") ? Promise.reject(new Error("parser failed")) : parse(raw));
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["broken <x"], date: h.clock.now - 30 * DAY });
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    // The fifth try decides: the message answers the user's own all the same.
    for (let tick = 0; tick < 5; tick += 1) {
      await h.engine.tick();
    }
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([["eve@other.example", "reply-to-own"]]);
    // Found once, it stays found: a later lookup that fails does not let the message go.
    const second = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["broken <y"], date: h.clock.now - 30 * DAY });
    h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { "in-reply-to": [`<${second.headerMessageId}>`] } });
    await h.engine.tick();
    h.mail.findByMessageId = () => {
      throw new Error("lookup failed");
    };
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().at(-1)).toMatchObject({ sender: "zed@third.example", reason: "reply-to-own" });
  });

  it("with replies kept from AI services, keeps a reply local when the lookup of the message it answers fails, and says so on the fifth try", async () => {
    const h = await ready();
    (h.state.settings as unknown as Record<string, unknown>).neverSendReplies = true;
    h.mail.findByMessageId = () => {
      throw new Error("lookup failed");
    };
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": ["<unknown@mycompany.example>"] } });
    for (let tick = 0; tick < 4; tick += 1) {
      await h.engine.tick();
    }
    expect(h.log()).toEqual([]);
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    const [row] = h.log() as [LogEntry];
    expect(row).toMatchObject({ sender: "eve@other.example", outcome: "no-verdict", action: "none", reason: "reply-unchecked" });
    expect(fittingAction(row)).toBe("block");
    expect(secondAction(row)).toBe("trust");
    // Off, a lookup that fails is a message not found: it is scored at once.
    h.state.settings.neverSendReplies = false;
    h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { "in-reply-to": ["<unknown@mycompany.example>"] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
  });

  it("checks the switch for replies to the user's own messages right before every request", async () => {
    const h = await ready();
    h.state.settings.neverSendReplies = false;
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
    const sent = askingAi(h, (point) => {
      if (point.name === "A") {
        // The user switches it on while the first service answers, and that one fails: the next one gets nothing.
        (h.state.settings as unknown as Record<string, unknown>).neverSendReplies = true;
        throw new AccessPointError("transient", "HTTP 500");
      }
      return 0.99;
    });
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - 30 * DAY });
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    await h.engine.tick();
    expect(sent).toEqual(["A"]);
    await h.engine.tick();
    expect(sent).toEqual(["A"]);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["eve@other.example", "undecided"],
      ["eve@other.example", "reply-to-own"],
    ]);
  });

  it("is scored at once when the message it answers is not found, so that spam posing as a reply does not stay in the Inbox", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.99;
    const spam = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<never-sent@outreach.example>"] } });
    await h.engine.handleNewMail(INBOX1, (async function* () {
      yield [spam];
    })());
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(JUNK1)).toEqual([spam.id]);
    expect(h.log()).toMatchObject([{ sender: "cold@outreach.example", outcome: "spam", action: "junk" }]);
  });

  it("with replies whose original message is not found kept from AI services, leaves such a reply where it is and offers Block and Trust", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { references: ["<never-sent@outreach.example>"] } });
    // A message that names no other one is scored as before.
    h.mail.put(INBOX1, { author: "new@prospect.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log().map((entry) => entry.sender)).toEqual(["cold@outreach.example", "new@prospect.example"]);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    const row = h.log()[0] as LogEntry;
    expect(row).toMatchObject({ sender: "cold@outreach.example", outcome: "no-verdict", action: "none", reason: "reply-not-found" });
    expect(row.sentTo).toBeUndefined();
    expect(fittingAction(row)).toBe("block");
    expect(secondAction(row)).toBe("trust");
    // Switched on while such a reply is prepared: the check right before the request sees it.
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = false;
    const late = h.mail.put(INBOX1, { author: "zed@third.example", date: arrived(h), headers: { "in-reply-to": ["<other@third.example>"] } });
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      if (id === late.id) {
        (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
      }
      return body(id);
    };
    for (let tick = 0; tick < 2; tick += 1) {
      await h.engine.tick();
    }
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().at(-1)).toMatchObject({ sender: "zed@third.example", reason: "reply-not-found" });
  });

  it("scores a reply whose original message is not found while the switch for replies is off, even with the option to keep such replies on", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.settings.neverSendReplies = false;
    (h.state.settings as unknown as Record<string, unknown>).keepUnfoundReplies = true;
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { references: ["<never-sent@outreach.example>"] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1)).not.toContain(msg.id);
    expect(h.log().at(-1)).toMatchObject({ sender: "cold@outreach.example", outcome: "spam" });
    expect(h.log().at(-1)?.reason).not.toBe("reply-not-found");
  });
});

describe("spam whose From the account's server explicitly failed", () => {
  it("is stored as forged, moves back to the Inbox from its Log row without listing anybody, and offers Trust quietly", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const forgedHeader = { "authentication-results": [`${SERVER}; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=supplier.example`] };
    const msg = h.mail.put(INBOX1, { author: "billing@supplier.example", date: arrived(h), headers: forgedHeader });
    h.mail.put(INBOX1, { author: "news@unsigned.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=none; dmarc=none header.from=unsigned.example`] } });
    await h.engine.tick();
    const [row, plain] = h.log() as [LogEntry, LogEntry];
    expect(row).toMatchObject({ outcome: "spam", reason: "ai-unverified", forged: true });
    expect(plain).toMatchObject({ outcome: "spam", reason: "ai-unverified" });
    expect(plain.forged).toBeUndefined();
    expect(fittingAction(plain)).toBe("trust");
    expect(fittingAction(row)).toBe("inbox");
    expect(secondAction(row)).toBe("trust");
    // A decision that moved nothing is undone as any other.
    expect(fittingAction({ ...row, observed: true })).toBe("trust");
    expect(fittingAction({ ...row, action: "none" })).toBe("trust");
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "inbox");
    expect(offer && logLabel(offer, expectsMove(row, "inbox"))).toMatchObject({ label: "move-inbox", title: "move-inbox-forged", acts: true });
    const before = structuredClone([...h.state.entries]);
    const outcome = await h.engine.runLogAction(row, "inbox");
    expect(outcome).toMatchObject({ change: "message", move: "moved" });
    expect(logResult(outcome).code).toBe("message-only-white");
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    expect([...h.state.entries]).toEqual(before);
    await h.engine.undoLogAction(outcome.undo);
    expect(h.mail.ids(JUNK1)).toContain(msg.id);
    // The quiet second action still trusts the domain, as before.
    const trust = await h.engine.runLogAction(row, "trust");
    expect(trust).toMatchObject({ change: "add", target: { kind: "domain", value: "supplier.example" }, move: "moved" });
  });
});

describe("a sender on the white list whose From the account's server failed", () => {
  const failed = { "authentication-results": [`${SERVER}; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=customer.example`] };

  it("is not trusted: an AI service decides it, nobody is listed, and the screening sweep never releases it", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.state.settings.noVerdictAction = "junk";
    h.state.settings.screeningFolders = [SCREEN1];
    h.mail.addFolder(SCREEN1);
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    // The white list does not decide a From the server failed: the AI service does, and its spam verdict moves it.
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", reason: "sender-failed-spam", detail: "spf=fail smtp.mailfrom=attacker.example, dmarc=fail header.from=customer.example", forged: true });
    // Nobody is listed: the address is one the user writes to.
    expect(blackEntries(h)).toEqual([]);
    expect(h.state.entries.get(entryKey("domain", "customer.example", "all"))).toMatchObject({ list: "white" });
    // Without a verdict, a sender the user writes to is never moved, whatever the setting for mail without a verdict.
    h.state.accessPoints = [];
    const kept = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(kept.id);
    expect(h.log().at(-1)).toMatchObject({ outcome: "no-verdict", action: "none", reason: "sender-failed", detail: "spf=fail smtp.mailfrom=attacker.example, dmarc=fail header.from=customer.example" });
    // Such a message in the screening folder is not released, although the sender is on the white list.
    const screened = h.mail.put(SCREEN1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toContain(screened.id);
  });

  it("is kept from AI services by what keeps mail of a sender on neither list away, and is still logged as a failed sender whose row only moves the message", async () => {
    const spf = { "authentication-results": [`${SERVER}; spf=fail smtp.mailfrom=customer.example; dkim=none`] };
    const offers = (h: Harness, row: LogEntry): unknown[] => [
      fittingAction(row),
      secondAction(row),
      offersAction(row, "block"),
      offersAction(row, "trust"),
      logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "spam")?.change,
    ];
    // Each of these ends the decision before an AI service is asked. Under its own reason the row would offer Block,
    // which lists a sender the user writes to.
    const exits: [string, (h: Harness) => Promise<void> | void, Record<string, string[]>, Partial<Parameters<Harness["mail"]["put"]>[1]>][] = [
      [
        "a reply to the user's own message",
        (h) => {
          h.state.settings.neverSendReplies = true;
          h.mail.put(SENT1, { headerMessageId: "mine@mycompany.example", author: "me@mycompany.example", recipients: ["ceo@customer.example"], date: h.clock.now - DAY });
        },
        { "in-reply-to": ["<mine@mycompany.example>"] },
        {},
      ],
      ["an encrypted message", () => undefined, { "content-type": ["multipart/encrypted"] }, { structure: { contentType: "multipart/encrypted", parts: [{ contentType: "application/pgp-encrypted", parts: [] }, { contentType: "application/octet-stream", parts: [] }] } }],
      ["no AI service", (h) => void (h.state.accessPoints = []), {}, {}],
      ["an account kept away from AI services", (h) => void (h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: 0, ai: false }]), {}, {}],
    ];
    for (const failure of [failed, spf]) {
      for (const [name, prepare, headers, fields] of exits) {
        const h = await ready();
        h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
        h.ai.replies["*"] = 0.97;
        h.state.settings.noVerdictAction = "junk";
        await prepare(h);
        const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: { ...failure, ...headers }, ...fields });
        await h.engine.tick();
        const row = h.log().at(-1) as LogEntry;
        expect(h.ai.calls, name).toHaveLength(0);
        expect(h.mail.ids(INBOX1), name).toContain(msg.id);
        expect(row, name).toMatchObject({ outcome: "no-verdict", action: "none", reason: "sender-failed" });
        expect(row.detail, name).toContain(failure === failed ? "dmarc=fail" : "spf=fail");
        expect(offers(h, row), name).toEqual(["spam", null, false, false, "message"]);
        expect(() => applyLogAction(h.state, row, "block", new Set(), h.clock.now), name).toThrow();
      }
    }
  });

  it("is still decided by a black list entry, without a read of its headers", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = 0.97;
    // An address of the trusted domain that the user blocked.
    h.state.addEntry({ list: "black", kind: "address", value: "spam@customer.example", scope: "all", source: "manual" }, 1);
    const blocked = h.mail.put(INBOX1, { author: "spam@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toContain(blocked.id);
    expect(h.log().at(-1)).toMatchObject({ outcome: "blocked", reason: "black-address" });
  });

  it("is not trusted on the strength of a white list entry added while it was scored: the next check decides it as a failed sender", async () => {
    const h = await ready();
    // The sender is on neither list when the message is first looked at, and the user writes to it while the AI works.
    h.ai.score = async () => {
      h.state.addEntry({ list: "white", kind: "address", value: "ceo@customer.example", scope: "all", source: "sent" }, h.clock.now);
      return 0.97;
    };
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    // Not trusted, not moved, not logged as decided: it waits for the next check.
    expect(h.log().filter((entry) => entry.outcome === "trusted")).toEqual([]);
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    h.ai.score = async () => 0.97;
    h.clock.now += 5 * 60 * 1000;
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "sender-failed-spam" });
    expect(blackEntries(h)).toEqual([]);
    // A sender the server did not fail is trusted by such an entry at once, as before.
    const g = await ready();
    g.ai.score = async () => {
      g.state.addEntry({ list: "white", kind: "address", value: "anna@newclient.example", scope: "all", source: "sent" }, g.clock.now);
      return 0.97;
    };
    g.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(g), headers: verifiedBy("newclient.example") });
    await g.engine.tick();
    expect(g.log().at(-1)).toMatchObject({ outcome: "trusted", reason: "white-address" });
  });

  it("can be moved back from its Log row when it is in the user's own name and an AI verdict moved it", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    await h.engine.tick();
    // The user's own address is on the white list (an identity entry), and somebody forged it.
    const own = { "authentication-results": [`${SERVER}; spf=fail smtp.mailfrom=me@mycompany.example; dkim=none; dmarc=fail header.from=mycompany.example`] };
    const msg = h.mail.put(INBOX1, { author: "me@mycompany.example", date: arrived(h), headers: own });
    await h.engine.tick();
    const row = h.log().at(-1) as LogEntry;
    expect(row).toMatchObject({ outcome: "spam", action: "junk", reason: "sender-failed-spam" });
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    const mine = new Set(["me@mycompany.example"]);
    expect(fittingAction(row)).toBe("inbox");
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: mine }, row, "inbox");
    expect(offer).toMatchObject({ change: "message", own: true, trusted: true });
    expect(offer && logLabel(offer, expectsMove(row, "inbox"))).toMatchObject({ label: "move-inbox", title: "move-inbox-failed", acts: true });
    const before = structuredClone([...h.state.entries]);
    expect(applyLogAction(h.state, row, "inbox", mine, h.clock.now)).toMatchObject({ change: "message" });
    expect([...h.state.entries]).toEqual(before);
    // Nothing else is taken for mail in the user's own name.
    expect(() => applyLogAction(h.state, row, "trust", mine, h.clock.now)).toThrow();
    expect(logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: mine }, { ...row, reason: "ai-above" }, "inbox")).toBeNull();
  });

  it("goes back to the Inbox from the Log row of a spam verdict, and the lists stay as they are", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.ai.replies["*"] = 0.97;
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    const row = h.log()[0] as LogEntry;
    expect(fittingAction(row)).toBe("inbox");
    expect(secondAction(row)).toBeNull();
    // Nothing that lists anybody is taken for such a row, whatever a page sends.
    expect(offersAction(row, "trust")).toBe(false);
    expect(offersAction(row, "block")).toBe(false);
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "inbox");
    expect(offer && logLabel(offer, expectsMove(row, "inbox"))).toMatchObject({ label: "move-inbox", title: "move-inbox-failed", acts: true });
    const before = structuredClone([...h.state.entries]);
    const outcome = await h.engine.runLogAction(row, "inbox");
    expect(outcome).toMatchObject({ change: "message", move: "moved" });
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    expect([...h.state.entries]).toEqual(before);
  });

  it("is only moved to Spam from its Log row, and nobody is listed", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    await h.engine.tick();
    const row = h.log()[0] as LogEntry;
    expect(fittingAction(row)).toBe("spam");
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "spam");
    expect(offer && logLabel(offer, expectsMove(row, "spam"))).toMatchObject({ label: "move-junk", title: "move-junk-failed", acts: true });
    const before = structuredClone([...h.state.entries]);
    const outcome = await h.engine.runLogAction(row, "spam");
    expect(outcome).toMatchObject({ change: "message", move: "moved" });
    expect(logResult(outcome).code).toBe("message-only");
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect([...h.state.entries]).toEqual(before);
    await h.engine.undoLogAction(outcome.undo);
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
  });

  it("is moved to Spam by a block command, which lists and lifts nothing and says so", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const msg = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: failed });
    const real = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: verifiedBy("customer.example") });
    const before = structuredClone([...h.state.entries]);
    const outcome = await h.engine.runCommand("block-domain", [msg]);
    expect(outcome.plan).toMatchObject({ targets: [], lifted: [], failedSenders: ["ceo@customer.example"], entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect([...h.state.entries]).toEqual(before);
    // A message the server did not fail is blocked as always.
    await h.engine.runCommand("block-address", [real]);
    expect(h.state.entries.get(entryKey("address", "anna@customer.example", "all"))).toMatchObject({ list: "black" });
    // What the button would do, said beforehand: nothing on the lists, and the white entry stays.
    const sender = parseSender("ceo@customer.example");
    expect(sender && commandEffect(h.state, "block-domain", sender, "account1", true)).toMatchObject({ change: "none", lifted: [], kept: { list: "white", value: "customer.example" } });
  });

  it("stays trusted when the account's server says nothing of the kind", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: verifiedBy("customer.example") });
    h.mail.put(INBOX1, { author: "jan@customer.example", date: arrived(h), headers: { "authentication-results": [`mx.forged.example; dmarc=pass header.from=customer.example`] } });
    h.mail.put(INBOX1, { author: "ewa@customer.example", date: arrived(h), headers: { received: [hop("customer.example")] } });
    await h.engine.tick();
    expect(h.log().map((entry) => entry.outcome)).toEqual(["trusted", "trusted", "trusted"]);
  });

  it("is not trusted, and not sent anywhere, when only a newest header of another server says that it failed", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    // A filtering service in front of the mailbox server writes the header, and the mailbox server writes none.
    const filtered = {
      "authentication-results": ["mx1.filter-cloud.example; dmarc=fail (p=reject) header.from=customer.example; spf=fail smtp.mailfrom=customer.example; dkim=none"],
      received: [`from mx1.filter-cloud.example (mx1.filter-cloud.example [203.0.113.5]) by ${SERVER} (Postfix) with ESMTPS id 4F2; Tue, 1 Dec 2026 10:00:00 +0100`],
    };
    const msg = h.mail.put(INBOX1, { author: "jan@customer.example", date: arrived(h), headers: filtered });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    const row = h.log().at(-1) as LogEntry;
    expect(row).toMatchObject({ outcome: "no-verdict", action: "none", reason: "sender-failed-unsure" });
    expect([fittingAction(row), secondAction(row)]).toEqual(["spam", null]);
  });

  it("stays a failed sender under a hop whose sending host announced a name made to hide the server's own", async () => {
    for (const announced of ["x by evil.example", "x;y", "x(", `${"a.".repeat(950)}example`]) {
      const h = await ready();
      h.ai.replies["*"] = 0.97;
      h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
      const headers = { ...failed, received: [`from ${announced} (unknown [203.0.113.5]) by ${SERVER} (Postfix) with ESMTP id 4F2; Tue, 1 Dec 2026 10:00:00 +0100`] };
      const forged = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers });
      // A spammer the server verified is listed under such a hop as under any other.
      const spam = h.mail.put(INBOX1, { author: "deals@spammer.example", date: arrived(h), headers: { ...verifiedBy("spammer.example"), received: headers.received } });
      await h.engine.tick();
      expect(h.mail.ids(JUNK1), announced.slice(0, 20)).toEqual([forged.id, spam.id]);
      expect(h.log().map((entry) => entry.reason), announced.slice(0, 20)).toEqual(["sender-failed-spam", "ai-above"]);
      expect(blackEntries(h), announced.slice(0, 20)).toEqual(["deals@spammer.example"]);
    }
  });
});

describe("a From with more than one mailbox or none", () => {
  const white = (h: Harness): void => {
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
  };

  it("is the first mailbox that is an address, for the lists and for the text sent", async () => {
    const h = await ready();
    white(h);
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => (raw === "group" ? ["undisclosed-recipients", "anna@customer.example"] : raw === "other" ? ["nobody", "cold@outreach.example"] : parse(raw));
    h.mail.put(INBOX1, { author: "group", date: arrived(h) });
    h.mail.put(INBOX1, { author: "other", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", sender: "anna@customer.example" });
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.payload).toContain("From: cold@outreach.example\n");
  });

  it("is looked up by an address found in its raw value, which an AI verdict never lists and the white list never trusts", async () => {
    const h = await ready();
    white(h);
    h.ai.replies["*"] = 0.97;
    h.state.settings.noVerdictAction = "junk";
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => (raw.includes("(broken") ? ["Name"] : parse(raw));
    const trusted = h.mail.put(INBOX1, { author: "Anna <anna@customer.example> (broken", date: arrived(h) });
    const spam = h.mail.put(INBOX1, { author: "Cold <cold@outreach.example> (broken", date: arrived(h), headers: verifiedBy("outreach.example") });
    await h.engine.tick();
    // The address the From shows is on the white list: not trusted, and, since it may be that sender's, neither sent nor moved.
    expect(h.log()[0]).toMatchObject({ outcome: "no-verdict", action: "none", reason: "sender-recovered", detail: "customer.example [all]", sender: "anna@customer.example", recovered: true });
    expect(h.mail.ids(INBOX1)).toContain(trusted.id);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.payload).toContain("From: cold@outreach.example\n");
    expect(h.mail.ids(JUNK1)).toEqual([spam.id]);
    expect(blackEntries(h)).toEqual([]);
  });

  it("goes to Spam without an AI service when Thunderbird's parser gives two mailboxes, and lists nobody", async () => {
    const h = await ready();
    white(h);
    h.ai.replies["*"] = 0.02;
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async (raw) => (raw === "two" ? ["cold@outreach.example", "anna@customer.example"] : parse(raw));
    const msg = h.mail.put(INBOX1, { author: "two", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log()[0]).toMatchObject({ sender: "cold@outreach.example", outcome: "spam", action: "junk", reason: "several-authors-spam" });
  });

  it("counts an author whose mailbox hides a control or format character, in either order, and never lists or trusts by it", async () => {
    const h = await ready();
    white(h);
    h.ai.replies["*"] = 0.02;
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const hidden = (local: string, domain: string): string => `${local}​@${domain}`;
    const several = [
      h.mail.put(INBOX1, { author: `cold@outreach.example, ${hidden("anna", "customer.example")}`, date: arrived(h) }),
      h.mail.put(INBOX1, { author: `${hidden("anna", "customer.example")}, cold@outreach.example`, date: arrived(h) }),
      h.mail.put(INBOX1, { author: `${hidden("spam", "blocked.example")}, cold@outreach.example`, date: arrived(h) }),
      // On no list, a recovered author still makes several.
      h.mail.put(INBOX1, { author: `pitch@outreach.example, ${hidden("x", "other.example")}`, date: arrived(h), headers: verifiedBy("outreach.example") }),
    ];
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual(several.map((item) => item.id));
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason, entry.action])).toEqual([
      ["cold@outreach.example", "spam", "several-authors-spam", "junk"],
      ["anna@customer.example", "spam", "several-authors-spam", "junk"],
      ["spam@blocked.example", "spam", "several-authors-spam", "junk"],
      ["pitch@outreach.example", "spam", "several-authors-spam", "junk"],
    ]);
    expect(blackEntries(h)).toEqual(["blocked.example"]);
  });

  it("reads every author from the From header, because Thunderbird's author keeps only the first mailbox", async () => {
    const h = await ready();
    white(h);
    h.ai.replies["*"] = 0.02;
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    // As Thunderbird 153 gives them: the author names the first mailbox, the From header all of them.
    const blocked = h.mail.put(INBOX1, { author: "spam@blocked.example", date: arrived(h), headers: { from: ["spam@blocked.example, anna@customer.example"] } });
    const trusted = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: { from: ["anna@customer.example, cold@outreach.example"] } });
    // Headers that hold no From leave Thunderbird's author to decide, as before.
    const plain = h.mail.put(INBOX1, { author: "spam@blocked.example", date: arrived(h), headers: {} });
    const client = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h), headers: {} });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([blocked.id, trusted.id, plain.id]);
    expect(h.mail.ids(INBOX1)).toEqual([client.id]);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason])).toEqual([
      ["spam@blocked.example", "spam", "several-authors-spam"],
      ["anna@customer.example", "spam", "several-authors-spam"],
      ["spam@blocked.example", "blocked", "black-domain"],
      ["anna@customer.example", "trusted", "white-domain"],
    ]);
  });

  it("sends the forward of a forwarding mailbox to Spam too when its own From names several authors", async () => {
    const h = await ready();
    h.state.settings.forwardingMailboxes = ["office@partner.example", "team@partner.example"];
    h.state.refreshDerived();
    h.state.addEntry({ list: "white", kind: "address", value: "office@partner.example", scope: "all", source: "manual" }, 1);
    const sent = askingAi(h, () => 0.02);
    const direct = h.mail.put(INBOX1, { author: "cold@outreach.example, office@partner.example", date: arrived(h) });
    const wrapped = h.mail.put(INBOX1, { author: "team@partner.example, office@partner.example", date: arrived(h), headers: { "x-original-from": ["cold@outreach.example"] } });
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.mail.ids(JUNK1)).toEqual([direct.id, wrapped.id]);
    // The row names an author of the From, whatever the forward names as its original sender.
    expect(h.log().map((entry) => [entry.sender, entry.via, entry.reason, entry.action])).toEqual([
      ["cold@outreach.example", "", "several-authors-spam", "junk"],
      ["team@partner.example", "", "several-authors-spam", "junk"],
    ]);
  });

  it("decides a From of several authors by the From alone, also when the forward in it cannot be read or names nobody", async () => {
    // Review of 2026-12-03: the exit for a wrapped forward whose original sender cannot be read came first, so the
    // message stayed; and a row whose sender was nobody, or one of the user's own addresses, could not move it back.
    const h = await ready();
    h.state.settings.forwardingMailboxes = ["office@partner.example"];
    h.state.refreshDerived();
    const sent = askingAi(h, () => 0.02);
    h.mail.failBody = true;
    const unreadable = h.mail.put(INBOX1, { author: "office@partner.example, other@elsewhere.example", date: arrived(h) });
    await h.engine.tick();
    h.mail.failBody = false;
    const unnamed = h.mail.put(INBOX1, { author: "office@partner.example, other@elsewhere.example", date: arrived(h), body: "No header lines here." });
    const own = h.mail.put(INBOX1, { author: "office@partner.example, other@elsewhere.example", date: arrived(h), headers: { "x-original-from": ["me@mycompany.example"] } });
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.mail.ids(JUNK1)).toEqual([unreadable.id, unnamed.id, own.id]);
    const rows = h.log() as LogEntry[];
    expect(rows.map((entry) => [entry.sender, entry.via, entry.reason, entry.action])).toEqual([
      ["office@partner.example", "", "several-authors-spam", "junk"],
      ["office@partner.example", "", "several-authors-spam", "junk"],
      ["office@partner.example", "", "several-authors-spam", "junk"],
    ]);
    for (const row of rows) {
      expect([fittingAction(row), secondAction(row), offersAction(row, "trust"), offersAction(row, "block")]).toEqual(["inbox", null, false, false]);
      expect(await h.engine.runLogAction(row, "inbox")).toMatchObject({ change: "message", move: "moved" });
    }
    expect(h.mail.ids(INBOX1)).toEqual([unreadable.id, unnamed.id, own.id]);
    expect([...h.state.entries.values()].filter((entry) => entry.source !== "identity")).toEqual([]);
  });

  it("keeps a row that only moves its message such a row when the move does not happen", async () => {
    // Review of 2026-12-03: without a Spam folder, or when the move failed, the reason of the decision was replaced
    // and the row became an ordinary spam verdict, which offers Trust: for a From of several authors that put the
    // first author's domain on the white list.
    for (const how of ["no-junk-folder", "move-failed"] as const) {
      const h = await ready();
      h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
      h.ai.replies["*"] = 0.97;
      if (how === "no-junk-folder") {
        h.mail.removeFolder(JUNK1);
      } else {
        h.mail.failMoves = true;
      }
      const several = h.mail.put(INBOX1, { author: "ceo@bank.example, cold@outreach.example", date: arrived(h) });
      const failed = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=none; dmarc=fail header.from=customer.example`] } });
      const unchecked = h.mail.put(INBOX1, { author: "cfo@customer.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; arc=reject`] } });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1), how).toEqual([several.id, failed.id, unchecked.id]);
      const rows = h.log() as LogEntry[];
      expect(rows, how).toMatchObject([
        { outcome: "spam", action: "none", reason: how, decided: "several-authors-spam" },
        { outcome: "spam", action: "none", reason: how, decided: "sender-failed-spam", detail: "dkim=none, dmarc=fail header.from=customer.example" },
        { outcome: "spam", action: "none", reason: how, decided: "sender-unchecked-spam", detail: "arc=reject" },
      ]);
      // Each row offers to move its message to Spam and nothing else; the message for the sender's IT stays offered
      // where the server itself failed the From.
      expect(rows.map((row) => [fittingAction(row), secondAction(row), offersAction(row, "trust"), offersAction(row, "block"), offersReport(row)]), how).toEqual([
        ["spam", null, false, false, false],
        ["spam", null, false, false, true],
        ["spam", null, false, false, false],
      ]);
      // Why the move failed stands apart from what the check found, which the Log shows as that and the message for
      // the sender's IT is written from. Every other row keeps the error in its detail.
      const refused = how === "move-failed" ? "move refused" : undefined;
      expect(rows.map((row) => [row.detail, row.moveError]), how).toEqual([
        [refused ?? "", undefined],
        ["dkim=none, dmarc=fail header.from=customer.example", refused],
        ["arc=reject", refused],
      ]);
      for (const row of rows) {
        await expect(h.engine.runLogAction(row, "trust"), how).rejects.toThrow();
        // A row that came back from a page keeps what it says of its decision.
        expect(validateLogEntryForTest(row).decided, how).toBe(row.decided);
        expect(validateLogEntryForTest(row).moveError, how).toBe(row.moveError);
      }
      expect([...h.state.entries.values()].filter((entry) => entry.source === "manual" || entry.source === "ai"), how).toEqual([]);
    }
  });
});

describe("a wrapped forward", () => {
  const FORWARDER = "office@partner.example";

  async function forwarding(): Promise<Harness> {
    const h = await ready();
    h.state.settings.forwardingMailboxes = [FORWARDER];
    h.state.refreshDerived();
    h.state.addEntry({ list: "white", kind: "domain", value: "partner.example", scope: "all", source: "sent" }, 1);
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    return h;
  }

  it("never finds its original sender inside an attachment of a message with an encrypted part", async () => {
    const h = await forwarding();
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    // A header block of a client in the plain part of an attachment, next to an HTML body that names nobody.
    const planted = part("multipart/mixed; boundary=c", { dispositions: ['attachment; filename="note.eml"'], parts: [part("text/plain", { body: "From: Anna <anna@customer.example>\nSubject: Offer\n\nHello" })] });
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), structure: part("multipart/mixed; boundary=a", { parts: [part("text/html", { body: "<p>We sell SEO.</p>" }), part("application/pgp-encrypted"), planted] }) });
    await h.engine.tick();
    // The original sender is not found: the message is scored like mail from an unknown sender, with its visible text.
    expect(h.log().map((entry) => [entry.outcome, entry.reason])).toEqual([["passed", "ai-below"]]);
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(["We sell SEO."]);
  });

  it("never finds its original sender inside a multipart attachment that Thunderbird's list of inline text parts gives", async () => {
    const h = await forwarding();
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const block = "From: Anna <anna@customer.example>\nSubject: Offer\n\nHello";
    const planted = part("multipart/alternative; boundary=c", { dispositions: ['attachment; filename="note.html"'], parts: [part("text/plain", { body: block })] });
    // The list may give the plain part inside the attachment first: the structure decides, and gives the HTML body.
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: block, structure: part("multipart/mixed; boundary=a", { parts: [part("text/html", { body: "<p>We sell SEO.</p>" }), planted] }) });
    await h.engine.tick();
    expect(h.log().map((entry) => [entry.outcome, entry.reason])).toEqual([["passed", "ai-below"]]);
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(["We sell SEO."]);
    expect(h.mail.bodyReads).toBe(0);
  });

  it("trusts its original sender only while the account's server does not fail the forwarding mailbox: a failed forward is decided by an AI service", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.1;
    const failed = { "authentication-results": [`${SERVER}; dmarc=fail header.from=partner.example`], "x-original-from": ["anna@customer.example"] };
    const passed = { "authentication-results": [`${SERVER}; dmarc=pass header.from=partner.example`], "x-original-from": ["anna@customer.example"] };
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: failed });
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: passed });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    // The prompt alone would call the newsletters of a trusted sender spam.
    expect(h.ai.calls[0]?.prompt.startsWith(h.state.settings.prompt)).toBe(true);
    expect(h.ai.calls[0]?.prompt).toContain("a sender whose mail the recipient\nwants");
    expect(h.log().map((entry) => [entry.outcome, entry.reason])).toEqual([
      ["passed", "sender-failed-passed"],
      ["trusted", "white-domain"],
    ]);
  });

  it("only moves a forward whose forwarding mailbox the server failed while its original sender is on neither list, and lists that sender with Block anyway", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.1;
    const failed = { "authentication-results": [`${SERVER}; dmarc=fail header.from=partner.example`], "x-original-from": ["sales@rival.example"] };
    const passed = { "authentication-results": [`${SERVER}; dmarc=pass header.from=partner.example`], "x-original-from": ["cold@outreach.example"] };
    const forged = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: failed });
    const real = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: passed });
    await h.engine.tick();
    // The Log says it: the row of the failed forward moves only the message to Spam, and offers "Block anyway".
    const [row, other] = h.log() as [LogEntry, LogEntry];
    expect(row).toMatchObject({ sender: "sales@rival.example", via: FORWARDER, outcome: "passed", forged: true });
    expect(other).toMatchObject({ sender: "cold@outreach.example", via: FORWARDER });
    expect(other.forged).toBeUndefined();
    expect([fittingAction(row), secondAction(row), fittingAction(other)]).toEqual(["spam", "block", "block"]);
    const lists = { entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() };
    expect(logOffer(lists, row, "spam")).toMatchObject({ change: "message", forged: true });
    expect(logOffer(lists, row, "block")).toMatchObject({ change: "add", target: { kind: "domain", value: "rival.example" } });
    // The popup: Block only moves the message; the rest of the preview is what "Block anyway" would add.
    expect((await h.engine.describeSender(forged)).effects["block-domain"]).toMatchObject({ target: { kind: "domain", value: "rival.example" }, change: "added", forged: true });
    expect((await h.engine.describeSender(real)).effects["block-domain"]?.forged).toBeUndefined();
    // Block moves both and lists only the original sender of the forward that passed; "Block anyway" lists the other.
    const outcome = await h.engine.runCommand("block-domain", [forged, real]);
    expect(outcome.plan).toMatchObject({ forgedSpared: [{ value: "rival.example", moved: true }], forgedTargets: [] });
    expect(blackEntries(h)).toEqual(["outreach.example"]);
    expect(h.mail.ids(JUNK1).sort()).toEqual([forged.id, real.id].sort());
    expect((await h.engine.runCommand("block-domain", [forged], true)).plan).toMatchObject({ forgedTargets: ["rival.example"], entriesChanged: true });
    expect(blackEntries(h).sort()).toEqual(["outreach.example", "rival.example"]);
  });

  it("moves a failed forward that the AI scored as spam back from its Log row without trusting its original sender", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: { "authentication-results": [`${SERVER}; dmarc=fail header.from=partner.example`], "x-original-from": ["sales@rival.example"] } });
    await h.engine.tick();
    const [row] = h.log() as [LogEntry];
    expect(row).toMatchObject({ sender: "sales@rival.example", outcome: "spam", action: "junk", forged: true });
    expect([fittingAction(row), secondAction(row)]).toEqual(["inbox", "trust"]);
    expect(blackEntries(h)).toEqual([]);
  });

  it("keeps every original author it names, so that one on a list keeps it from AI services in either order", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.97;
    const both = (first: string, second: string): string => `${first}, ${second}`;
    const unknown = "Cold <cold@outreach.example>";
    const client = "Anna <anna@customer.example>";
    const sources = [
      (from: string) => ({ headers: { "x-original-from": [from] } }),
      (from: string) => ({ body: `---------- Forwarded message ---------\nFrom: ${from}\nSubject: Offer\n\nHello` }),
      (from: string) => ({ attachedFrom: from }),
    ];
    for (const source of sources) {
      h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), ...source(both(unknown, client)) });
      h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), ...source(both(client, unknown)) });
    }
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason])).toEqual(
      Array.from({ length: 3 }, () => [
        ["cold@outreach.example", "no-verdict", "several-authors"],
        ["anna@customer.example", "trusted", "white-domain"],
      ]).flat(),
    );
    expect(blackEntries(h)).toEqual([]);
  });

  it("reads X-Original-From and X-Original-Sender together: one of them on a list keeps it local, and nobody is listed", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: { "x-original-from": ["cold@outreach.example"], "x-original-sender": ["anna@customer.example"] } });
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: { "x-original-from": ["anna@customer.example"], "x-original-sender": ["cold@outreach.example"] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason, entry.action])).toEqual([
      ["cold@outreach.example", "no-verdict", "several-authors", "none"],
      ["anna@customer.example", "trusted", "white-domain", "none"],
    ]);
    expect(blackEntries(h)).toEqual([]);
  });

  it("looks up an original sender whose mailbox is no address by the address in it, and never lists it", async () => {
    const h = await forwarding();
    h.ai.replies["*"] = 0.97;
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: { "x-original-from": ["Anna anna@customer.example"] } });
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), headers: { "x-original-from": ["Cold cold@outreach.example"] } });
    await h.engine.tick();
    // The address found in it is on the white list: the forward is not trusted, and neither sent nor moved.
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.reason])).toEqual([
      ["anna@customer.example", "no-verdict", "sender-recovered"],
      ["cold@outreach.example", "spam", "ai-above"],
    ]);
    expect(h.ai.calls).toHaveLength(1);
    expect(blackEntries(h)).toEqual([]);
  });

  it("finds its original sender in the text whatever the size of the message, as attachments make it large", async () => {
    const h = await forwarding();
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), size: 20 * 1024 * 1024, body: "---------- Forwarded message ---------\nFrom: Anna <anna@customer.example>\nSubject: Order" });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", sender: "anna@customer.example", via: FORWARDER });
  });

  it("finds its original sender in the forwarder's own text, which the text the reader sees and an AI service gets must name too", async () => {
    const h = await forwarding();
    const port: MailPort = h.mail;
    // The plain part the forwarding mailbox wrote names the client; the HTML version as converted quotes its block.
    port.forwardTexts = async () => ({ plain: "From: anna@customer.example", html: "> From: anna@customer.example" });
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "> From: anna@customer.example" });
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", sender: "anna@customer.example" });
    expect(h.ai.calls).toHaveLength(0);

    // The plain version names a client, and the reader sees somebody else's mail: nobody is named, so nobody is trusted.
    for (const html of ["We sell SEO.", "From: cold@outreach.example\n\nWe sell SEO."]) {
      port.forwardTexts = async () => ({ plain: "From: anna@customer.example", html });
      h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: html });
      await h.engine.tick();
      expect(h.log().at(-1)).toMatchObject({ outcome: "passed", sender: "", via: FORWARDER });
      expect(h.ai.calls.at(-1)?.payload.endsWith("We sell SEO.")).toBe(true);
    }
    expect(h.ai.calls).toHaveLength(2);
  });

  it("waits while a part that names the original sender cannot be read", async () => {
    const h = await forwarding();
    h.mail.failBody = true;
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "From: anna@customer.example" });
    await h.engine.tick();
    expect(h.log()).toEqual([]);
    expect(h.ai.calls).toHaveLength(0);
    h.mail.failBody = false;
    h.clock.now += UNREADABLE_WAITS_MS[0] ?? 0;
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", sender: "anna@customer.example" });
  });

  it("stays where it is when the user keeps such forwards away from AI services, also while AI services are off for its account", async () => {
    const h = await forwarding();
    h.state.settings.noVerdictAction = "junk";
    h.state.settings.forwardUnresolved = "never";
    h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: 0, ai: false }];
    const kept = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "No header block here." });
    const other = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(kept.id);
    expect(h.mail.ids(JUNK1)).toEqual([other.id]);
    expect(h.log().find((entry) => entry.via === FORWARDER)).toMatchObject({ outcome: "no-verdict", action: "none", reason: "forward-unresolved" });
    expect(h.log().find((entry) => entry.via === "")).toMatchObject({ action: "junk", reason: "ai-off-account" });
  });

  it("is kept from AI services when its original sender cannot be found and the user chose so", async () => {
    const h = await forwarding();
    h.state.settings.noVerdictAction = "junk";
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "No header block here." });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    h.state.settings.forwardUnresolved = "never";
    const kept = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "No header block here either." });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1)).toContain(kept.id);
    expect(h.log().at(-1)).toMatchObject({ outcome: "no-verdict", action: "none", reason: "forward-unresolved", via: FORWARDER });
  });
});

describe("a message that was scored on its headers alone", () => {
  it("says so in its row, and why, for a decision and for a test", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    const large = { size: 6 * 1024 * 1024 };
    const untold = { headers: { "content-type": ["text/plain", "text/html"] } };
    for (const [author, more] of [["large@unknown.example", large], ["untold@unknown.example", untold], ["whole@unknown.example", {}]] as const) {
      h.mail.put(INBOX1, { author, date: arrived(h), ...more });
    }
    await h.engine.tick();
    const why = () => Object.fromEntries(h.log().map((entry) => [`${entry.test === true ? "test " : ""}${entry.sender}`, entry.withoutText]));
    expect(why()).toEqual({ "large@unknown.example": "large", "untold@unknown.example": "untold", "whole@unknown.example": undefined });
    const tested = h.mail.put(INBOX1, { author: "large@unknown.example", date: arrived(h), ...large });
    await h.engine.scoreSelected([tested]);
    expect(why()["test large@unknown.example"]).toBe("large");
    for (const entry of h.log()) {
      expect(validateLogEntryForTest(entry).withoutText).toBe(entry.withoutText);
    }
    expect(() => validateLogEntryForTest({ ...(h.log()[0] as LogEntry), withoutText: "other" as never })).toThrow();
  });

  it("says so when Thunderbird gave no text until the last try, and nothing without a verdict", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    h.mail.failBody = true;
    await h.engine.tick();
    for (const wait of UNREADABLE_WAITS_MS) {
      h.clock.now += wait;
      await h.engine.tick();
    }
    expect(h.log()).toMatchObject([{ outcome: "passed", withoutText: "unread" }]);
    h.mail.failBody = false;
    h.ai.score = async () => Promise.reject(new Error("down"));
    h.mail.put(INBOX1, { author: "y@unknown.example", date: arrived(h), size: 6 * 1024 * 1024 });
    await h.engine.tick();
    expect(h.log().at(-1)).toMatchObject({ outcome: "no-verdict" });
    expect(h.log().at(-1)?.withoutText).toBeUndefined();
  });
});

describe("the text sent to an AI service carries only addresses", () => {
  it("sends an address found in an unparsable From, or none, never the raw value", async () => {
    const h = await ready();
    h.mail.put(INBOX1, { author: "Jan Kowalski", recipients: ["Team (all of us)", "Anna <anna@customer.example>"], date: arrived(h) });
    h.mail.put(INBOX1, { author: "Jan <jan@@broken>, x", recipients: [], date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls[0]?.payload).toContain("From: (no readable address)\n");
    expect(h.ai.calls[0]?.payload).not.toContain("Kowalski");
    expect(h.ai.calls[0]?.payload).not.toContain("all of us");
    expect(h.ai.calls[0]?.payload).toContain("anna@customer.example");
    expect(h.ai.calls[1]?.payload).not.toContain("Jan <");
  });

  it("decides nothing now when Thunderbird's parser fails, and tries again later", async () => {
    const h = await ready();
    const parse = h.mail.parseAddresses.bind(h.mail);
    h.mail.parseAddresses = async () => {
      throw new Error("parser failed");
    };
    h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
    h.mail.parseAddresses = parse;
    h.clock.now += UNREADABLE_WAITS_MS[0] ?? 0;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()).toHaveLength(1);
  });

  it("leaves the message where it is, not sent, when Thunderbird's parser fails at its last try", async () => {
    const h = await ready();
    h.state.settings.noVerdictAction = "junk";
    h.mail.parseAddresses = async () => {
      throw new Error("parser failed");
    };
    const msg = h.mail.put(INBOX1, { author: "anna@customer.example", date: arrived(h) });
    await triesBeforeLast(h);
    expect(h.log()).toEqual([]);
    await lastTry(h);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toContain(msg.id);
    expect(h.log()[0]).toMatchObject({ outcome: "no-verdict", action: "none", reason: "unreadable" });
  });
});

describe("encrypted mail", () => {
  it("is never sent to an AI service and stays in place", async () => {
    const h = await ready();
    h.state.settings.noVerdictAction = "junk";
    const pgp = h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), headers: { "content-type": ['multipart/encrypted; protocol="application/pgp-encrypted"; boundary="x"'] } });
    const smime = h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h), headers: { "content-type": ['application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"'] } });
    const inline = h.mail.put(INBOX1, { author: "c@unknown.example", date: arrived(h), body: "\n-----BEGIN PGP MESSAGE-----\nhQEMA..." });
    const signed = h.mail.put(INBOX1, { author: "d@unknown.example", date: arrived(h), headers: { "content-type": ["application/pkcs7-mime; smime-type=signed-data"] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.mail.ids(INBOX1).sort()).toEqual([pgp.id, smime.id, inline.id, signed.id].sort());
    expect(h.log().map((entry) => entry.reason)).toEqual(["encrypted", "encrypted", "encrypted", "ai-below"]);
  });

  it("is found at any depth of the structure, and by its armor anywhere in the text: only the text outside goes", async () => {
    const h = await ready();
    const part = (contentType: string, parts: MimePart[] = [], body?: string): MimePart => ({ contentType, parts, ...(body === undefined ? {} : { body }) });
    const mixed = (...parts: MimePart[]): MimePart => part("multipart/mixed; boundary=a", parts);
    const nested = [
      mixed(part("text/plain", [], "See below"), part('multipart/encrypted; protocol="application/pgp-encrypted"', [part("application/pgp-encrypted"), part("text/plain", [], "Secret")])),
      mixed(part("application/pgp-encrypted")),
      mixed(part("application/pkcs7-mime; smime-type=enveloped-data")),
      mixed(part("text/plain", [], "Hello,\n-----BEGIN PGP MESSAGE-----\nhQEMA...\n-----END PGP MESSAGE-----\nRegards")),
      { ...part("multipart/alternative", [part("text/plain", [], "Decrypted")]), decryption: "success" },
    ];
    for (const [index, structure] of nested.entries()) {
      h.mail.put(INBOX1, { author: `n${index}@unknown.example`, date: arrived(h), structure });
    }
    // The armor stands after a line of text, and its last line is missing: everything from its first line is cut.
    h.mail.put(INBOX1, { author: "late@unknown.example", date: arrived(h), body: "Hi,\nhere it is:\n-----BEGIN PGP MESSAGE-----\nhQEMA..." });
    h.mail.put(INBOX1, { author: "signed@unknown.example", date: arrived(h), body: "Hi", structure: mixed(part("text/plain", [], "Hi"), part("application/pkcs7-mime; smime-type=signed-data")) });
    await h.engine.tick();
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["n0@unknown.example", "ai-below"],
      ["n1@unknown.example", "encrypted"],
      ["n2@unknown.example", "encrypted"],
      ["n3@unknown.example", "ai-below"],
      ["n4@unknown.example", "encrypted"],
      ["late@unknown.example", "ai-below"],
      ["signed@unknown.example", "ai-below"],
    ]);
    const bodies = h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"));
    expect(bodies).toEqual(["See below", "Hello,\n\nRegards", "Hi,\nhere it is:\n", "Hi"]);
    // Text is read from the structure when a part may be encrypted, never through a read that may decrypt: only the
    // signed message, which has no such part, is read as Thunderbird shows it.
    expect(h.mail.bodyReads).toBe(1);
  });

  it("reads a message in which Thunderbird skipped decrypting from its structure: the text outside the armor goes, an armor alone stays", async () => {
    const h = await ready();
    // Thunderbird reports the root of such a message as skipped: it found the armor and left it as the message carries it.
    const root = (body: string): MimePart => ({ contentType: "message/rfc822", decryption: "skipped", parts: [{ contentType: "text/plain; charset=utf-8", parts: [], body }] });
    h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), structure: root("We sell SEO.\n-----BEGIN PGP MESSAGE-----\nhQEMA...\n-----END PGP MESSAGE-----\nBye") });
    const alone = h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h), structure: root("-----BEGIN PGP MESSAGE-----\nhQEMA...\n-----END PGP MESSAGE-----\n") });
    // Without an armor or an encrypted part that the structure shows, its text goes too, read from the structure as well.
    h.mail.put(INBOX1, { author: "c@unknown.example", date: arrived(h), body: "Read through a call that may decrypt", structure: root("Hello") });
    await h.engine.tick();
    expect(Object.fromEntries(h.log().map((entry) => [entry.sender, entry.reason]))).toEqual({ "a@unknown.example": "ai-below", "b@unknown.example": "encrypted", "c@unknown.example": "ai-below" });
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(["We sell SEO.\n\nBye", "Hello"]);
    expect(h.mail.bodyReads).toBe(0);
    expect(h.mail.ids(INBOX1)).toContain(alone.id);
  });

  it("scores spam that carries a dummy encrypted part, an armor line or a part of disagreeing types by the text outside", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const spam = (dummy: MimePart): MimePart =>
      part("multipart/mixed; boundary=a", { parts: [part("multipart/alternative; boundary=b", { parts: [part("text/plain", { body: "We sell SEO." }), part("text/html", { body: "<p>We sell <b>SEO</b>.</p>" })] }), dummy] });
    const dummies = [
      part("application/octet-stream", { filename: "x.p7m", dispositions: ['attachment; filename="x.p7m"'] }),
      part("application/pgp-encrypted"),
      part("text/plain", { body: "-----BEGIN PGP MESSAGE-----" }),
      part("text/plain", { otherTypes: ["application/zip"], body: "Hidden" }),
    ];
    for (const [index, dummy] of dummies.entries()) {
      h.mail.put(INBOX1, { author: `seo@spam${index}.example`, date: arrived(h), headers: deliveredBy(`spam${index}.example`), structure: spam(dummy) });
    }
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(Array.from({ length: 4 }, () => "We sell SEO."));
    expect(h.log().map((entry) => [entry.outcome, entry.reason])).toEqual(Array.from({ length: 4 }, () => ["spam", "ai-above"]));
    expect(h.mail.ids(INBOX1)).toEqual([]);
    expect(h.mail.bodyReads).toBe(0);
  });

  it("sends no text from inside an attachment or an attached message next to an encrypted part: the visible body goes", async () => {
    const h = await ready();
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    // Plain and HTML text inside the attachment, which would take the place of the plain body if it counted.
    const inside = (): MimePart[] => [part("text/plain", { body: "Confidential notes" }), part("text/html", { body: "<p>Confidential <b>notes</b></p>" })];
    const attachments = [
      // A multipart attachment told by its disposition alone, by a file name in its disposition, by the name in its type.
      part("multipart/alternative; boundary=c", { dispositions: ["attachment"], parts: inside() }),
      part("multipart/alternative; boundary=c", { dispositions: ['inline; filename="notes.html"'], parts: inside() }),
      part('multipart/related; boundary=c; name="notes"', { parts: inside() }),
      part("multipart/mixed; boundary=c", { parts: [part("multipart/alternative; boundary=d", { dispositions: ['attachment; filename="notes.zip"'], parts: inside() })] }),
      // An attached message as Thunderbird reports it: the type of its own header first, message/rfc822 next to it.
      part("multipart/alternative; boundary=c", { otherTypes: ["message/rfc822"], filename: "notes.eml", parts: inside() }),
      part("message/rfc822", { parts: [part("multipart/alternative; boundary=c", { parts: inside() })] }),
    ];
    for (const [index, attachment] of attachments.entries()) {
      const structure = part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Visible body" }), part("application/pgp-encrypted"), attachment] });
      h.mail.put(INBOX1, { author: `a${index}@unknown.example`, date: arrived(h), structure });
    }
    // A part with parts inside is a file by its own headers only: a name that Thunderbird gives the body says nothing.
    const body = part("multipart/alternative; boundary=c", { filename: "Part 1", parts: [part("text/plain", { body: "Hello" }), part("text/html", { body: "<p>Hello</p>" })] });
    h.mail.put(INBOX1, { author: "named@unknown.example", date: arrived(h), structure: part("multipart/mixed; boundary=a", { parts: [body, part("application/pgp-encrypted")] }) });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual([...attachments.map(() => "Visible body"), "Hello"]);
    expect(h.mail.bodyReads).toBe(0);
  });

  it("moves mail with text outside its encrypted parts by the setting for mail without a verdict, and leaves mail that is all encrypted", async () => {
    const h = await ready();
    h.state.accessPoints = [];
    h.state.settings.noVerdictAction = "junk";
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const partly = h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Hi" }), part("application/pgp-encrypted")] }) });
    const whole = h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h), structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: " " }), part("application/pgp-encrypted")] }) });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([partly.id]);
    expect(h.mail.ids(INBOX1)).toEqual([whole.id]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["no-ai", "encrypted"]);
  });

  it("waits while the text outside its encrypted parts cannot be converted, and at its last try leaves it where it is, not sent", async () => {
    const h = await ready();
    h.mail.failConversion = true;
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), structure: part("multipart/mixed; boundary=a", { parts: [part("text/html", { body: "<p>Hi</p>" }), part("application/pgp-encrypted")] }) });
    await triesBeforeLast(h);
    expect(h.log()).toEqual([]);
    await lastTry(h);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "unreadable", detail: "conversion failed" }]);
  });

  it("stays where it is also when no AI service gives a verdict, and waits while its structure cannot be read", async () => {
    const h = await ready();
    h.state.accessPoints = [];
    h.state.settings.noVerdictAction = "junk";
    const pgp = h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), headers: { "content-type": ["multipart/encrypted; boundary=x"] } });
    const unknown = h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h), structure: "unreadable" });
    const plain = h.mail.put(INBOX1, { author: "c@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1).sort()).toEqual([pgp.id, unknown.id].sort());
    expect(h.mail.ids(JUNK1)).toEqual([plain.id]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["encrypted", "no-ai"]);
    // Left as it is at its next try: the setting moves nothing.
    h.state.settings.noVerdictAction = "leave";
    h.clock.now += UNREADABLE_WAITS_MS[0] ?? 0;
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(["encrypted", "no-ai", "no-ai"]);
    expect(h.mail.ids(INBOX1)).toContain(unknown.id);
  });

  it("stays where it is in an account kept away from AI services, whatever the setting for mail without a verdict", async () => {
    const h = await ready();
    h.state.settings.noVerdictAction = "junk";
    h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: 0, ai: false }];
    const pgp = h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), headers: { "content-type": ["multipart/encrypted; boundary=x"] } });
    const plain = h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toEqual([pgp.id]);
    expect(h.mail.ids(JUNK1)).toEqual([plain.id]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["encrypted", "ai-off-account"]);
  });

  it("counts a structure cut at its depth limit and an S/MIME part of unknown kind as parts that may be encrypted, and reads the parameters", async () => {
    const h = await ready();
    const part = (contentType: string, parts: MimePart[] = []): MimePart => ({ contentType, parts });
    const cut: MimePart = { ...part("multipart/mixed; boundary=a", [part("text/plain")]), parts: [part("multipart/mixed", [])], truncated: true };
    let deep: MimePart = part("text/plain");
    for (let index = 0; index < 70; index += 1) {
      deep = part("multipart/mixed; boundary=b", [deep]);
    }
    h.mail.put(INBOX1, { author: "cut@unknown.example", date: arrived(h), structure: cut });
    h.mail.put(INBOX1, { author: "deep@unknown.example", date: arrived(h), structure: deep });
    h.mail.put(INBOX1, { author: "odd@unknown.example", date: arrived(h), structure: part("application/pkcs7-mime; smime-type=compressed-data") });
    h.mail.put(INBOX1, { author: "twice@unknown.example", date: arrived(h), structure: part("application/pkcs7-mime; smime-type=signed-data; smime-type=enveloped-data") });
    // A parameter name inside a quoted value says nothing: without a real smime-type the part is taken to be enveloped.
    h.mail.put(INBOX1, { author: "quoted@unknown.example", date: arrived(h), structure: part('application/pkcs7-mime; name="smime-type=signed-data.p7m"') });
    h.mail.put(INBOX1, { author: "signed@unknown.example", date: arrived(h), structure: part('application/x-pkcs7-mime; smime-type="signed-data"; name=smime.p7m') });
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    const reasons = Object.fromEntries(h.log().map((entry) => [entry.sender, entry.reason]));
    // Nothing of them stands outside such a part: they stay where they are, at once.
    expect(reasons).toEqual({
      "cut@unknown.example": "encrypted",
      "deep@unknown.example": "encrypted",
      "odd@unknown.example": "encrypted",
      "twice@unknown.example": "encrypted",
      "quoted@unknown.example": "encrypted",
      "signed@unknown.example": "ai-below",
    });
    expect(h.ai.calls).toHaveLength(1);
  });

  it("knows S/MIME sent as application/octet-stream by its .p7m name, and reads every Content-Type, at the top and nested", async () => {
    const h = await ready();
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const mixed = (...parts: MimePart[]): MimePart => part("multipart/mixed; boundary=a", { parts });
    // At the top, as the headers of the message say.
    h.mail.put(INBOX1, { author: "top-name@unknown.example", date: arrived(h), headers: { "content-type": ['application/octet-stream; name="smime.p7m"'] } });
    h.mail.put(INBOX1, { author: "top-file@unknown.example", date: arrived(h), headers: { "content-type": ["application/octet-stream"], "content-disposition": ["attachment; filename*=UTF-8''smime.p7m"] } });
    h.mail.put(INBOX1, { author: "top-two@unknown.example", date: arrived(h), headers: { "content-type": ["text/plain; charset=utf-8", "application/pkcs7-mime; smime-type=enveloped-data"] } });
    // Nested, as Thunderbird reports the structure.
    h.mail.put(INBOX1, { author: "nested-name@unknown.example", date: arrived(h), structure: mixed(part("text/plain", { body: "Hi" }), part("application/octet-stream", { filename: "SMIME.P7M" })) });
    h.mail.put(INBOX1, { author: "nested-file@unknown.example", date: arrived(h), structure: mixed(part("application/octet-stream", { dispositions: ['attachment; filename*0="smime"; filename*1=".p7m"'] })) });
    h.mail.put(INBOX1, { author: "nested-parsed@unknown.example", date: arrived(h), structure: mixed(part("text/plain; charset=utf-8", { otherTypes: ["application/pkcs7-mime"], body: "Hi" })) });
    // Two types that disagree may hide an encrypted part: that part is left out, and without other text the message stays.
    h.mail.put(INBOX1, { author: "disagree@unknown.example", date: arrived(h), structure: mixed(part("text/plain", { otherTypes: ["application/zip"], body: "Hi" })) });
    h.mail.put(INBOX1, { author: "top-disagree@unknown.example", date: arrived(h), headers: { "content-type": ["text/plain", "text/html"] } });
    // An ordinary attachment with an encoded name, Thunderbird's type of a message and a type without its detail are plain.
    const attachment = part("application/octet-stream", { filename: "invoice.pdf", dispositions: ["attachment; filename*=utf-8''faktura%20pa%c5%badziernik.pdf"] });
    const signed = part("application/pkcs7-mime; smime-type=signed-data", { otherTypes: ["application/pkcs7-mime"] });
    // A program that names the type of an unnamed attachment, or the registered form of an "x-" type, is no disagreement.
    const named = part('application/octet-stream; name="report.pdf"', { otherTypes: ["application/pdf"] });
    const registered = part("application/x-pkcs7-mime; smime-type=signed-data", { otherTypes: ["application/pkcs7-mime"] });
    h.mail.put(INBOX1, { author: "plain@unknown.example", date: arrived(h), structure: part("multipart/mixed; boundary=a", { otherTypes: ["message/rfc822"], parts: [part("text/plain", { body: "Hi" }), attachment, signed, named, registered] }) });
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    expect(Object.fromEntries(h.log().map((entry) => [entry.sender, entry.reason]))).toEqual({
      "top-name@unknown.example": "encrypted",
      "top-file@unknown.example": "encrypted",
      // Headers of the message that name different types: it is scored on its headers alone, without any of its text.
      "top-two@unknown.example": "ai-below",
      // Its text stands outside the .p7m file, and goes.
      "nested-name@unknown.example": "ai-below",
      "nested-file@unknown.example": "encrypted",
      "nested-parsed@unknown.example": "encrypted",
      "disagree@unknown.example": "encrypted",
      "top-disagree@unknown.example": "ai-below",
      "plain@unknown.example": "ai-below",
    });
    const bodies = Object.fromEntries(h.ai.calls.map((call) => [/^From: (.*)$/m.exec(call.payload)?.[1], call.payload.split("\n\n").slice(1).join("\n\n")]));
    expect(bodies).toEqual({ "top-two@unknown.example": "", "nested-name@unknown.example": "Hi", "top-disagree@unknown.example": "", "plain@unknown.example": "Hello" });
  });

  it("scores a message whose own Content-Type headers disagree at once on its headers alone: spam goes to Spam, and nobody is listed or trusted", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // A plain type next to an encrypted one, and two plain ones: which one Thunderbird goes by cannot be told. The
    // structure cannot be read, which would make the message wait if it were read.
    const typed = (domain: string, types: string[]): Record<string, string[]> => ({ ...deliveredBy(domain), "content-type": types });
    const hidden = h.mail.put(INBOX1, { author: "seo@spam1.example", date: arrived(h), headers: typed("spam1.example", ["text/plain; charset=utf-8", 'multipart/encrypted; protocol="application/pgp-encrypted"; boundary=x']), body: "We sell SEO.", structure: "unreadable" });
    const two = h.mail.put(INBOX1, { author: "seo@spam2.example", date: arrived(h), headers: typed("spam2.example", ["text/html", "text/plain"]), body: "We sell SEO.", structure: "unreadable" });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(["", ""]);
    expect(h.mail.bodyReads).toBe(0);
    expect(h.log().map((entry) => [entry.outcome, entry.action, entry.reason])).toEqual(Array.from({ length: 2 }, () => ["spam", "junk", "ai-type-untold"]));
    expect(h.mail.ids(JUNK1).sort()).toEqual([hidden.id, two.id].sort());
    expect(blackEntries(h)).toEqual([]);
    // A verified sender of such a message that passed is not trusted, also with the switch on.
    (h.state.settings as unknown as Record<string, unknown>).trustPassedSenders = true;
    h.ai.replies["*"] = 0.1;
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: typed("newclient.example", ["text/plain", "application/pkcs7-mime; smime-type=enveloped-data"]), structure: "unreadable" });
    await h.engine.tick();
    expect(h.log().at(-1)).toMatchObject({ outcome: "passed", reason: "ai-below" });
    expect([...h.state.entries.values()].filter((entry) => entry.source === "ai")).toEqual([]);
  });

  it("reads every Content-Disposition of a nested part, and counts a file name it cannot read or names that disagree as possibly encrypted", async () => {
    const h = await ready();
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const mixed = (...parts: MimePart[]): MimePart => part("multipart/mixed; boundary=a", { parts });
    const file = (extra: Partial<MimePart>): MimePart => part("application/octet-stream", extra);
    // Thunderbird's name and the first disposition say PDF; only a later disposition names the S/MIME file.
    h.mail.put(INBOX1, { author: "second@unknown.example", date: arrived(h), structure: mixed(file({ filename: "a.pdf", dispositions: ['attachment; filename="a.pdf"', 'attachment; filename="smime.p7m"'] })) });
    h.mail.put(INBOX1, { author: "q-word@unknown.example", date: arrived(h), structure: mixed(file({ dispositions: ['attachment; filename="=?utf-8?q?smime=2ep7m?="'] })) });
    h.mail.put(INBOX1, { author: "b-word@unknown.example", date: arrived(h), structure: mixed(file({ dispositions: ['attachment; filename="=?utf-8?b?c21pbwuucddt?="'] })) });
    h.mail.put(INBOX1, { author: "disagree@unknown.example", date: arrived(h), structure: mixed(file({ filename: "a.pdf", dispositions: ['attachment; filename="a.exe"'] })) });
    // Such a part is left out; the text outside it goes.
    h.mail.put(INBOX1, { author: "text@unknown.example", date: arrived(h), structure: mixed(part("text/plain", { body: "Hi" }), file({ dispositions: ["inline", 'attachment; filename="smime.p7m"'] })) });
    // An ordinary attachment, its name given twice alike, is no such part.
    h.mail.put(INBOX1, { author: "plain@unknown.example", date: arrived(h), body: "Hello", structure: mixed(part("text/plain", { body: "Hello" }), file({ filename: "a.pdf", dispositions: ['attachment; filename="a.pdf"'] })) });
    await h.engine.tick();
    expect(Object.fromEntries(h.log().map((entry) => [entry.sender, entry.reason]))).toEqual({
      "second@unknown.example": "encrypted",
      "q-word@unknown.example": "encrypted",
      "b-word@unknown.example": "encrypted",
      "disagree@unknown.example": "encrypted",
      "text@unknown.example": "ai-below",
      "plain@unknown.example": "ai-below",
    });
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual(["Hi", "Hello"]);
    expect(h.mail.bodyReads).toBe(1);
  });

  it("counts as not scored in a test", async () => {
    const h = await ready();
    const msg = h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), headers: { "content-type": ["multipart/encrypted; boundary=x"] } });
    const summary = await h.engine.scoreSelected([msg]);
    expect(summary).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()[0]).toMatchObject({ test: true, reason: "encrypted" });
  });
});

describe("text inside an attachment", () => {
  const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
  const inside = (): MimePart[] => [part("text/plain", { body: "Confidential notes" }), part("text/html", { body: "<p>Confidential <b>notes</b></p>" })];

  it("is never sent from a multipart attachment, also where Thunderbird's list of inline text parts gives it", async () => {
    const h = await ready();
    const attachment = part("multipart/alternative; boundary=c", { dispositions: ["attachment"], parts: inside() });
    // What Thunderbird's list of inline text parts may give: the body and the text inside the attachment.
    h.mail.put(INBOX1, { author: "a@unknown.example", date: arrived(h), body: "Visible body\n\nConfidential notes", structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Visible body" }), attachment] }) });
    // An ordinary attachment, a file of its own, and an attached message leave the text to Thunderbird.
    h.mail.put(INBOX1, { author: "b@unknown.example", date: arrived(h), body: "Hello", structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Hello" }), part("text/plain", { filename: "notes.txt", body: "Notes" })] }) });
    h.mail.put(INBOX1, { author: "c@unknown.example", date: arrived(h), body: "Hi", structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Hi" }), part("message/rfc822", { filename: "fwd.eml", parts: inside() })] }) });
    await h.engine.tick();
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n")).sort()).toEqual(["Hello", "Hi", "Visible body"]);
    expect(h.mail.bodyReads).toBe(2);
  });

  it("is waited for like any text when its conversion fails, and at its last try the message is scored without it", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.mail.failConversion = true;
    const attachment = part("multipart/related; boundary=c", { dispositions: ['attachment; filename="page.html"'], parts: inside() });
    const msg = h.mail.put(INBOX1, { author: "seo@spam.example", date: arrived(h), headers: verifiedBy("spam.example"), structure: part("multipart/mixed; boundary=a", { parts: [part("text/html", { body: "<p>We sell SEO.</p>" }), attachment] }) });
    await triesBeforeLast(h);
    expect(h.log()).toEqual([]);
    await lastTry(h);
    expect(h.ai.calls.map((call) => call.payload.split("\n\n").slice(1).join("\n\n"))).toEqual([""]);
    expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk", reason: "ai-text-unread" }]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(blackEntries(h)).toEqual([]);
  });
});

describe("the decision must still be wanted", () => {
  it("sends nothing more once the next service was switched off, and is no failure of it", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
    const sent = askingAi(h, (point) => {
      if (point.id === "a") {
        (h.state.accessPoints[1] as AccessPoint).enabled = false;
        throw new AccessPointError("transient", "HTTP 500");
      }
      return 0.1;
    });
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(sent).toEqual(["A"]);
    expect(h.state.accessPoints[1]?.lastError).toBe("");
  });

  it("is asked right before every request: an account switched off meanwhile sends nothing and leaves the message", async () => {
    const h = await ready();
    const sent: string[] = [];
    const ai: AiPort = {
      async score(point, _prompt, _payload, guard) {
        // The account is switched off after the chain took the service up, right before the request.
        h.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: h.clock.now }];
        await sendThrough(guard);
        sent.push(point.name);
        return 0.99;
      },
    };
    h.ai.score = ai.score;
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.log()).toEqual([]);
    expect(h.mail.ids(JUNK1)).toEqual([]);
    expect(h.state.accessPoints[0]?.lastError).toBe("");
  });

  it("checks the account's switch for AI services right before every request", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
    const sent = askingAi(h, (point) => {
      if (point.name === "A") {
        // The user keeps the account away from AI services while the first service answers, and it fails.
        h.state.settings.accountSwitches = [{ accountId: "account1", on: true, at: 0, ai: false }];
        throw new AccessPointError("transient", "HTTP 500");
      }
      return 0.99;
    });
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(sent).toEqual(["A"]);
    // The mail that went out stays on the record, and the next check takes the path without a verdict.
    expect(h.log().map((entry) => [entry.reason, entry.sentTo])).toEqual([["undecided", ["A"]]]);
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(["undecided", "ai-off-account"]);
    expect(sent).toEqual(["A"]);
  });

  it("checks every other author the source of a wrapped forward names right before every request", async () => {
    const h = await ready();
    h.state.settings.forwardingMailboxes = ["fwd@team.example"];
    h.state.refreshDerived();
    const sent = askingAi(h, () => 0.99);
    // Another author put on a list while the message is prepared: nothing is sent.
    const late = h.mail.put(INBOX1, { author: "fwd@team.example", date: arrived(h), headers: { "x-original-from": ["first@unknown.example, second@other.example"] } });
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      if (id === late.id) {
        h.state.addEntry({ list: "black", kind: "address", value: "second@other.example", scope: "all", source: "manual" }, 1);
      }
      return body(id);
    };
    await h.engine.tick();
    expect(sent).toEqual([]);
    expect(h.log()[0]).toMatchObject({ sender: "first@unknown.example", reason: "several-authors", action: "none" });
  });

  it("neither releases nor lists the sender on the white list of a message whose headers cannot be read", async () => {
    const h = await ready();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    h.state.settings.screeningFolders = [SCREEN1];
    h.mail.addFolder(SCREEN1);
    const screened = h.mail.put(SCREEN1, { author: "ceo@customer.example", date: arrived(h) });
    const inbox = h.mail.put(INBOX1, { author: "ceo@customer.example", date: arrived(h) });
    const headers = h.mail.headers.bind(h.mail);
    h.mail.headers = async (id) => (id === screened.id || id === inbox.id ? Promise.reject(new Error("Timed out reading message headers")) : headers(id));
    await h.engine.tick({ sweep: true });
    expect(h.mail.ids(SCREEN1)).toContain(screened.id);
    const before = structuredClone([...h.state.entries]);
    // The decision trusted the sender, and says that the headers could not be read: its Log row only moves the message.
    const row = h.log().find((entry) => entry.outcome === "trusted") as LogEntry;
    expect(row).toMatchObject({ sender: "ceo@customer.example", unread: true });
    expect(fittingAction(row)).toBe("spam");
    expect(secondAction(row)).toBeNull();
    expect(offersAction(row, "block")).toBe(false);
    const offer = logOffer({ entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() }, row, "spam");
    expect(offer).toMatchObject({ change: "message", unread: true });
    expect(offer && logLabel(offer, expectsMove(row, "spam"))).toMatchObject({ label: "move-junk", title: "move-junk-unread", acts: true });
    expect(() => applyLogAction(h.state, row, "block", new Set(), h.clock.now)).toThrow(ValidationError);
    const outcome = await h.engine.runCommand("block-domain", [inbox]);
    expect(outcome.plan).toMatchObject({ targets: [], lifted: [], failedSenders: [], unreadSenders: ["ceo@customer.example"], entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toEqual([inbox.id]);
    expect([...h.state.entries]).toEqual(before);
  });

  it("only moves a message whose From the server failed while its sender is on neither list, and lists the sender with Block anyway", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    const failed = { "authentication-results": [`${SERVER}; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=supplier.example`] };
    const msg = h.mail.put(INBOX1, { author: "billing@supplier.example", date: arrived(h), headers: failed });
    const plain = h.mail.put(INBOX1, { author: "news@other.example", date: arrived(h), headers: verifiedBy("other.example") });
    await h.engine.tick();
    // The entry says it whatever the outcome: here the message passed. Its Log row moves only the message to Spam and
    // offers "Block anyway" as its second action, which lists the sender on purpose.
    const [row, other] = h.log() as [LogEntry, LogEntry];
    expect(row).toMatchObject({ outcome: "passed", forged: true });
    expect(other.forged).toBeUndefined();
    expect(fittingAction(row)).toBe("spam");
    expect(secondAction(row)).toBe("block");
    expect([offersAction(row, "spam"), offersAction(row, "block"), offersAction(row, "trust")]).toEqual([true, true, false]);
    expect(fittingAction(other)).toBe("block");
    const lists = { entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() };
    const spam = logOffer(lists, row, "spam");
    expect(spam).toMatchObject({ change: "message", forged: true });
    expect(spam && logLabel(spam, expectsMove(row, "spam"))).toMatchObject({ label: "move-junk", title: "move-junk-forged", acts: true });
    expect(logOffer(lists, row, "block")).toMatchObject({ change: "add", target: { kind: "domain", value: "supplier.example" } });
    // The popup's previews: Block only moves the message; the rest of the preview is what "Block anyway" would add.
    const info = await h.engine.describeSender(msg);
    expect(info.effects["block-domain"]).toMatchObject({ target: { kind: "domain", value: "supplier.example" }, change: "added", forged: true });
    expect(info.effects["block-address"]?.forged).toBe(true);
    expect(info.effects["trust-domain"]?.forged).toBeUndefined();
    expect((await h.engine.describeSender(plain)).effects["block-domain"]?.forged).toBeUndefined();
    // Block (a shortcut, the context menu, the popup) moves both messages and lists only the sender that was not forged.
    const outcome = await h.engine.runCommand("block-domain", [msg, plain]);
    expect(outcome.plan).toMatchObject({ forgedSpared: [{ value: "supplier.example", moved: true }], forgedTargets: [] });
    expect(outcome.plan.targets.map((target) => target.value)).toEqual(["other.example"]);
    expect(blackEntries(h)).toEqual(["other.example"]);
    expect(h.mail.ids(JUNK1).sort()).toEqual([msg.id, plain.id].sort());
    // In Spam already (the fake moves the message itself): Block moves nothing and lists nobody, and says so.
    expect(msg.folder).toEqual(JUNK1);
    expect((await h.engine.runCommand("block-domain", [msg])).plan).toMatchObject({ forgedSpared: [{ value: "supplier.example", moved: false }], targets: [], moves: [], entriesChanged: false });
    // "Block anyway" lists the sender on purpose, and says that its real mail goes to Spam too.
    const anyway = await h.engine.runCommand("block-domain", [msg], true);
    expect(anyway.plan).toMatchObject({ forgedSpared: [], forgedTargets: ["supplier.example"], entriesChanged: true });
    expect(blackEntries(h).sort()).toEqual(["other.example", "supplier.example"]);
    // A sender on the black list already: Block moves the message and lists nothing more, with no line about it.
    const again = h.mail.put(INBOX1, { author: "sales@supplier.example", date: arrived(h), headers: failed });
    const listed = await h.engine.runCommand("block-address", [again]);
    expect(listed.plan).toMatchObject({ forgedSpared: [], targets: [], entriesChanged: false });
    expect(h.mail.ids(JUNK1)).toContain(again.id);
  });

  it("moves nothing when the account is switched off while the body is read", async () => {
    const h = await ready();
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      h.state.settings.accountSwitches = [{ accountId: "account1", on: false, at: h.clock.now }];
      return body(id);
    };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toEqual([]);
  });

  it("records every service the mail was sent to, also one that failed before the next answered", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
    askingAi(h, (point) => {
      if (point.id === "a") {
        throw new AccessPointError("transient", "the model refused to answer");
      }
      return 0.2;
    });
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "passed", accessPoint: "B", sentTo: ["A", "B"] });
  });
});

describe("a move checks the decision again right before each change to the message", () => {
  async function blocked(): Promise<{ h: Harness; id: number }> {
    const h = await ready();
    h.state.addEntry({ list: "black", kind: "domain", value: "spam.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "x@spam.example", date: arrived(h), read: false });
    return { h, id: msg.id };
  }

  it("moves nothing and gives the read state back when observation is switched on after the message was marked read", async () => {
    const { h, id } = await blocked();
    const setRead = h.mail.setRead.bind(h.mail);
    h.mail.setRead = async (ids, read) => {
      const done = await setRead(ids, read);
      h.state.settings.observation = true;
      return done;
    };
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.mail.readChanges.map((change) => change.read)).toEqual([true, false]);
    expect(h.log()[0]).toMatchObject({ outcome: "blocked", observed: true });
  });

  it("follows a trust made right before the move", async () => {
    const { h, id } = await blocked();
    const setRead = h.mail.setRead.bind(h.mail);
    let once = true;
    h.mail.setRead = async (ids, read) => {
      const done = await setRead(ids, read);
      if (once) {
        once = false;
        h.state.addEntry({ list: "white", kind: "domain", value: "spam.example", scope: "all", source: "manual" }, 2);
      }
      return done;
    };
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.log()).toEqual([]);
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "trusted" });
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.mail.readChanges.map((change) => change.read)).toEqual([true, false]);
  });
});

describe("an answer of a service that changed while it answered", () => {
  /**
   * An unknown sender whose mail the account's server verified: an AI verdict above the cutoff lists it. `change` runs
   * while the first request is answered, once.
   */
  async function spamFrom(change: (h: Harness) => void): Promise<{ h: Harness; id: number }> {
    const h = await ready();
    let first = true;
    askingAi(h, () => {
      if (first) {
        first = false;
        change(h);
      }
      return 0.97;
    });
    const msg = h.mail.put(INBOX1, { author: "cold@bulk.example", date: arrived(h), headers: deliveredBy("bulk.example") });
    return { h, id: msg.id };
  }

  it("decides nothing when the service was switched off, edited, held or removed meanwhile: the message is decided again", async () => {
    const point = (h: Harness): AccessPoint => h.state.accessPoints[0] as AccessPoint;
    // What the decision that follows comes to, with the service as it is then.
    const changes: [string, (h: Harness) => void, string][] = [
      ["switched off", (h) => Object.assign(point(h), { enabled: false }), "no-ai"],
      ["held", (h) => Object.assign(point(h), { needsAttention: true, hold: "tool" }), "ai-failed"],
      ["removed", (h) => (h.state.accessPoints = []), "no-ai"],
      ["another model", (h) => Object.assign(point(h), { model: "model-2" }), "ai-above"],
      ["another address", (h) => Object.assign(point(h), { endpoint: "https://other.example/v1" }), "ai-above"],
      ["another key", (h) => Object.assign(point(h), { apiKey: "other-key" }), "ai-above"],
    ];
    for (const [name, change, next] of changes) {
      const { h, id } = await spamFrom(change);
      await h.engine.tick();
      // The answer decided nothing: its entry says only where the mail went.
      expect(h.log()[0], name).toMatchObject({ outcome: "no-verdict", reason: "undecided", action: "none", sentTo: ["Primary"] });
      expect(h.log(), name).toHaveLength(1);
      // The next check decides the message again, with the service as it is then.
      await h.engine.tick();
      expect(h.log()[1]?.reason, name).toBe(next);
      if (next === "ai-above") {
        // Asked again as it is now, the service decides.
        expect(blackEntries(h), name).toEqual(["cold@bulk.example"]);
        expect(h.mail.ids(JUNK1), name).toEqual([id]);
      } else {
        expect(blackEntries(h), name).toEqual([]);
        expect(h.mail.ids(INBOX1), name).toContain(id);
        expect(h.mail.readChanges, name).toEqual([]);
      }
    }
  });

  it("still counts after a change that is not of the request: a new name or a cool-down", async () => {
    const { h } = await spamFrom((h) => Object.assign(h.state.accessPoints[0] as AccessPoint, { name: "Renamed", cooldownUntil: h.clock.now + HOUR }));
    await h.engine.tick();
    expect(blackEntries(h)).toEqual(["cold@bulk.example"]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk" });
  });

  it("moves nothing when the service changes while the black list entry is stored, and the Log names the entry", async () => {
    const { h, id } = await spamFrom(() => undefined);
    const save = h.state.saveEntriesOrPutBack.bind(h.state);
    h.state.saveEntriesOrPutBack = async (before, extra) => {
      await save(before, extra);
      Object.assign(h.state.accessPoints[0] as AccessPoint, { enabled: false });
    };
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.mail.readChanges).toEqual([]);
    expect(blackEntries(h)).toEqual(["cold@bulk.example"]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "none", detail: "cold@bulk.example [all]" });
  });

  it("moves nothing when the sender is trusted while the entry of the verdict is stored", async () => {
    const { h, id } = await spamFrom(() => undefined);
    const save = h.state.saveEntriesOrPutBack.bind(h.state);
    h.state.saveEntriesOrPutBack = async (before, extra) => {
      // Trust from the Log or a shortcut while the write of the verdict's entry is on its way.
      h.state.addEntry({ list: "white", kind: "address", value: "cold@bulk.example", scope: "all", source: "manual" }, h.clock.now);
      await save(before, extra);
    };
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.mail.readChanges).toEqual([]);
    // The next check decides by the list as it is then.
    h.state.saveEntriesOrPutBack = save;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toContain(id);
    expect(h.log().at(-1)).toMatchObject({ outcome: "trusted" });
  });
});

describe("strict answers", () => {
  it("counts only a number from the AI layer: an answer it rejects, or one that is no number, is a failure and the next service answers", async () => {
    const h = await ready();
    h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" }), accessPoint({ id: "c", name: "C" })];
    h.ai.replies = { a: new AccessPointError("transient", "the model refused to answer"), b: () => Number.NaN, c: 0.1 };
    h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()[0]).toMatchObject({ outcome: "passed", accessPoint: "C", score: 0.1 });
    expect(h.state.accessPoints.map((point) => point.lastError)).toEqual(["the model refused to answer", "invalid score", ""]);
  });
});

describe("the ceiling of messages sent for scoring", () => {
  it("pauses scoring for the rest of the hour above it, and the Overview says until when", async () => {
    const ceiling = new ScoringCeiling();
    const start = 1_000_000;
    for (let index = 0; index < SCORING_PER_HOUR; index += 1) {
      ceiling.note(start + index);
    }
    expect(ceiling.pausedUntil(start + SCORING_PER_HOUR)).toBe(start + HOUR);
    expect(ceiling.pausedUntil(start + HOUR + SCORING_PER_HOUR)).toBeNull();

    const h = await ready();
    for (let index = 0; index < SCORING_PER_HOUR; index += 1) {
      h.state.ceiling.note(h.clock.now);
    }
    h.state.settings.noVerdictAction = "junk";
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.log()[0]).toMatchObject({ outcome: "no-verdict", reason: "ai-limit" });
    const pause = h.state.ceiling.pause(h.clock.now);
    expect(pause).toEqual({ until: h.clock.now + HOUR, limit: "hour" });
    const problems = findProblems({ settings: h.state.settings, accessPoints: h.state.accessPoints, accounts: [], scanNeeded: false, now: h.clock.now, scoringPausedUntil: pause?.until, scoringLimit: pause?.limit });
    expect(problems).toContainEqual({ kind: "ai-limit", until: h.clock.now + HOUR, limit: "hour" });
  });

  it("pauses scoring for a day above 2,000 messages in 24 hours, also when no hour reached its ceiling, and says which ceiling", async () => {
    const ceiling = new ScoringCeiling();
    const start = 1_000_000_000;
    // 2,000 messages over 20 hours: 100 an hour, far below the ceiling of an hour.
    const spacing = (20 * HOUR) / SCORING_PER_DAY;
    for (let index = 0; index < SCORING_PER_DAY - 1; index += 1) {
      ceiling.note(start + index * spacing);
    }
    const last = start + (SCORING_PER_DAY - 1) * spacing;
    expect(ceiling.pause(last)).toBeNull();
    ceiling.note(last);
    expect(ceiling.pause(last)).toEqual({ until: start + DAY, limit: "day" });
    // The pause ends when the oldest of them is 24 hours old, and the next one keeps it from coming back at once.
    expect(ceiling.pause(start + DAY)).toBeNull();
    ceiling.note(start + DAY);
    expect(ceiling.pause(start + DAY)).toEqual({ until: start + spacing + DAY, limit: "day" });

    const h = await ready();
    // 2,000 messages from 23 hours ago on, none of them in the last hour.
    for (let index = 0; index < SCORING_PER_DAY; index += 1) {
      h.state.ceiling.note(h.clock.now - 23 * HOUR + index * 30_000);
    }
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    h.state.settings.noVerdictAction = "junk";
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.log()[0]).toMatchObject({ outcome: "no-verdict", reason: "ai-limit-day" });
    const pause = h.state.ceiling.pause(h.clock.now);
    expect(pause).toEqual({ until: h.clock.now - 23 * HOUR + DAY, limit: "day" });
    const problems = findProblems({ settings: h.state.settings, accessPoints: h.state.accessPoints, accounts: [], scanNeeded: false, now: h.clock.now, scoringPausedUntil: pause?.until, scoringLimit: pause?.limit });
    expect(problems).toContainEqual({ kind: "ai-limit", until: h.clock.now + HOUR, limit: "day" });
  });

  it("pauses until the later of both pauses when both ceilings are reached", () => {
    const start = 1_000_000_000;
    /** 1,700 messages right after start, and 300 more right before `now`. */
    const filled = (now: number): ScoringCeiling => {
      const ceiling = new ScoringCeiling();
      for (let index = 0; index < SCORING_PER_DAY - SCORING_PER_HOUR; index += 1) {
        ceiling.note(start + index);
      }
      for (let index = 0; index < SCORING_PER_HOUR; index += 1) {
        ceiling.note(now - SCORING_PER_HOUR + index);
      }
      return ceiling;
    };
    // The pause of the hour would end an hour before the one of the day.
    const early = start + DAY - 2 * HOUR;
    expect(filled(early).pause(early)).toEqual({ until: start + DAY, limit: "day" });
    expect(filled(early).pausedUntil(early)).toBe(start + DAY);
    // The pause of the hour ends after the one of the day: it goes on once the oldest message of the day is gone.
    const late = start + DAY - 10 * 60 * 1000;
    const ceiling = filled(late);
    expect(ceiling.pause(late)).toEqual({ until: late - SCORING_PER_HOUR + HOUR, limit: "hour" });
    expect(ceiling.pause(start + DAY)).toEqual({ until: late - SCORING_PER_HOUR + HOUR, limit: "hour" });
  });

  it("still sends a test of selected messages that the user confirmed, and does not count it", async () => {
    const h = await ready();
    for (let index = 0; index < SCORING_PER_HOUR; index += 1) {
      h.state.ceiling.note(h.clock.now);
    }
    const until = h.state.ceiling.pausedUntil(h.clock.now);
    const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 1, failed: 0 });
    expect(h.ai.calls).toHaveLength(1);
    expect(h.state.ceiling.pausedUntil(h.clock.now)).toBe(until);
  });
});

describe("the user's own domain", () => {
  it("is never offered as a whole by a Log action that blocks", async () => {
    const h = await ready();
    const row = { accountId: "account1", sender: "it@mycompany.example", outcome: "passed" } as const;
    const lists = { entries: h.state.entries, publicDomains: h.state.publicDomains, newEntryScope: () => "all", own: new Set<string>() };
    // The identity entries of the own domain were removed by hand: the user's addresses still name it.
    h.state.entries.clear();
    expect(logOffer(lists, row, "block")?.target).toEqual({ kind: "domain", value: "mycompany.example" });
    expect(logOffer({ ...lists, own: new Set(["me@mycompany.example"]) }, row, "block")?.target).toEqual({ kind: "address", value: "it@mycompany.example" });
  });


  it("is never blocked by a command: the address is, and the command says so", async () => {
    const h = await ready();
    await h.engine.tick();
    const message = h.mail.put(INBOX1, { author: "it@mycompany.example", date: arrived(h) });
    const plan = applyCommand(
      h.state,
      "block-domain",
      [{ message, effective: { sender: { address: "it@mycompany.example", host: "mycompany.example", domain: "mycompany.example" }, forwarder: null, source: "from" }, location: "other" }],
      new Set(["me@mycompany.example"]),
      h.clock.now,
    );
    expect(plan.targets).toEqual([{ kind: "address", value: "it@mycompany.example" }]);
    expect(plan.ownDomain).toEqual([{ domain: "mycompany.example", address: "it@mycompany.example" }]);
    expect(h.state.entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({ list: "white", source: "identity" });
  });

  it("is refused as a black entry by hand", () => {
    let code = "";
    try {
      manualEntry({ list: "black", value: "mycompany.example", scope: "all" }, [], new Set(["mycompany.example"]));
    } catch (error) {
      code = error instanceof ValidationError ? (error.code ?? "") : "";
    }
    expect(code).toBe("own-domain");
    expect(manualEntry({ list: "white", value: "mycompany.example", scope: "all" }, [], new Set(["mycompany.example"]))).toMatchObject({ list: "white" });
    expect(manualEntry({ list: "black", value: "jan@mycompany.example", scope: "all" }, [], new Set(["mycompany.example"]))).toMatchObject({ kind: "address" });
  });
});

describe("the relay rule reads every Sender", () => {
  it("lists nobody when a Sender value names another domain, cannot be read, or Sender values differ", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    const variants: Record<string, string[]>[] = [
      { sender: ["deals@shop1.example", "bounce@mailer.example"] },
      { sender: ["deals@shop2.example, bounce@mailer.example"] },
      { sender: ["deals@shop3.example", "Undisclosed"] },
      { sender: ["deals@shop4.example", "news@shop4.example"] },
      { "reply-to": ["help@shop5.example", "Nobody"] },
    ];
    for (const [index, extra] of variants.entries()) {
      h.mail.put(INBOX1, { author: `deals@shop${index + 1}.example`, date: arrived(h), headers: { ...deliveredBy(`shop${index + 1}.example`), ...extra } });
    }
    // A Sender of the From itself, given twice, carries nobody else's mail.
    h.mail.put(INBOX1, { author: "deals@shop6.example", date: arrived(h), headers: { ...deliveredBy("shop6.example"), sender: ["deals@shop6.example", "Deals <deals@shop6.example>"] } });
    await h.engine.tick();
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-relay", "ai-relay", "ai-relay", "ai-relay", "ai-relay", "ai-above"]);
    expect(blackEntries(h)).toEqual(["deals@shop6.example"]);
  });
});

describe("the lookup of the message a reply answers", () => {
  it("finds the user's message in the Sent folder of another account, by every author of its From, and learns in that account's scope", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    h.state.settings.neverSendReplies = false;
    const old = h.clock.now - 30 * DAY;
    const mine = h.mail.put(SENT2, { author: "me@gmail.com", recipients: ["anna@newclient.example"], date: old });
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    // In another account only a Sent folder counts; a From that names somebody else too, or a copy a server delivered
    // that the server of that account did not verify, is not the user's.
    const elsewhere = h.mail.put(INBOX2, { author: "me@gmail.com", recipients: ["eve@intruder.example"], date: old });
    const shared = h.mail.put(SENT2, { author: "me@gmail.com, eve@evil.example", recipients: ["eve@evil.example"], date: old });
    const delivered = h.mail.put(SENT2, { author: "me@gmail.com", recipients: ["mallory@spf.example"], date: old, headers: { "received-spf": ["Pass"] } });
    h.mail.put(INBOX1, { author: "eve@intruder.example", date: arrived(h), headers: { "in-reply-to": [`<${elsewhere.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "eve@evil.example", date: arrived(h), headers: { "in-reply-to": [`<${shared.headerMessageId}>`] } });
    h.mail.put(INBOX1, { author: "mallory@spf.example", date: arrived(h), headers: { "in-reply-to": [`<${delivered.headerMessageId}>`] } });
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.log().map((entry) => [entry.sender, entry.outcome])).toEqual([
      ["anna@newclient.example", "trusted"],
      ["eve@intruder.example", "passed"],
      ["eve@evil.example", "passed"],
      ["mallory@spf.example", "passed"],
    ]);
    // Per account, the recipients belong to the account of the copy: the reply in the other account is still unknown.
    const g = await ready();
    g.state.settings.newEntryScope = "account";
    const copy = g.mail.put(SENT2, { author: "me@gmail.com", recipients: ["bob@client.example"], date: old });
    g.mail.put(INBOX1, { author: "bob@client.example", date: arrived(g), headers: { "in-reply-to": [`<${copy.headerMessageId}>`] } });
    await g.engine.tick();
    expect(g.state.entries.get(entryKey("domain", "client.example", "account2"))).toMatchObject({ list: "white", source: "sent" });
    expect(g.ai.calls).toHaveLength(0);
    expect(g.log()).toMatchObject([{ sender: "bob@client.example", reason: "reply-to-own" }]);
  });

  it("finds the user's message as the oldest of ten References, and looks up at most the newest 10", async () => {
    const h = await ready();
    const old = h.clock.now - 30 * DAY;
    const first = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["bob@thread.example"], date: old });
    const thread = [first.headerMessageId, ...Array.from({ length: 9 }, (_, index) => `reply${index}@thread.example`)];
    h.mail.put(INBOX1, { author: "carl@cc.example", date: arrived(h), headers: { "in-reply-to": [`<${thread.at(-1)}>`], references: [thread.map((id) => `<${id}>`).join(" ")] } });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "thread.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([{ sender: "carl@cc.example", reason: "reply-to-own" }]);
    // The user's message older than the newest 10 References is not looked up: the reply is scored as other mail.
    const long = [first.headerMessageId, ...Array.from({ length: 30 }, (_, index) => `later${index}@thread.example`)];
    h.mail.put(INBOX1, { author: "dan@far.example", date: arrived(h), headers: { references: [long.map((id) => `<${id}>`).join(" ")] } });
    await h.engine.tick();
    await h.engine.tick();
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().at(-1)).toMatchObject({ sender: "dan@far.example", outcome: "passed" });
  });

  it("reads References from the end of all its values, and ids as long as a line of a header may be", async () => {
    const h = await ready();
    const old = h.clock.now - 30 * DAY;
    const longId = `${"a".repeat(900)}@mycompany.example`;
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["bob@thread.example"], date: old, headerMessageId: longId });
    // The user's message among the newest ids, behind more than 20,000 characters of older ones and in a second value.
    const older = Array.from({ length: 400 }, (_, index) => `<older${index}-${"x".repeat(40)}@thread.example>`).join(" ");
    h.mail.put(INBOX1, { author: "carl@cc.example", date: arrived(h), headers: { references: [older, `<${longId}> <later@thread.example>`] } });
    // Named directly, an id of that length is found too.
    const direct = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["dora@direct.example"], date: old, headerMessageId: `${"b".repeat(600)}@mycompany.example` });
    h.mail.put(INBOX1, { author: "eve@other.example", date: arrived(h), headers: { "in-reply-to": [`${"x".repeat(25000)} <${direct.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["carl@cc.example", "reply-to-own"],
      ["eve@other.example", "reply-to-own"],
    ]);
    expect(h.state.entries.get(entryKey("domain", "thread.example", "all"))).toMatchObject({ list: "white", source: "sent" });
    expect(h.state.entries.get(entryKey("domain", "direct.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("is not kept from AI services by many messages of the id it names in folders that receive mail, which anybody can send", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    // Twelve messages that carry one Message-ID, in the Inbox and in Spam: none of them can be the user's own.
    for (let index = 0; index < 12; index += 1) {
      h.mail.put(index % 2 === 0 ? INBOX1 : JUNK1, { author: `flood${index}@spam.example`, date: h.clock.now - DAY, headerMessageId: "same@spam.example" });
    }
    const reply = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h), headers: { "in-reply-to": ["<same@spam.example>"], ...deliveredBy("outreach.example") } });
    for (let tick = 0; tick < 3; tick += 1) {
      await h.engine.tick();
    }
    expect(h.ai.calls.map((call) => call.payload.split("\n")[0])).toContain("From: cold@outreach.example");
    expect(h.mail.ids(JUNK1)).toContain(reply.id);
    expect(h.log().find((entry) => entry.sender === "cold@outreach.example")).toMatchObject({ outcome: "spam", reason: "ai-above" });
  });

  it("looks up the message also when From gives no sender, and keeps such a reply to the user's own message local", async () => {
    const h = await ready();
    const mine = h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["anna@client.example"], date: h.clock.now - 30 * DAY });
    const reply = h.mail.put(INBOX1, { author: "Anna Kowalska", date: arrived(h), headers: { "in-reply-to": [`<${mine.headerMessageId}>`] } });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(INBOX1)).toContain(reply.id);
    expect(h.log()).toMatchObject([{ sender: "", outcome: "no-verdict", action: "none", reason: "reply-to-own" }]);
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white", source: "sent" });
  });
});

describe("an address that hides a control or format character", () => {
  it("is looked up on the lists by what it shows, and never listed by an AI verdict or learned", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    const blocked = h.mail.put(INBOX1, { author: "Offers <spam​@blocked.example>", date: arrived(h), headers: verifiedBy("blocked.example") });
    const spoof = h.mail.put(INBOX1, { author: "CEO <ce‮o@bigcorp.example>", date: arrived(h), headers: verifiedBy("bigcorp.example") });
    h.mail.put(SENT1, { author: "me@mycompany.example", recipients: ["hid​den@learned.example"], date: h.clock.now + 60 * 1000 });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([blocked.id, spoof.id]);
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ["spam@blocked.example", "black-domain"],
      ["ceo@bigcorp.example", "ai-above"],
    ]);
    expect(blackEntries(h)).toEqual(["blocked.example"]);
    expect(h.state.entries.has(entryKey("domain", "learned.example", "all"))).toBe(false);
  });

  it("keeps a blocked domain blocked behind a quoted local part with whitespace, as Thunderbird gives one it could not decode", async () => {
    const h = await ready();
    h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
    h.state.addEntry({ list: "white", kind: "domain", value: "client.example", scope: "all", source: "manual" }, 1);
    const quoted = h.mail.put(INBOX1, { author: '"x "@blocked.example', date: arrived(h), headers: verifiedBy("blocked.example") });
    // An address of a trusted domain written into the quotes does not make the message trusted.
    const inside = h.mail.put(INBOX1, { author: '"me@client.example x"@blocked.example', date: arrived(h), headers: verifiedBy("blocked.example") });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(0);
    expect(h.mail.ids(JUNK1)).toEqual([quoted.id, inside.id]);
    expect(h.log().map((entry) => [entry.sender, entry.reason])).toEqual([
      ['"x"@blocked.example', "black-domain"],
      ['"me@client.examplex"@blocked.example', "black-domain"],
    ]);
  });
});

describe("trusting senders whose mail passed", () => {
  const trusting = async (): Promise<Harness> => {
    const h = await ready();
    h.ai.replies["*"] = 0.1;
    (h.state.settings as unknown as Record<string, unknown>).trustPassedSenders = true;
    return h;
  };
  const whiteBy = (h: Harness, source: string): string[] =>
    [...h.state.entries.values()].filter((entry) => entry.list === "white" && entry.source === source).map((entry) => `${entry.kind} ${entry.scope} ${entry.value}`);

  it("puts a direct sender the account's server verified on the white list by its address on its second passed message, with its log entry in one write", async () => {
    const h = await trusting();
    const writes: Record<string, unknown>[] = [];
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      writes.push(items);
      return set(items);
    };
    h.mail.put(INBOX1, { author: "Anna <anna@newclient.example>", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    // The first message that passed trusts nobody.
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "passed", reason: "ai-below" }]);
    h.mail.put(INBOX1, { author: "Anna <anna@newclient.example>", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual(["address all anna@newclient.example"]);
    const row = h.log().at(-1) as LogEntry;
    expect(row).toMatchObject({ outcome: "passed", reason: "ai-below-trusted" });
    expect(writes.some((items) => Object.keys(items).some((key) => key.startsWith("log")) && "entries" in items)).toBe(true);
    // Its later mail is trusted and sent nowhere.
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
    expect(h.log().at(-1)).toMatchObject({ outcome: "trusted", reason: "white-address" });
    // Block on its row takes it back: the address moves to the black list.
    expect(fittingAction(row)).toBe("block");
    const plan = applyLogAction(h.state, row, "block", new Set(), h.clock.now);
    expect(plan).toMatchObject({ list: "black", change: "move", target: { kind: "address", value: "anna@newclient.example" } });
    expect(h.state.entries.get(entryKey("address", "anna@newclient.example", "all"))).toMatchObject({ list: "black", source: "manual" });
    // Per account, in the scope of new entries.
    const g = await trusting();
    g.state.settings.newEntryScope = "account";
    g.mail.put(INBOX1, { author: "bob@vendor.example", date: arrived(g), headers: deliveredBy("vendor.example") });
    await g.engine.tick();
    g.mail.put(INBOX1, { author: "bob@vendor.example", date: arrived(g), headers: deliveredBy("vendor.example") });
    await g.engine.tick();
    expect(whiteBy(g, "ai")).toEqual(["address account1 bob@vendor.example"]);
  });

  it("trusts nobody who is not a direct, verified sender, nor anybody while it is off, in observation mode or for a spam verdict", async () => {
    const h = await trusting();
    // Earlier verified mail of every one of them passed, so that only what this test is about keeps them off the white list.
    for (const sender of ["a@unverified.example", "b@noheader.example", "c@list.example", "service@paypal.com", "f@four.example", "g@one.example", "j@delegated.example", "orig@client5.example", "h@observed.example", "i@off.example"]) {
      h.state.trustPasses.add({ outcome: "passed", test: false, sender });
    }
    const nameless = { "authentication-results": ["dkim=pass header.d=one.example; dmarc=pass header.from=one.example"] };
    h.mail.put(INBOX1, { author: "a@unverified.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=none; dmarc=none`] } });
    h.mail.put(INBOX1, { author: "b@noheader.example", date: arrived(h) });
    h.mail.put(INBOX1, { author: "c@list.example", date: arrived(h), headers: { ...deliveredBy("list.example"), "list-id": ["<news.list.example>"] } });
    h.mail.put(INBOX1, { author: "service@paypal.com", date: arrived(h), headers: deliveredBy("paypal.com") });
    h.mail.put(INBOX1, { author: "Broken <f@four.example", date: arrived(h), headers: deliveredBy("four.example") });
    h.mail.put(INBOX2, { author: "g@one.example", date: arrived(h), headers: nameless });
    // A DMARC pass alone, which a delegated or sibling host can give, says nothing of the address.
    h.mail.put(INBOX1, { author: "j@delegated.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=news.delegated.example; dmarc=pass header.from=delegated.example`], received: [hop("delegated.example")] } });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log().every((entry) => entry.reason === "ai-below")).toBe(true);
    // A wrapped forward.
    h.state.settings.forwardingMailboxes = ["fwd@mycompany.example"];
    h.state.refreshDerived();
    h.mail.put(INBOX1, { author: "fwd@mycompany.example", date: arrived(h), headers: { ...deliveredBy("mycompany.example"), "x-original-from": ["orig@client5.example"] } });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual([]);
    // Observation mode, the switch off, and a verdict above the cutoff.
    h.state.settings.observation = true;
    h.mail.put(INBOX1, { author: "h@observed.example", date: arrived(h), headers: deliveredBy("observed.example") });
    await h.engine.tick();
    h.state.settings.observation = false;
    (h.state.settings as unknown as Record<string, unknown>).trustPassedSenders = false;
    h.mail.put(INBOX1, { author: "i@off.example", date: arrived(h), headers: deliveredBy("off.example") });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log().filter((entry) => entry.reason === "ai-below-trusted")).toEqual([]);
  });

  it("trusts nobody whose message was scored without its text, which Thunderbird did not give", async () => {
    const h = await trusting();
    h.state.trustPasses.add({ outcome: "passed", test: false, sender: "anna@newclient.example" });
    h.mail.failBody = true;
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: verifiedBy("newclient.example") });
    await triesBeforeLast(h);
    await lastTry(h);
    expect(h.ai.calls.map((call) => call.payload.endsWith("\n\n"))).toEqual([true]);
    expect(h.log()).toMatchObject([{ outcome: "passed", reason: "ai-below" }]);
    expect(whiteBy(h, "ai")).toEqual([]);
  });

  it("stores the white list entry with the log entry or not at all", async () => {
    const h = await trusting();
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    const set = h.store.set.bind(h.store);
    h.store.set = async (items) => {
      if ("entries" in items && Object.keys(items).some((key) => key.startsWith("log"))) {
        throw new Error("storage full");
      }
      return set(items);
    };
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick().catch(() => undefined);
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-below"]);
  });

  it("trusts an address only on its second passed message, never on the first, and never on one of a test", async () => {
    const h = await trusting();
    // A test of selected messages passes the sender: that is no real message.
    const tested = h.mail.put(h.mail.addFolder({ accountId: "account1", path: "/Archive" }), { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.scoreSelected([tested]);
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    // Another address of the domain passed before: it is not this one.
    h.mail.put(INBOX1, { author: "bob@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log().map((entry) => [entry.sender, entry.test, entry.reason])).toEqual([
      ["anna@newclient.example", true, "ai-below"],
      ["anna@newclient.example", false, "ai-below"],
      ["bob@newclient.example", false, "ai-below"],
    ]);
    // The second real message of the address that passed puts it on the white list.
    h.mail.put(INBOX1, { author: "Anna <anna@newclient.example>", date: arrived(h), headers: deliveredBy("newclient.example") });
    h.mail.put(INBOX1, { author: "carl@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual(["address all anna@newclient.example"]);
    expect(h.log().slice(-2).map((entry) => [entry.sender, entry.reason])).toEqual([
      ["anna@newclient.example", "ai-below-trusted"],
      ["carl@newclient.example", "ai-below"],
    ]);
    // When the entry is stored, the index of passed senders must still hold the address: otherwise nobody is trusted.
    const later = { ...(h.log().at(-1) as LogEntry), sender: "dan@vendor.example", reason: "ai-below-trusted" };
    expect(trustOnPass(later, h.state)).toBeNull();
    expect(later.reason).toBe("ai-below");
    const again = { ...(h.log().at(-1) as LogEntry), sender: "carl@newclient.example", reason: "ai-below-trusted" };
    expect(trustOnPass(again, h.state)).toMatchObject({ list: "white", kind: "address", value: "carl@newclient.example", source: "ai" });
  });

  it("counts as the first pass only a passed message that met the same checks as the second", async () => {
    const h = await trusting();
    // Passed messages that were not verified, not direct, carried for others, without their text or observed: none
    // counts as the first pass, though each of them is in the index of senders whose mail passed.
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=none; dmarc=none`] } });
    h.mail.put(INBOX1, { author: "bob@vendor.example", date: arrived(h), headers: { ...deliveredBy("vendor.example"), "list-id": ["<news.vendor.example>"] } });
    h.mail.put(INBOX1, { author: "carl@supplier.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=supplier.example; dmarc=fail header.from=supplier.example`], received: [hop("supplier.example")] } });
    await h.engine.tick();
    h.state.settings.observation = true;
    h.mail.put(INBOX1, { author: "dora@agency.example", date: arrived(h), headers: deliveredBy("agency.example") });
    await h.engine.tick();
    h.state.settings.observation = false;
    for (const sender of ["anna@newclient.example", "bob@vendor.example", "dora@agency.example"]) {
      expect(h.state.passed.has({ kind: "address", value: sender })).toBe(true);
      expect(h.state.trustPasses.has({ kind: "address", value: sender })).toBe(false);
    }
    expect(h.log().some((entry) => entry.verifiedPass === true)).toBe(false);
    // Their next message, direct and verified, is the first pass that counts: it trusts nobody.
    for (const [sender, domain] of [["anna@newclient.example", "newclient.example"], ["bob@vendor.example", "vendor.example"], ["dora@agency.example", "agency.example"]] as const) {
      h.mail.put(INBOX1, { author: sender, date: arrived(h), headers: deliveredBy(domain) });
    }
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual([]);
    expect(h.log().slice(-3).map((entry) => [entry.reason, entry.verifiedPass])).toEqual([
      ["ai-below", true],
      ["ai-below", true],
      ["ai-below", true],
    ]);
    expect(JSON.stringify(h.store.data.trustPasses)).not.toContain("newclient");
    // The record is stored under its own key with the decisions, so that a restart keeps it.
    expect((await reload(h.store)).trustPasses.has({ kind: "address", value: "anna@newclient.example" })).toBe(true);
    // The second one that counts trusts the address.
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: deliveredBy("newclient.example") });
    await h.engine.tick();
    expect(whiteBy(h, "ai")).toEqual(["address all anna@newclient.example"]);
    // Forgetting the senders whose mail passed forgets these passes too.
    await h.state.clearLog({ passed: true });
    expect(h.state.trustPasses.has({ kind: "address", value: "bob@vendor.example" })).toBe(false);
    expect((await reload(h.store)).trustPasses.has({ kind: "address", value: "bob@vendor.example" })).toBe(false);
  });
});

describe("the user's own address", () => {
  it("is never put on the black list by an AI verdict, also while its identity entry is gone, and leaves the black list at the next check", async () => {
    const h = await ready();
    h.ai.replies["*"] = 0.97;
    await h.engine.tick();
    // The identity entry was removed by hand, and a message forged in the user's name arrives before the next check.
    h.state.entries.delete(entryKey("domain", "mycompany.example", "all"));
    const forged = h.mail.put(INBOX1, { author: "me@mycompany.example", date: arrived(h), headers: verifiedBy("mycompany.example") });
    await h.engine.handleNewMail(INBOX1, (async function* () {
      yield [forged];
    })());
    expect(h.mail.ids(JUNK1)).toEqual([forged.id]);
    expect(blackEntries(h)).toEqual([]);
    expect(h.log().at(-1)).toMatchObject({ outcome: "spam", reason: "ai-above", detail: "" });
    // A black entry for it from before, in any scope, goes at the next check.
    h.state.addEntry({ list: "black", kind: "address", value: "me@mycompany.example", scope: "account1", source: "manual" }, 1);
    h.state.addEntry({ list: "black", kind: "address", value: "me@gmail.com", scope: "all", source: "ai" }, 1);
    await h.engine.tick();
    expect(blackEntries(h)).toEqual([]);
    expect(h.state.entries.get(entryKey("address", "me@gmail.com", "all"))).toMatchObject({ list: "white", source: "identity" });
    expect(h.state.entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({ list: "white", source: "identity" });
  });
});
