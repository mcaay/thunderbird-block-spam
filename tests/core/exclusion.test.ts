// Nothing of a message goes to an AI service while another add-on of the owner excludes an address in it, or is
// installed and does not say (docs/together.md): for new mail, for a later check, and for a test by hand.

import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/core/lists";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, sendThrough, transient } from "../helpers/harness";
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

  it("follows the setting for mail without a verdict, as when no service is there", async () => {
    const h = await ready();
    h.others.answer = EXCLUDED;
    h.state.settings.noVerdictAction = "junk";
    const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    await check(h);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "junk", reason: "excluded" }]);
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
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

  it("ends at the third check with a reason of its own, and nothing sent", async () => {
    const h = await ready();
    h.others.answer = SILENT;
    h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    for (let round = 0; round < 5; round += 1) {
      await check(h);
    }
    expect(went).toEqual([]);
    expect(h.others.asked).toHaveLength(3);
    expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "exclusion-unknown", detail: "AI Responder" }]);
  });
});

describe("Test AI on selected messages", () => {
  it.each([
    [EXCLUDED, "excluded", "client.example (AI Translator)"],
    [SILENT, "exclusion-unknown", "AI Responder"],
  ])("sends nothing either: %o", async (answer, reason, detail) => {
    const h = await ready();
    h.others.answer = answer;
    const message = h.mail.put(INBOX1, { author: "eve@stranger.example", date: arrived(h) });
    expect(await h.engine.scoreSelected([message])).toEqual({ scored: 0, failed: 1 });
    expect(went).toEqual([]);
    expect(h.log()).toMatchObject([{ test: true, outcome: "no-verdict", reason, detail }]);
  });
});
