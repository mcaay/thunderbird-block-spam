// New mail is decided a few messages at a time, whatever account it comes to, and is never decided twice.

import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/core/lists";
import { SerialQueue, Slots } from "../../src/core/queue";
import type { FolderRef, MessageInfo } from "../../src/core/types";
import { accessPoint, harness, HOUR, INBOX1, INBOX2, JUNK1, JUNK2, SENT1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;

async function* pages(...list: MessageInfo[][]): AsyncIterable<MessageInfo[]> {
  yield* list;
}

/** Lets everything run that waits for nothing but promises. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

/** Waits until something is so, and a moment longer, in which nothing more may happen. */
async function until(so: () => boolean): Promise<void> {
  while (!so()) {
    await settle();
  }
  await settle();
}

/** An AI service that answers only when it is told to. */
async function slow(): Promise<{ h: Harness; asked: string[]; answer(score?: number): void }> {
  const h = await harness({}, 4);
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  const asked: string[] = [];
  const open: ((score: number) => void)[] = [];
  h.ai.score = async (_point, _prompt, payload, guard) => {
    if (guard !== undefined && !(await guard.beforeSend(async () => undefined))) {
      throw new Error("not sent");
    }
    asked.push(/^From: (.*)$/m.exec(payload)?.[1] ?? "");
    return new Promise((resolve) => open.push(resolve));
  };
  return { h, asked, answer: (score = 0.1) => open.splice(0).forEach((resolve) => resolve(score)) };
}

const mailIn = (h: Harness, folder: FolderRef, author: string): MessageInfo => h.mail.put(folder, { author, date: h.clock.now - MINUTE });

describe("decisions side by side", () => {
  it("asks about four messages at once, and blocked senders do not wait for them", async () => {
    const { h, asked, answer } = await slow();
    h.state.addEntry({ list: "black", kind: "address", value: "bad@blocked.example", scope: "all", source: "manual" }, 1);
    const mail = Array.from({ length: 6 }, (_, index) => mailIn(h, INBOX1, `s${index}@shop${index}.example`));
    const blocked = mailIn(h, INBOX1, "bad@blocked.example");
    const job = h.engine.handleNewMail(INBOX1, pages([...mail, blocked]));
    await until(() => asked.length >= 4);
    expect(h.mail.ids(JUNK1)).toEqual([blocked.id]);
    expect(asked).toHaveLength(4);
    answer();
    await until(() => asked.length >= 6);
    expect(asked).toHaveLength(6);
    answer();
    await job;
    expect(h.log()).toHaveLength(7);
  });

  it("shares the places between the accounts", async () => {
    const { h, asked, answer } = await slow();
    const first = Array.from({ length: 3 }, (_, index) => mailIn(h, INBOX1, `a${index}@one${index}.example`));
    const second = Array.from({ length: 3 }, (_, index) => mailIn(h, INBOX2, `b${index}@two${index}.example`));
    const jobs = [h.engine.handleNewMail(INBOX1, pages(first)), h.engine.handleNewMail(INBOX2, pages(second))];
    await until(() => asked.length >= 4);
    expect(asked).toHaveLength(4);
    answer();
    await until(() => asked.length >= 6);
    answer();
    await Promise.all(jobs);
    expect(h.log()).toHaveLength(6);
  });

  it("decides the mail of one sender one after another, so that the first verdict spares the next request", async () => {
    const { h, asked, answer } = await slow();
    const verified = { "authentication-results": ["mx.mycompany.example; dkim=pass header.d=outreach.example; dmarc=pass header.from=outreach.example"], received: ["from a by mx.mycompany.example; Sat, 21 Nov 2026 13:59:00 +0000"] };
    const mail = [1, 2, 3].map(() => h.mail.put(INBOX1, { author: "cold@outreach.example", date: h.clock.now - MINUTE, headers: verified }));
    const job = h.engine.handleNewMail(INBOX1, pages(mail));
    await until(() => asked.length >= 1);
    answer(0.99);
    await job;
    expect(asked).toHaveLength(1);
    expect(h.mail.ids(JUNK1)).toHaveLength(3);
  });

  it("never decides a message twice when a check meets it while it is being decided", async () => {
    const { h, asked, answer } = await slow();
    const message = mailIn(h, INBOX1, "new@prospect.example");
    const job = h.engine.handleNewMail(INBOX1, pages([message]));
    await until(() => asked.length >= 1);
    expect(h.engine.decides(message.id)).toBe(true);
    const check = h.engine.tick();
    await settle();
    expect(asked).toHaveLength(1);
    // The check leaves its lock to the job that decides it.
    expect([h.left, h.decided]).toEqual([[], []]);
    answer();
    await Promise.all([job, check]);
    expect(asked).toHaveLength(1);
    expect(h.left).toEqual([]);
    expect(h.decided).toEqual([message.id]);
    expect(h.engine.decides(message.id)).toBe(false);
    await h.engine.tick();
    expect(asked).toHaveLength(1);
  });

  it("waits a second at most for a Sent folder, and brings back what that folder shows to be wanted", async () => {
    const h = await harness();
    h.protect();
    h.clock.now += HOUR;
    h.state.accessPoints = [accessPoint()];
    h.ai.replies["*"] = 0.99;
    await h.engine.tick();
    h.clock.now += 5 * MINUTE;
    h.mail.put(SENT1, { recipients: ["anna@client.example"], date: h.clock.now - MINUTE });
    const read = h.mail.messagesSince.bind(h.mail);
    let load: () => void = () => undefined;
    const loaded = new Promise<void>((resolve) => (load = resolve));
    h.mail.messagesSince = (folder, from, until) =>
      folder.path !== "/Sent"
        ? read(folder, from, until)
        : (async function* () {
            await loaded;
            yield* read(folder, from, until);
          })();
    const reply = mailIn(h, INBOX1, "anna@client.example");
    const job = h.engine.handleNewMail(INBOX1, pages([reply]));
    await until(() => h.mail.ids(JUNK1).length > 0);
    expect(h.mail.ids(JUNK1)).toEqual([reply.id]);
    load();
    await job;
    expect(h.state.entries.get(entryKey("domain", "client.example", "all"))).toMatchObject({ list: "white" });
    h.clock.now += 2 * MINUTE;
    await h.engine.tick();
    expect(h.mail.ids(INBOX1)).toEqual([reply.id]);
  });
});

describe("mail of blocked senders and new mail", () => {
  const block = (h: Harness, value = "bad@blocked.example"): void => void h.state.addEntry({ list: "black", kind: "address", value, scope: "all", source: "manual" }, 1);

  it("moves the mail of a blocked sender in another account while every place waits for a service", async () => {
    const { h, asked, answer } = await slow();
    block(h);
    const unknown = Array.from({ length: 5 }, (_, index) => mailIn(h, INBOX1, `s${index}@shop${index}.example`));
    const first = h.engine.handleNewMail(INBOX1, pages(unknown));
    await until(() => asked.length >= 4);
    const blocked = mailIn(h, INBOX2, "bad@blocked.example");
    await h.engine.handleNewMail(INBOX2, pages([blocked]));
    expect(h.mail.ids(JUNK2)).toEqual([blocked.id]);
    expect(asked).toHaveLength(4);
    answer();
    await until(() => asked.length >= 5);
    answer();
    await first;
  });

  it("decides new mail before what a check has queued, and everything once", async () => {
    const { h, asked, answer } = await slow();
    h.mail.pageSize = 100;
    block(h);
    Array.from({ length: 20 }, (_, index) => mailIn(h, INBOX1, `s${index}@shop${index}.example`));
    // The newest message of the page is of an author whose first one waits at the end of it.
    mailIn(h, INBOX1, "late@prospect.example");
    const check = h.engine.tick();
    await until(() => asked.length >= 4);
    const blocked = mailIn(h, INBOX1, "bad@blocked.example");
    const fresh = [mailIn(h, INBOX2, "new@prospect.example"), mailIn(h, INBOX2, "late@prospect.example")];
    const job = h.engine.handleNewMail(INBOX2, pages(fresh));
    await h.engine.handleNewMail(INBOX1, pages([blocked]));
    expect(h.mail.ids(JUNK1)).toEqual([blocked.id]);
    await settle();
    answer();
    await until(() => asked.length >= 8);
    expect(asked.slice(4)).toEqual(expect.arrayContaining(["new@prospect.example", "late@prospect.example"]));
    while (asked.length < 23) {
      answer();
      await settle();
    }
    answer();
    await Promise.all([job, check]);
    expect(asked).toHaveLength(23);
    expect(h.log()).toHaveLength(24);
  });
});

describe("Slots", () => {
  it("gives a place on when a job fails, and the failure to its caller", async () => {
    const slots = new Slots(1);
    const order: string[] = [];
    const failing = slots.run("", async () => {
      order.push("a");
      throw new Error("failed");
    });
    const next = slots.run("", async () => void order.push("b"));
    await expect(failing).rejects.toThrow("failed");
    await next;
    expect(order).toEqual(["a", "b"]);
  });

  it("gives a place that gets free to new mail first, and every fourth to what waits longer", async () => {
    const slots = new Slots(1);
    const order: string[] = [];
    const run = (name: string, first: boolean): Promise<void> => slots.run(name, async () => void order.push(name), { first });
    await Promise.all([run("old", false), ...["a", "b"].map((name) => run(name, false)), ...["1", "2", "3", "4", "5"].map((name) => run(name, true))]);
    expect(order).toEqual(["old", "1", "2", "3", "a", "4", "5", "b"]);
  });

  it("runs a job in other places when it needs none of these, still after the one before it with its key", async () => {
    const slots = new Slots(1);
    const beside = new Slots(1);
    const order: string[] = [];
    let end: () => void = () => undefined;
    const first = slots.run("x", async () => {
      await new Promise<void>((resolve) => (end = resolve));
      order.push("first");
    });
    const second = slots.run("x", async () => void order.push("second"), { instead: () => beside });
    await slots.run("y", async () => void order.push("other"), { instead: () => beside });
    end();
    await Promise.all([first, second]);
    expect(order).toEqual(["other", "first", "second"]);
  });
});

describe("the queue", () => {
  it("is idle only when the jobs beside it have ended too", async () => {
    const queue = new SerialQueue();
    let end: () => void = () => undefined;
    void queue.addBeside(() => new Promise((resolve) => (end = resolve)));
    let idle = false;
    const waiting = queue.idle().then(() => (idle = true));
    await settle();
    expect(idle).toBe(false);
    end();
    await waiting;
    expect(idle).toBe(true);
  });
});
