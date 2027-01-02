// Nothing of a message goes to an AI service while another add-on of the owner excludes an address in it, or is
// installed and does not say (docs/together.md): for new mail, for a later check, and for a test by hand.

import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/core/lists";
import { validateLogEntry } from "../../src/core/log";
import { fittingAction, secondAction } from "../../src/core/logAction";
import { PLACES_LIMIT } from "../../src/core/mentioned";
import { MAX_BODY_MESSAGE_SIZE } from "../../src/core/payload";
import { UNREAD_MS } from "../../src/core/recent";
import { offersReport, senderReport } from "../../src/core/senderReport";
import type { LogEntry } from "../../src/core/types";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, lastTry, SCREEN1, sendThrough, transient, triesBeforeLast } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;

/** The names of the services that got the mail, each asked right before its request, as the AI layer does it. */
let went: string[] = [];

async function ready(): Promise<Harness> {
  const h = await harness();
  went = [];
  h.ai.score = async (point, _prompt, _payload, guard) => {
    await sendThrough(guard);
    went.push(point.name);
    return 0.2;
  };
  h.others.there = true;
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint({ id: "a", name: "A" }), accessPoint({ id: "b", name: "B" })];
  return h;
}
const arrived = (h: Harness): number => h.clock.now + MINUTE;
async function check(h: Harness): Promise<void> {
  h.clock.now += 5 * MINUTE;
  await h.engine.tick();
}
const TEXT = (body: string) => ({ contentType: "text/plain", body, parts: [] });
const EML = { contentType: "message/rfc822", parts: [] };
const EXCLUDED = { is: "excluded", by: "AI Translator", entry: "client.example" } as const;
const SILENT = { is: "silent", by: "AI Responder" } as const;

describe("mail of an excluded company or person", () => {
  it("is asked about with every address in the text and the headers, right before each request", async () => {
    const h = await ready();
    h.mail.put(INBOX1, {
      author: "Eve <eve@stranger.example>",
      recipients: ["me@mycompany.example", "Ola <ola@colleague.example>"],
      ccList: ["cc@colleague.example"],
      subject: "FW: jan@subject.example",
      date: arrived(h),
      headers: { "reply-to": ["answer@reply.example"], "x-original-from": ["first@origin.example"], "list-unsubscribe": ["<mailto:1@list.example?subject=off>"] },
      body: "On Monday anna@client.example wrote:\n> see https://shop.example/?to=piotr%40linked.example",
    });
    await check(h);
    expect(went).toEqual(["A"]);
    const [question] = h.others.asked;
    expect(h.others.asked).toHaveLength(1);
    expect(question?.accountId).toBe("account1");
    expect(question?.addresses[0]).toBe("eve@stranger.example");
    expect(question?.addresses).toEqual(
      expect.arrayContaining([
        "me@mycompany.example",
        "ola@colleague.example",
        "cc@colleague.example",
        "jan@subject.example",
        "answer@reply.example",
        "first@origin.example",
        "1@list.example",
        "anna@client.example",
        "piotr@linked.example",
      ]),
    );
  });

  it("names an address also when it stands beyond the part of the text that is sent", async () => {
    const h = await ready();
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), body: `${"word ".repeat(6000)} anna@client.example` });
    await check(h);
    expect(h.others.asked[0]?.addresses).toContain("anna@client.example");
  });

  it("is found by an address that stands only in a link of the HTML, or in the plain part next to it", async () => {
    const h = await ready();
    const html = '<p>Hello, <a href="mailto:jan@link.example">Jan Kowalski</a> asks</p>';
    h.mail.put(INBOX1, {
      author: "eve@stranger.example",
      date: arrived(h),
      body: "Hello, Jan Kowalski asks",
      structure: { contentType: "multipart/alternative", parts: [{ contentType: "text/plain", body: "Write to ola@plain.example", parts: [] }, { contentType: "text/html", body: html, parts: [] }] },
    });
    await check(h);
    expect(h.others.asked[0]?.addresses).toEqual(expect.arrayContaining(["jan@link.example", "ola@plain.example"]));
    expect(h.others.asked[0]).not.toHaveProperty("partly");
  });

  it("is found in the text of a message larger than 5 MB, of which only the headers go", async () => {
    const h = await ready();
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), size: MAX_BODY_MESSAGE_SIZE + 1, body: "From: Jan <jan@client.example>" });
    await check(h);
    expect(went).toEqual(["A"]);
    expect(h.others.asked[0]?.addresses).toContain("jan@client.example");
    expect(h.others.asked[0]).not.toHaveProperty("partly");
  });

  describe("in an attached message", () => {
    const WITH = (body: string) => ({ contentType: "multipart/mixed", parts: [TEXT(body), EML] });
    /** A message, one attached to it, and one attached to that one, as Thunderbird gives them: each as its own message. */
    const forwarded = async (inner: object = {}, outer: object = {}) => {
      const h = await ready();
      const innermost = h.mail.put(JUNK1, { author: "ola@deep.example", date: 0, structure: TEXT("sent by jan@client.example"), headers: { to: ["b@deep.example"] } });
      const middle = h.mail.put(JUNK1, { author: "m@middle.example", date: 0, structure: WITH("Middle"), headers: { cc: ["cc@middle.example"], "reply-to": ["r@middle.example"] }, attached: [innermost.id], ...inner });
      h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), structure: WITH("See attached"), attached: [middle.id], ...outer });
      return h;
    };

    it("is found in its headers and its text, at any depth", async () => {
      const h = await forwarded();
      await check(h);
      expect(h.others.asked[0]?.addresses).toEqual(expect.arrayContaining(["cc@middle.example", "r@middle.example", "b@deep.example", "jan@client.example"]));
      expect(h.others.asked[0]?.partly).toBeUndefined();
    });

    it.each([
      ["cannot be read", { structure: "unreadable" }, {}],
      ["is not given", {}, { attached: [] }],
      ["is attached to one and not given", { attached: [] }, {}],
      ["holds an encrypted part", { structure: { contentType: "multipart/encrypted", parts: [] } }, {}],
    ])("is not known when one %s", async (_name, inner, outer) => {
      const h = await forwarded(inner, outer);
      await check(h);
      expect(h.others.asked[0]?.partly).toBe(true);
    });

    // As Thunderbird 153 does it: for a message with a report it lists no attachments at all, but reads each part.
    const REPORT = { contentType: "message/delivery-status", partName: "1.2", parts: [] };
    it("is found in a bounce, in the report and in the returned message, and a bounce goes when nobody in it is excluded", async () => {
      const h = await ready();
      const structure = { contentType: "multipart/report", parts: [TEXT("Delivery failed"), REPORT, { ...EML, partName: "1.3" }] };
      const sources = { "1.2": "Final-Recipient: rfc822; kto@unknown.example", "1.3": "From: me@mycompany.example\nTo: jan@client.example\n\nHello" };
      h.mail.put(INBOX1, { author: "daemon@stranger.example", date: arrived(h), structure, sources });
      await check(h);
      expect(h.others.asked[0]?.addresses).toEqual(expect.arrayContaining(["kto@unknown.example", "jan@client.example"]));
      expect(went).toEqual(["A"]);
    });

    it.each(["message/delivery-status", "message/disposition-notification", "message/external-body; access-type=url", "message/partial"])("ignores a part of the type %s that cannot be read", async (contentType) => {
      const h = await ready();
      h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), structure: { contentType: "multipart/mixed", parts: [TEXT("Buy now"), { contentType, partName: "1.2", parts: [] }] } });
      await check(h);
      expect(went).toEqual(["A"]);
    });

    it("is not known when there are more attached messages than are read, also when they hold themselves", async () => {
      const h = await ready();
      const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), structure: WITH("Loop") });
      message.attached = [message.id];
      await check(h);
      expect(h.others.asked[0]?.partly).toBe(true);
    });
  });

  it("is found by the forwarding mailbox and by every original author of a forward", async () => {
    const h = await ready();
    h.state.settings.forwardingMailboxes = ["collect@forward.example"];
    h.state.refreshDerived();
    h.mail.put(INBOX1, {
      author: "Collect <collect@forward.example>",
      subject: "Fwd: offer",
      date: arrived(h),
      attachedFrom: "First <first@origin.example>, Second <second@origin.example>",
      body: "see the attached message",
    });
    await check(h);
    expect(h.others.asked[0]?.addresses).toEqual(expect.arrayContaining(["collect@forward.example", "first@origin.example", "second@origin.example"]));
  });

  it("never goes to a service, is not retried, and the Log says whose entry it is", async () => {
    const h = await ready();
    h.others.answer = EXCLUDED;
    const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await check(h);
    await check(h);
    expect(went).toEqual([]);
    expect(h.others.asked).toHaveLength(1);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "excluded", detail: "client.example (AI Translator)" }]);
    expect(h.log()[0]).not.toHaveProperty("sentTo");
    expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    expect([...h.state.entries.values()].filter((entry) => entry.list === "black")).toEqual([]);
  });

  it.each(["junk", "screening"] as const)("stays where it is, also when mail without a verdict goes to %s: an exclusion never hides a client's mail", async (noVerdictAction) => {
    for (const services of ["on", "off", "held", "account"] as const) {
      const h = await ready();
      h.others.answer = EXCLUDED;
      h.state.settings.noVerdictAction = noVerdictAction;
      h.state.settings.screeningFolders = [SCREEN1];
      // Without a service to ask, nobody would have asked about the message.
      h.state.accessPoints = services === "off" ? [] : h.state.accessPoints.map((point) => ({ ...point, needsAttention: services === "held" }));
      h.state.settings.accountSwitches = services === "account" ? [{ accountId: "account1", on: true, at: 0, ai: false }] : [];
      const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
      await check(h);
      expect(h.log(), services).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "excluded", detail: "client.example (AI Translator)" }]);
      expect(h.mail.ids(INBOX1)).toEqual([message.id]);
    }
  });

  it("does not keep other mail from the folder for mail without a verdict, and without another add-on no text is read for it", async () => {
    for (const there of [true, false]) {
      const h = await ready();
      h.others.there = there;
      h.state.accessPoints = [];
      h.state.settings.noVerdictAction = "junk";
      const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
      await check(h);
      expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "junk", reason: "no-ai" }]);
      expect(h.mail.ids(JUNK1)).toEqual([message.id]);
      expect(h.others.asked).toHaveLength(there ? 1 : 0);
      expect(h.mail.bodyReads > 0).toBe(there);
    }
  });

  it("is still decided by the lists, without a question", async () => {
    const h = await ready();
    h.others.answer = EXCLUDED;
    h.state.entries.set(entryKey("domain", "friend.example", "all"), { list: "black", kind: "domain", value: "friend.example", scope: "all", source: "manual", addedAt: 1 });
    h.state.refreshDerived();
    h.mail.put(INBOX1, { author: "x@friend.example", date: arrived(h) });
    await check(h);
    expect(h.others.asked).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "blocked" }]);
  });

  it("is named in the row of a contact whose From the server failed too, beside what the server found, and changes nothing the row offers", async () => {
    const headers = { "authentication-results": ["mx.mycompany.example; dmarc=fail header.from=friend.example"] };
    const rows: LogEntry[] = [];
    for (const answer of [EXCLUDED, null]) {
      const h = await ready();
      h.others.answer = answer;
      h.ai.score = async () => Promise.reject(transient());
      if (answer !== null) {
        h.ai.score = async (_point, _prompt, _payload, guard) => {
          await sendThrough(guard);
          return 0.2;
        };
      }
      h.state.entries.set(entryKey("domain", "friend.example", "all"), { list: "white", kind: "domain", value: "friend.example", scope: "all", source: "manual", addedAt: 1 });
      const message = h.mail.put(INBOX1, { author: "x@friend.example", date: arrived(h), headers });
      await check(h);
      expect(h.mail.ids(INBOX1)).toEqual([message.id]);
      rows.push(...h.log());
    }
    const [kept, failed] = rows as [LogEntry, LogEntry];
    expect(rows).toMatchObject([
      { outcome: "no-verdict", action: "none", reason: "sender-failed", detail: "dmarc=fail header.from=friend.example", excluded: { reason: "excluded", detail: "client.example (AI Translator)" } },
      { outcome: "no-verdict", action: "none", reason: "sender-failed" },
    ]);
    expect(failed.excluded).toBeUndefined();
    expect(kept.sentTo).toBeUndefined();
    expect([fittingAction(kept), secondAction(kept), offersReport(kept)]).toEqual([fittingAction(failed), secondAction(failed), offersReport(failed)]);
    // The message for the sender's IT never says whom the user excludes.
    const draft = senderReport(kept, "today", (name, ...args) => [name, ...args].join(" "), (name, code, ...args) => [name, code, ...args].join(" "));
    expect(draft).not.toBeNull();
    expect(JSON.stringify(draft)).not.toMatch(/client\.example|AI Translator/);
    expect(validateLogEntry(structuredClone(kept), "entry")).toEqual(kept);
    expect(() => validateLogEntry({ ...kept, excluded: { reason: 1, detail: "" } }, "entry")).toThrow();
  });

  it("does not go to the second service either when it was excluded while the first one failed", async () => {
    const h = await ready();
    h.ai.score = async (point, _prompt, _payload, guard) => {
      await sendThrough(guard);
      went.push(point.name);
      if (guard !== undefined) {
        h.others.answer = EXCLUDED;
      }
      throw transient();
    };
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await check(h);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", reason: "excluded" }]);
    expect(h.others.asked).toHaveLength(2);
    expect(went).not.toContain("B");
  });
});

describe("an add-on that is installed and does not say", () => {
  it("keeps the message for the next checks, and it goes once the answer is there", async () => {
    const h = await ready();
    h.others.answer = SILENT;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await check(h);
    await check(h);
    expect(went).toEqual([]);
    expect(h.log()).toEqual([]);
    h.others.answer = null;
    await check(h);
    expect(went).toEqual(["A"]);
    expect(h.log()).toMatchObject([{ outcome: "passed" }]);
  });

  it.each(["leave", "junk"] as const)("ends at the fifth check with a reason of its own, nothing sent, and the message where it is (%s)", async (noVerdictAction) => {
    const h = await ready();
    h.state.settings.noVerdictAction = noVerdictAction;
    h.others.answer = SILENT;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    for (let round = 0; round < 7; round += 1) {
      await check(h);
    }
    expect(went).toEqual([]);
    expect(h.others.asked).toHaveLength(5);
    expect(h.soon).toEqual([3000, 15000]);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "exclusion-unknown", detail: "AI Responder" }]);
  });
});

describe("exclusions of another computer that cannot be read yet", () => {
  const UNREAD = { ...SILENT, elsewhere: true as const };
  const MANY = 20;

  it("hold a message however many checks come meanwhile, and it is scored by the check that comes once they are read", async () => {
    const h = await ready();
    h.others.answer = UNREAD;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    for (let round = 0; round < MANY; round += 1) {
      h.clock.now += 12_000; // four minutes in all
      await h.engine.tick();
    }
    expect([went, h.log()]).toEqual([[], []]);
    expect(h.decided).toEqual([]);
    // No check is asked for but the one that ends the wait: the others come when the exclusions are read.
    expect(h.soon).toEqual([UNREAD_MS]);
    h.others.answer = null;
    await h.engine.tick();
    expect(went).toEqual(["A"]);
  });

  it("decide it by the time its lock ends when nobody can read them, with a line in the Log, and it is not tried again", async () => {
    const h = await ready();
    h.others.answer = UNREAD;
    const { id } = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await h.engine.tick();
    h.clock.now += UNREAD_MS - 1;
    await h.engine.tick();
    expect(h.log()).toEqual([]);
    h.clock.now += 1;
    await h.engine.tick();
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "exclusion-unread", detail: "AI Responder" }]);
    expect(h.decided).toEqual([id]);
    const { length } = h.others.asked;
    h.clock.now += 5 * MINUTE;
    await h.engine.tick();
    expect(h.others.asked).toHaveLength(length);
    expect(went).toEqual([]);
    expect(UNREAD_MS).toBeLessThan(5 * MINUTE);
  });

  it("give each message its own time, with one check for the end of each", async () => {
    const h = await ready();
    h.others.answer = UNREAD;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await h.engine.tick();
    h.clock.now += MINUTE;
    h.mail.put(INBOX1, { author: "adam@stranger.example", date: arrived(h) });
    await h.engine.tick();
    expect(h.soon).toEqual([UNREAD_MS]);
    h.clock.now += UNREAD_MS - MINUTE;
    await h.engine.tick();
    expect(h.log()).toHaveLength(1);
    expect(h.soon).toEqual([UNREAD_MS, MINUTE]);
    h.clock.now += MINUTE;
    await h.engine.tick();
    expect(h.log()).toHaveLength(2);
  });

  it("count no more once they are read: an installed add-on that is silent then has its five checks", async () => {
    const h = await ready();
    h.others.answer = UNREAD;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await h.engine.tick();
    h.others.answer = SILENT;
    await h.engine.tick();
    expect(h.soon).toEqual([UNREAD_MS, 3000]);
  });
});

describe("a message whose text nobody could search", () => {
  // Its type cannot be told: only its headers would go.
  const UNTOLD = { headers: { "content-type": ["text/plain", "multipart/encrypted"] } };
  // More addresses than are looked at: another one can stand behind them.
  const CROWDED = { body: `${"x@a.pl ".repeat(PLACES_LIMIT)} jan@client.example` };
  const DEEP = { structure: { contentType: "multipart/mixed", parts: [{ contentType: "text/plain", body: "Hello", parts: [] }, { contentType: "message/rfc822", parts: [], truncated: true }] } };
  // Larger than 5 MB, and Thunderbird fails to convert its text.
  const LARGE = { size: MAX_BODY_MESSAGE_SIZE + 1, structure: { contentType: "text/html", body: "<p>Hello</p>", parts: [] } };

  it.each([
    ["untold", UNTOLD],
    ["crowded", CROWDED],
    ["nested too deep", DEEP],
    ["large", LARGE],
    ["encrypted in part", { structure: { contentType: "multipart/mixed", parts: [TEXT("Hello"), { contentType: "application/pkcs7-mime; smime-type=enveloped-data", parts: [] }] } }],
    ["with an encrypted message attached", { structure: { contentType: "multipart/mixed", parts: [TEXT("Hello"), { ...EML, partName: "1.2" }] }, sources: { "1.2": "Subject: x\nContent-Type: multipart/encrypted\n\nsecret" } }],
  ])("stays, not sent, while another add-on is there, and goes as before without one: %s", async (_what, message) => {
    for (const there of [true, false]) {
      const h = await ready();
      h.others.there = there;
      h.mail.failConversion = true;
      h.state.settings.noVerdictAction = "junk";
      const { id } = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), ...message });
      await check(h);
      expect(h.others.asked.map(({ partly }) => partly)).toEqual(there ? [true] : []);
      expect(went).toEqual(there ? [] : ["A"]);
      if (there) {
        expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "exclusion-unknown", detail: "" }]);
        expect(h.mail.ids(INBOX1)).toEqual([id]);
      }
    }
  });

  it("stays at the last try of a text that Thunderbird did not give", async () => {
    const h = await ready();
    h.others.there = true;
    h.mail.failBody = true;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    h.clock.now += 5 * MINUTE;
    await triesBeforeLast(h);
    await lastTry(h);
    expect(went).toEqual([]);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "exclusion-unknown" }]);
  });

  it("is not sent as a test either", async () => {
    const h = await ready();
    h.others.there = true;
    const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h), ...UNTOLD });
    expect(await h.engine.scoreSelected([message])).toEqual({ scored: 0, failed: 1 });
    expect(went).toEqual([]);
    expect(h.log()).toMatchObject([{ test: true, reason: "exclusion-unknown", detail: "" }]);
  });
});

describe("Test AI on selected messages", () => {
  it.each([
    [EXCLUDED, "excluded", "client.example (AI Translator)"],
    [SILENT, "exclusion-unknown", "AI Responder"],
    [{ ...EXCLUDED, elsewhere: true as const }, "excluded-elsewhere", "client.example (AI Translator)"],
    [{ ...SILENT, elsewhere: true as const }, "exclusion-unread", "AI Responder"],
  ])("sends nothing either: %o", async (answer, reason, detail) => {
    const h = await ready();
    h.others.answer = answer;
    const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([message])).toEqual({ scored: 0, failed: 1 });
    expect(went).toEqual([]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason, detail }]);
  });
});
