import { describe, expect, it } from "vitest";
import { AccessPointError } from "../../src/core/chain";
import { repliedIds } from "../../src/core/decision";
import { withAccountAi } from "../../src/core/folders";
import { entryKey } from "../../src/core/lists";
import { BODY_LIMIT, MAX_BODY_MESSAGE_SIZE } from "../../src/core/payload";
import { KEY_ENTRIES } from "../../src/core/keys";
import { ReadTimedOut } from "../../src/core/ports";
import type { MimePart } from "../../src/core/ports";
import type { Entry } from "../../src/core/types";
import { accessPoint, harness, HOUR, INBOX1, INBOX2, JUNK1, lastTry, quota, SCREEN1, transient, triesBeforeLast } from "../helpers/harness";
import { UNREADABLE_WAITS_MS } from "../../src/core/recent";
import type { Harness } from "../helpers/harness";

/** A harness with protection on and one message in the Work inbox, dated after protection was switched on. */
async function protectedHarness(): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  return h;
}

function arrived(h: Harness): number {
  return h.clock.now - 10 * 60 * 1000;
}

/** The server that writes the Authentication-Results headers of the accounts. */
const SERVER = "mx.mycompany.example";

/** The account's server is known, as after a few messages: its headers are read from now on. */
async function learnServer(h: Harness, accountId = "account1"): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    // Agreeing samples of clients at five domains on five days, as the memory needs them.
    await h.state.authServ.record(accountId, { id: SERVER, count: 1, domain: `client${index}.example`, time: index * 24 * 60 * 60 * 1000 });
  }
}

/** Headers in which the account's server verified the domain of the sender. */
function verifiedBy(domain: string): Record<string, string[]> {
  return { "authentication-results": [`${SERVER}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`] };
}

describe("decision for one message", () => {
  it("leaves a white list match where it is, without AI", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const msg = h.mail.put(INBOX1, { author: "Anna <anna@customer.example>", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()).toMatchObject([
      { outcome: "trusted", action: "none", reason: "white-domain", detail: "customer.example [all]", sender: "anna@customer.example", account: "Work", observed: false, test: false },
    ]);
  });

  it("moves a black list match to the account's Junk folder", async () => {
    const h = await protectedHarness();
    h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([]);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.log()).toMatchObject([{ outcome: "blocked", action: "junk", reason: "black-address" }]);
  });

  it("blacklists the sender's address and moves the message when the score is above the cutoff, and the domain once an AI verdict listed another address of it", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.93;
    await learnServer(h);
    // DMARC names the very host of the From, and the signature the registrable domain, as servers write them.
    const company = h.mail.put(INBOX1, { author: "Mike <mike@mail.outreach.example>", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=outreach.example; dmarc=pass header.from=mail.outreach.example`] } });
    const personal = h.mail.put(INBOX1, { author: "spammer@gmail.com", date: arrived(h), headers: verifiedBy("gmail.com") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1).sort()).toEqual([company.id, personal.id].sort());
    // One verdict on one message lists the address, even where the whole domain could be listed.
    expect(h.state.entries.get(entryKey("address", "mike@mail.outreach.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
    expect(h.state.entries.get(entryKey("address", "spammer@gmail.com", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", score: 0.93, accessPoint: "Primary", reason: "ai-above", detail: "mike@mail.outreach.example [all]" });
    // A verdict on another address of the domain lists the domain; at a public provider it stays the address.
    h.mail.put(INBOX1, { author: "anna@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
    h.mail.put(INBOX1, { author: "other@gmail.com", date: arrived(h), headers: verifiedBy("gmail.com") });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "outreach.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.state.entries.get(entryKey("address", "other@gmail.com", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.log().slice(2).map((entry) => entry.detail)).toEqual(["outreach.example [all]", "other@gmail.com [all]"]);
  });

  it("never blocks the whole domain on SPF of the parent domain without a DMARC result, when only a subdomain signed", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.95;
    await learnServer(h);
    const subdomainSigned = { "authentication-results": [`${SERVER}; spf=pass smtp.mailfrom=bounce@supplier.example; dkim=pass header.d=news.supplier.example`] };
    h.mail.put(INBOX1, { author: "offers@news.supplier.example", date: arrived(h), headers: subdomainSigned });
    h.mail.put(INBOX1, { author: "deals@news.supplier.example", date: arrived(h), headers: subdomainSigned });
    await h.engine.tick();
    // Each address is listed, the domain never: the signature established only the subdomain.
    expect(h.log().map((entry) => entry.detail)).toEqual(["offers@news.supplier.example [all]", "deals@news.supplier.example [all]"]);
    expect(h.state.entries.has(entryKey("domain", "supplier.example", "all"))).toBe(false);
    // A signature of the domain itself establishes it.
    h.mail.put(INBOX1, { author: "sales@news.supplier.example", date: arrived(h), headers: { "authentication-results": [`${SERVER}; dkim=pass header.d=supplier.example`] } });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("domain", "supplier.example", "all"))).toMatchObject({ list: "black", source: "ai" });
  });

  it("moves spam from a sender the receiving server could not verify, but puts nobody on the black list", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.97;
    await learnServer(h);
    const forged = "mx.mycompany.example; spf=fail smtp.mailfrom=attacker.example; dkim=none; dmarc=fail header.from=supplier.example";
    const msg = h.mail.put(INBOX1, { author: "invoices@supplier.example", date: arrived(h), headers: { "authentication-results": [forged] } });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.state.entries.has(entryKey("domain", "supplier.example", "all"))).toBe(false);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", score: 0.97, reason: "ai-unverified", detail: "spf=fail smtp.mailfrom=attacker.example, dkim=none, dmarc=fail header.from=supplier.example" });
  });

  it("blacklists a sender the receiving server verified, but nobody for a message without its header", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.97;
    await learnServer(h);
    const verified = "mx.mycompany.example; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example";
    h.mail.put(INBOX1, { author: "mike@outreach.example", date: arrived(h), headers: { "authentication-results": [verified] } });
    h.mail.put(INBOX1, { author: "anna@leadgen.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("address", "mike@outreach.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    expect(h.state.entries.has(entryKey("domain", "leadgen.example", "all"))).toBe(false);
    expect(h.mail.ids(JUNK1)).toHaveLength(2);
    expect(h.log().map((entry) => entry.reason)).toEqual(["ai-above", "ai-no-header"]);
  });

  it("writes the black list entry before the move", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.99;
    await learnServer(h);
    h.mail.put(INBOX1, { author: "mike@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
    let storedAtMove: Entry[] = [];
    const move = h.mail.move.bind(h.mail);
    h.mail.move = async (ids, target) => {
      storedAtMove = structuredClone((h.store.data[KEY_ENTRIES] ?? []) as Entry[]);
      await move(ids, target);
    };
    await h.engine.tick();
    expect(storedAtMove.some((entry) => entry.value === "mike@outreach.example" && entry.list === "black")).toBe(true);
  });

  it("leaves a message at or below the cutoff and remembers nothing about the sender", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.85;
    const first = h.mail.put(INBOX1, { author: "new@prospect.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([first.id]);
    expect(h.state.entries.has(entryKey("domain", "prospect.example", "all"))).toBe(false);
    expect(h.log()).toMatchObject([{ outcome: "passed", action: "none", score: 0.85, reason: "ai-below" }]);

    h.mail.put(INBOX1, { author: "new@prospect.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
  });

  it("uses the edited cutoff", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.cutoff = 0.5;
    h.ai.replies["*"] = 0.51;
    h.mail.put(INBOX1, { author: "x@y.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.log()[0]?.outcome).toBe("spam");
  });

  it("scopes AI entries to the account when new entries are per account", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.state.settings.newEntryScope = "account";
    h.ai.replies["*"] = 1;
    await learnServer(h, "account2");
    h.mail.put(INBOX2, { author: "x@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
    await h.engine.tick();
    expect(h.state.entries.get(entryKey("address", "x@outreach.example", "account2"))?.list).toBe("black");
    expect(h.state.entries.has(entryKey("address", "x@outreach.example", "all"))).toBe(false);
  });

  it("sends the AI only the documented payload, with addresses and never names", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.mail.put(INBOX1, {
      author: "Mike Growth <Mike@Outreach.example>",
      recipients: ["Me Myself <Me@MyCompany.example>", "\"Nowak, Anna\" <anna@mycompany.example>"],
      ccList: ["hidden@mycompany.example"],
      subject: "Quick question",
      date: arrived(h),
      headers: { "reply-to": ["Sales Team <sales@outreach.example>, Mike <mike@outreach.example>"], "x-secret": ["never sent"] },
      body: "We sell SEO.",
    });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.ai.calls[0]?.prompt).toBe(h.state.settings.prompt);
    expect(h.ai.calls[0]?.payload).toBe(
      [
        "From: mike@outreach.example",
        "Reply-To: sales@outreach.example, mike@outreach.example",
        "To: me@mycompany.example, anna@mycompany.example",
        "Subject: Quick question",
        `Date: ${new Date(arrived(h)).toISOString()}`,
        "",
        "We sell SEO.",
      ].join("\n"),
    );
  });

  it("scores a message over 5 MB from its headers at once: a spam verdict moves it and lists nobody, a passed one trusts nobody", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    await learnServer(h);
    h.ai.replies["*"] = 0.97;
    const large = MAX_BODY_MESSAGE_SIZE + 1;
    const part = (contentType: string, extra: Partial<MimePart> = {}): MimePart => ({ contentType, parts: [], ...extra });
    const big = h.mail.put(INBOX1, { author: "a@big.example", date: arrived(h), size: large, body: "huge", headers: verifiedBy("big.example") });
    // With an encrypted part the text outside it is read, to tell that not all of it is encrypted, and is left out too.
    const sealed = h.mail.put(INBOX1, { author: "b@sealed.example", date: arrived(h), size: large, headers: verifiedBy("sealed.example"), structure: part("multipart/mixed; boundary=a", { parts: [part("text/plain", { body: "Hi" }), part("application/pgp-encrypted")] }) });
    // The same verdict on a smaller message lists its sender.
    const small = h.mail.put(INBOX1, { author: "c@small.example", date: arrived(h), headers: verifiedBy("small.example") });
    await h.engine.tick();
    expect(h.mail.bodyReads).toBe(1);
    expect(h.ai.calls.map((call) => call.payload.endsWith("\n\n"))).toEqual([true, true, false]);
    expect(h.log().map((entry) => [entry.sender, entry.outcome, entry.action, entry.reason, entry.detail])).toEqual([
      ["a@big.example", "spam", "junk", "ai-too-large", ""],
      ["b@sealed.example", "spam", "junk", "ai-too-large", ""],
      ["c@small.example", "spam", "junk", "ai-above", "c@small.example [all]"],
    ]);
    expect(h.mail.ids(JUNK1)).toEqual([big.id, sealed.id, small.id]);
    expect([...h.state.entries.values()].filter((entry) => entry.source === "ai").map((entry) => entry.value)).toEqual(["c@small.example"]);

    // A verified sender whose large message passed is not trusted, also with the switch on and after an earlier message
    // of it passed; one of a smaller message is.
    (h.state.settings as unknown as Record<string, unknown>).trustPassedSenders = true;
    h.ai.replies["*"] = 0.1;
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), headers: verifiedBy("newclient.example") });
    h.mail.put(INBOX1, { author: "bob@otherclient.example", date: arrived(h), headers: verifiedBy("otherclient.example") });
    await h.engine.tick();
    h.mail.put(INBOX1, { author: "anna@newclient.example", date: arrived(h), size: large, headers: verifiedBy("newclient.example") });
    h.mail.put(INBOX1, { author: "bob@otherclient.example", date: arrived(h), headers: verifiedBy("otherclient.example") });
    await h.engine.tick();
    expect(h.log().slice(-4).map((entry) => [entry.sender, entry.outcome, entry.reason])).toEqual([
      ["anna@newclient.example", "passed", "ai-below"],
      ["bob@otherclient.example", "passed", "ai-below"],
      ["anna@newclient.example", "passed", "ai-below"],
      ["bob@otherclient.example", "passed", "ai-below-trusted"],
    ]);
    expect(h.state.entries.has(entryKey("address", "anna@newclient.example", "all"))).toBe(false);
    // A test of selected messages still scores such a message from its headers.
    expect(await h.engine.scoreSelected([big])).toEqual({ scored: 1, failed: 0 });
  });

  for (const [what, failure] of [
    ["a read error", () => new Error("body unavailable")],
    ["a read that does not come in time", () => new ReadTimedOut("Timed out reading the text of the message")],
  ] as const) {
    it(`waits on ${what} of the text, and at its last try scores the message without it and lists nobody`, async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      await learnServer(h);
      h.ai.replies["*"] = 0.97;
      const read = h.mail.bodyText.bind(h.mail);
      let failing = true;
      h.mail.bodyText = async (id) => {
        if (failing) {
          throw failure();
        }
        return read(id);
      };
      const waiting = h.mail.put(INBOX1, { author: "a@stalled.example", date: arrived(h), headers: verifiedBy("stalled.example") });
      await h.engine.tick();
      // Not scored from its headers alone yet: it waits for the next check, neither sent nor moved nor logged.
      expect(h.ai.calls).toHaveLength(0);
      expect(h.log()).toEqual([]);
      failing = false;
      // Tried again once its wait is over.
      h.clock.now += UNREADABLE_WAITS_MS[0] ?? 0;
      await h.engine.tick();
      expect(h.ai.calls[0]?.payload.endsWith("Hello")).toBe(true);
      expect(h.state.entries.get(entryKey("address", "a@stalled.example", "all"))?.list).toBe("black");

      failing = true;
      const stuck = h.mail.put(INBOX1, { author: "b@stalled.example", date: arrived(h), headers: verifiedBy("stalled.example") });
      await triesBeforeLast(h);
      expect(h.ai.calls).toHaveLength(1);
      await lastTry(h);
      // At its last try it is scored from its headers: the verdict moves it, and nobody is put on the black list.
      expect(h.ai.calls).toHaveLength(2);
      expect(h.ai.calls[1]?.payload.endsWith("\n\n")).toBe(true);
      expect(h.log().filter((entry) => entry.sender === "b@stalled.example")).toMatchObject([{ outcome: "spam", reason: "ai-text-unread", action: "junk", detail: "" }]);
      expect(h.mail.ids(JUNK1)).toEqual([waiting.id, stuck.id]);
      expect(h.state.entries.has(entryKey("address", "b@stalled.example", "all"))).toBe(false);
      expect(h.state.entries.has(entryKey("domain", "stalled.example", "all"))).toBe(false);
    });
  }

  it("counts a message whose text cannot be read as not scored in a test", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.mail.failBody = true;
    const msg = h.mail.put(INBOX1, { author: "a@broken.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([msg])).toEqual({ scored: 0, failed: 1 });
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()[0]).toMatchObject({ test: true, reason: "unreadable" });
  });

  it("truncates the body to 20,000 characters", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.mail.put(INBOX1, { author: "a@long.example", date: arrived(h), body: "x".repeat(BODY_LIMIT * 2) });
    await h.engine.tick();
    const body = h.ai.calls[0]?.payload.split("\n\n")[1] ?? "";
    expect(body).toHaveLength(BODY_LIMIT);
  });

  describe("no AI verdict", () => {
    it("leaves the message in place by default when no access point is enabled", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint({ enabled: false })];
      const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.ai.calls).toHaveLength(0);
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "no-ai" }]);
    });

    it("applies the setting when all access points fail", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
      h.ai.replies = { a: transient(), b: quota() };
      h.state.settings.noVerdictAction = "junk";
      const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
      expect([...h.state.entries.values()].filter((entry) => entry.list === "black")).toEqual([]);
      expect(h.log()).toMatchObject([
        { outcome: "no-verdict", action: "junk", reason: "ai-failed", detail: "A: HTTP 500; B: HTTP 429", score: null },
      ]);
    });

    it("sends a message whose answer was cut off to no other service, and applies the setting with a reason of its own", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
      // Cut off with the mail; the built-in sample is answered, so the service stays in use.
      h.ai.replies = {
        a: (_point, payload) => {
          if (payload.includes("x@unknown.example")) {
            throw new AccessPointError("cut-off", "the answer was cut off");
          }
          return 0.9;
        },
        b: 0.1,
      };
      h.state.settings.noVerdictAction = "junk";
      const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.ai.calls.map((call) => call.point)).toEqual(["a", "a"]);
      expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "junk", reason: "ai-cut-off", detail: "A: the answer was cut off", score: null }]);
      expect(h.state.accessPoints[0]).toMatchObject({ needsAttention: false, lastError: "the answer was cut off" });
    });

    it("asks no AI service about an account the user keeps away from them, and reads nothing more of its mail", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.state.settings.noVerdictAction = "junk";
      h.state.settings.accountSwitches = withAccountAi(h.state.settings.accountSwitches, "account1", false);
      h.state.addEntry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "all", source: "manual" }, 1);
      const stranger = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      const blocked = h.mail.put(INBOX1, { author: "cold@outreach.example", date: arrived(h) });
      const other = h.mail.put(INBOX2, { author: "y@unknown.example", date: arrived(h) });
      await h.engine.tick();
      // The lists still work there, and the other account still asks.
      expect(h.ai.calls).toHaveLength(1);
      expect(h.mail.ids(JUNK1)).toEqual([stranger.id, blocked.id]);
      expect(h.mail.ids(INBOX2)).toEqual([other.id]);
      expect(h.log()).toMatchObject([
        { sender: "x@unknown.example", outcome: "no-verdict", action: "junk", reason: "ai-off-account" },
        { sender: "cold@outreach.example", outcome: "blocked", action: "junk" },
        { sender: "y@unknown.example", outcome: "passed" },
      ]);
      // The tick reads the headers of each message once to tell when it arrived; for the account kept away nothing more is read.
      expect(h.mail.bodyReads).toBe(1);
    });

    it("reads nothing when every enabled access point cools down or needs attention", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [
        accessPoint({ id: "a", cooldownUntil: h.clock.now + HOUR }),
        accessPoint({ id: "b", needsAttention: true }),
        accessPoint({ id: "c", enabled: false }),
      ];
      h.state.settings.noVerdictAction = "junk";
      const msg = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      await h.engine.tick();
      // The tick reads the headers once to tell when the message arrived; before the move the decision reads only
      // the structure, so that encrypted mail stays where it is.
      expect(h.mail.bodyReads).toBe(0);
      expect(h.mail.headerReads).toBe(1);
      expect(h.ai.calls).toHaveLength(0);
      expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "junk", reason: "ai-failed", detail: "" }]);
    });

    it("moves to the screening folder of the account", async () => {
      const h = await protectedHarness();
      h.mail.addFolder(SCREEN1);
      h.state.settings.screeningFolders = [SCREEN1];
      h.state.settings.noVerdictAction = "screening";
      const work = h.mail.put(INBOX1, { author: "x@unknown.example", date: arrived(h) });
      const priv = h.mail.put(INBOX2, { author: "y@unknown.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(SCREEN1)).toEqual([work.id]);
      expect(h.mail.ids(INBOX2)).toEqual([priv.id]);
      expect(h.log()).toMatchObject([
        { outcome: "no-verdict", action: "screening", reason: "no-ai" },
        { outcome: "no-verdict", action: "none", reason: "no-screening-folder" },
      ]);
    });
  });

  describe("observation mode", () => {
    it("computes and logs but moves nothing and writes no AI entry", async () => {
      const h = await protectedHarness();
      h.state.settings.observation = true;
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = 0.99;
      h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
      await learnServer(h);
      const blocked = h.mail.put(INBOX1, { author: "a@blocked.example", date: arrived(h) });
      const spam = h.mail.put(INBOX1, { author: "b@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([blocked.id, spam.id]);
      expect(h.mail.moves).toHaveLength(0);
      expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
      expect(h.log()).toMatchObject([
        { outcome: "blocked", action: "junk", observed: true },
        { outcome: "spam", action: "junk", observed: true, score: 0.99, detail: "b@outreach.example [all]" },
      ]);
    });

    it("records observed messages as processed so they are not scored twice", async () => {
      const h = await protectedHarness();
      h.state.settings.observation = true;
      h.state.accessPoints = [accessPoint()];
      h.mail.put(INBOX1, { author: "b@outreach.example", date: arrived(h) });
      await h.engine.tick();
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(1);
      expect(h.log()).toHaveLength(1);
    });
  });

  describe("failures leave mail where it is", () => {
    it("logs a failed move and does not retry it", async () => {
      const h = await protectedHarness();
      h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
      const msg = h.mail.put(INBOX1, { author: "a@blocked.example", date: arrived(h) });
      h.mail.failMoves = true;
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([
        { outcome: "blocked", action: "none", reason: "move-failed", detail: "blocked.example [all]; move refused" },
      ]);
      h.mail.failMoves = false;
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()).toHaveLength(1);
    });

    it("keeps the AI entry when the move after it fails", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = 0.95;
      h.mail.failMoves = true;
      await learnServer(h);
      h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
      await h.engine.tick();
      expect(h.state.entries.get(entryKey("address", "a@outreach.example", "all"))?.list).toBe("black");
      expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "none", reason: "move-failed" });
    });

    it("logs an account without a Junk folder", async () => {
      const h = await protectedHarness();
      h.mail.removeFolder(JUNK1);
      h.state.addEntry({ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual" }, 1);
      const msg = h.mail.put(INBOX1, { author: "a@blocked.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([{ outcome: "blocked", action: "none", reason: "no-junk-folder" }]);
    });

    it("scores a message whose sender cannot be parsed, like mail from any unknown sender", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = 0.93;
      const msg = h.mail.put(INBOX1, { author: "undisclosed sender", date: arrived(h) });
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(1);
      expect(h.mail.ids(INBOX1)).toEqual([]);
      expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
      // There is no address, so nothing goes on the black list.
      expect([...h.state.entries.values()].filter((entry) => entry.source === "ai")).toEqual([]);
      expect(h.log()).toMatchObject([{ outcome: "spam", action: "junk", reason: "ai-above", detail: "", sender: "", via: "", score: 0.93 }]);
    });

    it("lets a message whose sender cannot be parsed pass when its score is not above the cutoff", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = 0.1;
      const msg = h.mail.put(INBOX1, { author: "undisclosed sender", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([{ outcome: "passed", action: "none", reason: "ai-below", sender: "" }]);
    });

    it("handles a message whose sender cannot be parsed by the setting for mail without a verdict when no AI service is on", async () => {
      const h = await protectedHarness();
      const msg = h.mail.put(INBOX1, { author: "undisclosed sender", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "no-ai", sender: "" }]);
    });
  });

  it("lets a list entry added during scoring outrank the AI verdict", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = () => {
      h.state.addEntry({ list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 5);
      return 0.99;
    };
    const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.state.entries.get(entryKey("domain", "outreach.example", "all"))).toMatchObject({ list: "white", source: "manual" });
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", action: "none", reason: "white-domain", score: 0.99 });
  });

  describe("lists and settings that change while the message is decided", () => {
    const trust = (h: Harness): void => {
      h.state.addEntry({ list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 5);
    };

    it("sends nothing to the AI when the sender is trusted while the body is read", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      const read = h.mail.bodyText.bind(h.mail);
      h.mail.bodyText = async (id) => {
        trust(h);
        return read(id);
      };
      const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(0);
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()[0]).toMatchObject({ outcome: "trusted", reason: "white-domain", score: null });
    });

    it("asks no further access point once the sender is trusted", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
      h.ai.replies = {
        a: () => {
          trust(h);
          throw transient();
        },
        b: 0.99,
      };
      h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.ai.calls.map((call) => call.point)).toEqual(["a"]);
      expect(h.log()[0]).toMatchObject({ outcome: "trusted", action: "none" });
    });

    it("lets a sender trusted while every access point failed outrank the no AI verdict setting", async () => {
      const h = await protectedHarness();
      h.state.settings.noVerdictAction = "junk";
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = () => {
        trust(h);
        throw transient();
      };
      const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()[0]).toMatchObject({ outcome: "trusted", action: "none" });
    });

    it("moves nothing and writes no AI entry when observation mode is switched on during scoring", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = () => {
        // The settings page replaces the settings object, as updateSettings does.
        h.state.settings = { ...h.state.settings, observation: true };
        return 0.99;
      };
      const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
      expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", observed: true });
    });

    it("moves nothing, lists nothing and leaves the message for the next check when protection is paused during scoring", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      await learnServer(h);
      h.ai.replies["*"] = () => {
        h.state.settings.protection = false;
        return 0.99;
      };
      const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h), headers: verifiedBy("outreach.example") });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
      // The decision was not made: the message is not recorded as processed. Its mail went to the service, and one
      // entry says so and decides nothing.
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "undecided", score: null, accessPoint: "", sentTo: ["Primary"], sentToIds: ["ap1"] }]);
      h.state.settings.protection = true;
      h.ai.replies["*"] = 0.2;
      await h.engine.tick();
      expect(h.log()).toMatchObject([{ reason: "undecided" }, { outcome: "passed" }]);
    });

    it("uses the cutoff that is set when the score arrives", async () => {
      const h = await protectedHarness();
      h.state.accessPoints = [accessPoint()];
      h.ai.replies["*"] = () => {
        h.state.settings = { ...h.state.settings, cutoff: 0.99 };
        return 0.95;
      };
      const msg = h.mail.put(INBOX1, { author: "a@outreach.example", date: arrived(h) });
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
      expect(h.log()[0]).toMatchObject({ outcome: "passed", score: 0.95 });
    });
  });
});

describe("forwarded mail", () => {
  const FORWARDER = "office@partner.example";

  async function forwardHarness(): Promise<Harness> {
    const h = await protectedHarness();
    h.state.settings.forwardingMailboxes = [FORWARDER];
    h.state.refreshDerived();
    // The forwarding mailbox itself is trusted: the user writes to it.
    h.state.addEntry({ list: "white", kind: "domain", value: "partner.example", scope: "all", source: "sent" }, 1);
    h.state.accessPoints = [accessPoint()];
    return h;
  }

  it("treats transparent forwards like direct mail, without configuration", async () => {
    const h = await protectedHarness();
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.97;
    await learnServer(h);
    const msg = h.mail.put(INBOX1, { author: "cold@outreach.example", recipients: ["alias@partner.example"], date: arrived(h), headers: verifiedBy("outreach.example") });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.state.entries.get(entryKey("address", "cold@outreach.example", "all"))?.list).toBe("black");
  });

  it("judges a wrapped forward by its original sender, not by the trusted forwarder, and never lists that sender", async () => {
    const h = await forwardHarness();
    h.ai.replies["*"] = 0.96;
    const msg = h.mail.put(INBOX1, {
      author: `Office <${FORWARDER}>`,
      date: arrived(h),
      headers: { "x-original-from": ["Cold <cold@outreach.example>"] },
    });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.ai.calls[0]?.payload.startsWith("From: cold@outreach.example\n")).toBe(true);
    // The Authentication-Results describe the forwarding mailbox: the original sender cannot be verified.
    expect(h.state.entries.has(entryKey("domain", "outreach.example", "all"))).toBe(false);
    expect(h.state.entries.get(entryKey("domain", "partner.example", "all"))?.list).toBe("white");
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", reason: "ai-forward", sender: "cold@outreach.example", via: FORWARDER });
  });

  it("lets a wrapped forward from a whitelisted original sender pass without AI", async () => {
    const h = await forwardHarness();
    h.state.addEntry({ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent" }, 1);
    const msg = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), attachedFrom: "Anna <anna@customer.example>" });
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([msg.id]);
    expect(h.ai.calls).toHaveLength(0);
    expect(h.log()[0]).toMatchObject({ outcome: "trusted", sender: "anna@customer.example", via: FORWARDER });
  });

  it("blocks a wrapped forward from a blacklisted original sender found in the body", async () => {
    const h = await forwardHarness();
    h.state.addEntry({ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "manual" }, 1);
    const msg = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "FYI\n\n---------- Wiadomość przekazana dalej ---------\nOd: Cold <cold@outreach.example>\nTemat: Oferta" });
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect(h.ai.calls).toHaveLength(0);
  });

  it("scores a wrapped forward with an unknown original sender and never blacklists the forwarder", async () => {
    const h = await forwardHarness();
    h.ai.replies["*"] = 0.99;
    const msg = h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "Buy our SEO services" });
    await h.engine.tick();
    expect(h.ai.calls[0]?.payload.startsWith(`From: ${FORWARDER}\n`)).toBe(true);
    expect(h.mail.ids(JUNK1)).toEqual([msg.id]);
    expect([...h.state.entries.values()].filter((entry) => entry.list === "black")).toEqual([]);
    expect(h.log()[0]).toMatchObject({ outcome: "spam", action: "junk", sender: "", via: FORWARDER, detail: "" });
  });

  it("does not pass on the forwarder's reputation when the original sender is unknown", async () => {
    const h = await forwardHarness();
    h.ai.replies["*"] = 0.1;
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "Hello" });
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(1);
    expect(h.log()[0]).toMatchObject({ outcome: "passed", reason: "ai-below" });
  });

  it("reads headers and body once per message", async () => {
    const h = await forwardHarness();
    h.mail.put(INBOX1, { author: FORWARDER, date: arrived(h), body: "No forwarded header" });
    await h.engine.tick();
    expect(h.mail.headerReads).toBe(1);
    expect(h.mail.bodyReads).toBe(1);
    expect(h.mail.forwardReads).toBe(1);
  });
});

describe("the ids a reply names", () => {
  it("reads In-Reply-To from its start and the newest References from the end of all its values, ids as long as a line may be", () => {
    const long = `${"a".repeat(988)}@x.example`;
    expect(repliedIds({ "in-reply-to": [`Your message <parent@x.example> of Monday`], references: ["<a@x.example> <b@x.example>", `<${long}>`] })).toEqual(["parent@x.example", long, "b@x.example", "a@x.example"]);
    // Whitespace or a bracket inside, and an id longer than a line, are no ids; the rest is read around them.
    expect(repliedIds({ references: [`<ok@x.example> <a b@x.example> <c<d@x.example> <${"e".repeat(999)}@x.example>`] })).toEqual(["d@x.example", "ok@x.example"]);
    // At most In-Reply-To and the newest 30 References, the newest first, each once.
    const many = Array.from({ length: 40 }, (_, index) => `<r${index}@x.example>`).join(" ");
    const ids = repliedIds({ "in-reply-to": ["<r39@x.example>"], references: [many] });
    expect(ids).toHaveLength(30);
    expect(ids.slice(0, 3)).toEqual(["r39@x.example", "r38@x.example", "r37@x.example"]);
    expect(ids.at(-1)).toBe("r10@x.example");
  });
});
