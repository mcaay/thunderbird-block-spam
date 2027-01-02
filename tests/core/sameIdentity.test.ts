// The sender writes the Message-ID, the author and the date of a message, and can give a second one the size of the
// first. The line the receiving server writes when it takes a message in tells the two apart, and stays with a message
// that is moved.

import { describe, expect, it } from "vitest";
import type { MessageInfo } from "../../src/core/types";
import { processedId } from "../../src/core/processed";
import { Engine } from "../../src/core/engine";
import { reload } from "../helpers/fakes";
import type { FakeMessage } from "../helpers/fakes";
import { accessPoint, harness, HOUR, INBOX1, JUNK1 } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;
const line = (second: number, id: string): string => `from mail.shop.example by mx.mycompany.example (Postfix) with ESMTPS id ${id};\r\n\tSat, 21 Nov 2026 13:59:${String(second).padStart(2, "0")} +0000`;

async function ready(score = 0.1): Promise<Harness> {
  const h = await harness();
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.ai.replies["*"] = score;
  return h;
}

/** A message with the Message-ID, the author, the date and the size of every other one made here. */
const copy = (h: Harness, received: string | null, more: Partial<FakeMessage> = {}): FakeMessage =>
  h.mail.put(INBOX1, { author: "news@shop.example", headerMessageId: "one@shop.example", date: Date.UTC(2026, 10, 21, 13, 59), size: 5000, headers: received === null ? {} : { received: [received] }, ...more });

async function* announced(...messages: MessageInfo[]): AsyncIterable<MessageInfo[]> {
  yield messages;
}

const arrives = (h: Harness, ...messages: MessageInfo[]): Promise<void> => h.engine.handleNewMail(INBOX1, announced(...messages));
const block = (h: Harness): void => void h.state.addEntry({ list: "black", kind: "address", value: "news@shop.example", scope: "all", source: "manual" }, 1);

describe("a second message with the identity of a handled one", () => {
  it("is decided when it is announced, also when its size differs by a line break and after a restart", async () => {
    for (const size of [5000, 5002]) {
      const h = await ready();
      await arrives(h, copy(h, line(1, "A1")));
      const second = copy(h, line(2, "B2"), { size });
      expect(await h.engine.willDecide([second])).toEqual([second.id]);
      const state = await reload(h.store, h.clock.now);
      Object.assign(state, { accessPoints: [accessPoint()] });
      state.settings.protection = true;
      const again = new Engine({ state, mail: h.mail, ai: h.ai, routeApproved: () => true, exclusion: async () => null, now: () => h.clock.now });
      await again.handleNewMail(INBOX1, announced(second));
      expect(h.ai.calls).toHaveLength(2);
      await again.handleNewMail(INBOX1, announced(second));
      expect(h.ai.calls).toHaveLength(2);
    }
  });

  it("goes to Spam once its sender is blocked", async () => {
    const h = await ready();
    const first = copy(h, line(1, "A1"));
    await arrives(h, first);
    block(h);
    const second = copy(h, line(2, "B2"));
    await arrives(h, second);
    expect(h.mail.ids(INBOX1)).toEqual([first.id]);
    expect(h.mail.ids(JUNK1)).toEqual([second.id]);
    expect(h.log()).toHaveLength(2);
  });

  it("is decided when one announcement or one check holds both, wherever they stand in its pages", async () => {
    for (const fast of [true, false]) {
      const h = await ready();
      const both = [copy(h, line(1, "A1")), ...[1, 2, 3].map((index) => h.mail.put(INBOX1, { author: `a${index}@other.example`, date: h.clock.now - MINUTE })), copy(h, line(2, "B2"))];
      await (fast ? arrives(h, ...both) : h.engine.tick());
      expect(h.ai.calls).toHaveLength(5);
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(5);
    }
  });

  it("is decided by a check that finds it on a page before the handled one", async () => {
    const h = await ready();
    const second = copy(h, line(2, "B2"));
    [1, 2].forEach((index) => h.mail.put(INBOX1, { author: `a${index}@other.example`, date: h.clock.now - MINUTE }));
    await arrives(h, copy(h, line(1, "A1")));
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(4);
    expect(h.decided).toContain(second.id);
  });

  it("is decided later when its decision is put off, also alone in its folder", async () => {
    const h = await ready();
    const first = copy(h, line(1, "A1"));
    await arrives(h, first);
    await h.mail.move([first.id], JUNK1);
    h.mail.failBody = true;
    await arrives(h, copy(h, line(2, "B2")));
    expect(h.ai.calls).toHaveLength(1);
    h.mail.failBody = false;
    h.clock.now += MINUTE;
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
    await h.engine.tick();
    expect(h.ai.calls).toHaveLength(2);
  });
});

describe("a second message with that identity that came while Thunderbird was closed", () => {
  it("is decided by the check that finds it marked as new, in any folder order and whatever its date", async () => {
    for (const date of [Date.UTC(2026, 10, 21, 13, 59), Date.UTC(2026, 10, 1)]) {
      const h = await ready(0.99);
      const first = copy(h, line(1, "A1"), { date });
      await arrives(h, first);
      expect(h.mail.ids(JUNK1)).toEqual([first.id]);
      const second = copy(h, line(2, "B2"), { date, fresh: true });
      await h.engine.tick();
      expect(h.ai.calls).toHaveLength(2);
      expect(h.mail.ids(JUNK1)).toEqual([first.id, second.id]);
    }
  });

  it("is told from a handled message marked as new, which is read once while Thunderbird runs, and from one not marked, which is not read", async () => {
    const h = await ready();
    const session: string[] = [];
    const engineOf = async (): Promise<Engine> => {
      const state = await reload(h.store, h.clock.now);
      state.settings.protection = true;
      state.accessPoints = [accessPoint()];
      return new Engine({
        state,
        mail: h.mail,
        ai: h.ai,
        routeApproved: () => true,
        exclusion: async () => null,
        now: () => h.clock.now,
        compared: { load: async () => [...session], save: async (keys) => void session.splice(0, session.length, ...keys) },
      });
    };
    const message = copy(h, line(1, "A1"), { fresh: false });
    await arrives(h, message);
    let reads = h.mail.headerReads;
    await (await engineOf()).tick();
    expect(h.mail.headerReads).toBe(reads);
    message.fresh = true;
    await (await engineOf()).tick();
    expect(h.mail.headerReads).toBe(++reads);
    // The background page was unloaded since.
    await (await engineOf()).tick();
    expect(h.mail.headerReads).toBe(reads);
    expect(h.ai.calls).toHaveLength(1);
  });

  it("is looked for after the mail nobody decided yet", async () => {
    const h = await ready();
    h.mail.pageSize = 100;
    await arrives(h, copy(h, line(1, "A1")));
    const second = copy(h, line(2, "B2"), { fresh: true });
    const other = h.mail.put(INBOX1, { author: "a@other.example", date: h.clock.now - MINUTE });
    await h.engine.tick();
    expect(h.decided.slice(1)).toEqual([other.id, second.id]);
  });
});

describe("a handled message", () => {
  it("stays handled when it comes back: moved by the user, by Undo, or by Trust in the Log", async () => {
    for (const how of ["user", "undo", "trust"]) {
      for (const loadedSize of [5000, 5002, 7000]) {
        const h = await ready(0.99);
        const message = copy(h, line(1, "A1"), { loadedSize });
        await arrives(h, { ...message });
        expect(h.mail.ids(JUNK1)).toEqual([message.id]);
        h.ai.calls.length = 0;
        if (how === "user") {
          await h.mail.move([message.id], INBOX1);
        } else if (how === "trust") {
          message.size = 5000; // As the server names it again in its new folder.
          const entry = h.log()[0];
          expect(entry).toBeDefined();
          if (entry !== undefined) {
            expect(await h.engine.runLogAction(entry, "trust")).toMatchObject({ move: "moved" });
          }
          h.state.entries.clear();
        } else {
          await h.mail.move([message.id], INBOX1);
          const { undo } = await h.engine.runCommand("block-address", [message]);
          expect(await h.engine.undoCommand(undo)).toMatchObject({ moved: 1 });
        }
        for (const size of [5000, loadedSize]) {
          message.size = size;
          message.id += 10_000;
          await arrives(h, { ...message });
          await h.engine.tick();
        }
        expect(h.ai.calls).toEqual([]);
        expect(h.mail.ids(INBOX1)).toEqual([message.id]);
      }
    }
  });

  it("is not read again by a check that lists it again", async () => {
    const h = await ready();
    copy(h, line(1, "A1"));
    await h.engine.tick();
    const reads = h.mail.headerReads;
    await h.engine.tick({ sweep: true });
    expect(h.mail.headerReads).toBe(reads);
  });

  it("counts for every message with its identity when its record names no Received line", async () => {
    const h = await ready();
    const first = copy(h, line(1, "A1"));
    await h.state.markProcessedMany("in", [await processedId(first)], h.clock.now);
    await arrives(h, copy(h, line(2, "B2")));
    const other = await ready();
    await arrives(other, copy(other, null));
    await arrives(other, copy(other, null));
    expect([h.ai.calls.length, other.ai.calls.length]).toEqual([0, 1]);
  });
});
