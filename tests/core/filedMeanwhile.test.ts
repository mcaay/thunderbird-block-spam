// While a message is decided, the user can file or delete it, and so can another program. What the decision finds then
// neither moves it nor lists its sender.

import { describe, expect, it } from "vitest";
import { entryKey } from "../../src/core/lists";
import type { FakeMessage } from "../helpers/fakes";
import { accessPoint, harness, HOUR, INBOX1, JUNK1, sendThrough } from "../helpers/harness";
import type { Harness } from "../helpers/harness";

const MINUTE = 60 * 1000;
const PROJECTS = { accountId: "account1", path: "/Projects" };
const VERIFIED = {
  "authentication-results": ["mx.mycompany.example; dkim=pass header.d=client.example; dmarc=pass header.from=client.example"],
  received: ["from a by mx.mycompany.example; Sat, 21 Nov 2026 13:59:00 +0000"],
};

/** Every message is spam to the service, and `meanwhile` happens while it answers. */
async function ready(meanwhile: (h: Harness) => void = () => undefined): Promise<Harness> {
  const h = await harness();
  h.mail.addFolder(PROJECTS);
  h.protect();
  h.clock.now += HOUR;
  h.state.accessPoints = [accessPoint()];
  h.ai.score = async (point, prompt, payload, guard) => {
    await sendThrough(guard);
    h.ai.calls.push({ point: point.id, prompt, payload });
    meanwhile(h);
    return 0.99;
  };
  return h;
}

/** With `loadedSize`, what was listed is a copy, as Thunderbird gives it: it does not follow the message. */
const arrives = (h: Harness, more: Partial<FakeMessage> = {}): FakeMessage =>
  h.mail.put(INBOX1, { loadedSize: 1000, author: "anna@client.example", date: h.clock.now - MINUTE, headers: VERIFIED, ...more });

/** The user puts the one message of the Inbox into another folder, where Thunderbird may give it a new id. */
function file(h: Harness, newId: boolean, folder = PROJECTS): void {
  const message = h.mail.folder(INBOX1).messages.pop();
  if (message !== undefined) {
    h.mail.folder(folder).messages.push(Object.assign(message, { folder, id: newId ? message.id + 10_000 : message.id }));
  }
}

const blocked = (h: Harness): unknown[] => [...h.state.entries.values()].filter((entry) => entry.list === "black");

describe("a message that is filed while it is scored", () => {
  for (const newId of [false, true]) {
    it(`stays where the user put it, and its sender is not listed (${newId ? "under a new id" : "with its id"})`, async () => {
      for (const fast of [false, true]) {
        for (const headerMessageId of ["known@test", ...(newId ? [] : [""])]) {
          const h = await ready((harnessed) => file(harnessed, newId));
          arrives(h, { headerMessageId });
          await (fast ? h.engine.handleNewMail(INBOX1, h.mail.allMessages(INBOX1)) : h.engine.tick());
          expect(h.mail.ids(PROJECTS)).toHaveLength(1);
          expect(h.mail.ids(JUNK1)).toEqual([]);
          expect(blocked(h)).toEqual([]);
          // The Log says where its text went, and that nothing was decided. Nobody waits for it any more.
          expect(h.log()).toMatchObject([{ outcome: "no-verdict", action: "none", reason: "undecided", sentTo: ["Primary"] }]);
          expect([h.postponed, h.moved, h.decided.length]).toEqual([[], [], 1]);
          // It counts as handled: back in the Inbox, it is not taken for new mail.
          await h.mail.move(h.mail.ids(PROJECTS), INBOX1);
          h.clock.now += 5 * MINUTE;
          await h.engine.tick();
          expect(h.ai.calls).toHaveLength(1);
          expect(h.mail.ids(INBOX1)).toHaveLength(1);
        }
      }
    });
  }

  it("lists nobody when it is deleted for good", async () => {
    const h = await ready((harnessed) => void harnessed.mail.folder(INBOX1).messages.pop());
    arrives(h);
    await h.engine.tick();
    await h.engine.tick();
    expect(blocked(h)).toEqual([]);
    expect(h.ai.calls).toHaveLength(1);
  });

  it("is not sent when it was filed before the request", async () => {
    const h = await ready();
    const message = arrives(h);
    const body = h.mail.bodyText.bind(h.mail);
    h.mail.bodyText = async (id) => {
      const text = await body(id);
      file(h, false);
      return text;
    };
    await h.engine.tick();
    expect(h.ai.calls).toEqual([]);
    expect(h.log()).toEqual([]);
    expect(h.mail.ids(PROJECTS)).toEqual([message.id]);
    await h.mail.move([message.id], INBOX1);
    await h.engine.tick();
    expect(h.ai.calls).toEqual([]);
  });

  it("takes the entry back when it is filed while the entry is stored", async () => {
    const h = await ready();
    const message = arrives(h);
    const save = h.state.saveEntriesOrPutBack.bind(h.state);
    h.state.saveEntriesOrPutBack = async (before) => {
      await save(before);
      file(h, false);
    };
    await h.engine.tick();
    expect(h.mail.ids(PROJECTS)).toEqual([message.id]);
    expect(blocked(h)).toEqual([]);
    expect(h.store.data.entries).toEqual([...h.state.entries.values()]);
  });

  it("stays filed also when the black list decides it after a wait, and when it is filed while it is marked read", async () => {
    const h = await ready();
    h.state.settings.markJunkRead = true;
    h.state.addEntry({ list: "black", kind: "address", value: "anna@client.example", scope: "all", source: "manual" }, 1);
    const first = arrives(h);
    const headers = h.mail.headers.bind(h.mail);
    h.mail.headers = async (id) => {
      const read = await headers(id);
      file(h, false);
      return read;
    };
    await h.engine.tick();
    expect(h.mail.ids(PROJECTS)).toEqual([first.id]);
    h.mail.headers = headers;
    const second = arrives(h);
    const setRead = h.mail.setRead.bind(h.mail);
    h.mail.setRead = async (ids, read) => {
      const set = await setRead(ids, read);
      file(h, false);
      return set;
    };
    await h.engine.tick();
    expect(h.mail.ids(PROJECTS)).toEqual([first.id, second.id]);
    expect(h.mail.ids(JUNK1)).toEqual([]);
    expect(second.read).toBe(false);
  });
});

describe("a message that did not leave its folder", () => {
  it("is moved under the new id Thunderbird gave it, also when loading it changed its size", async () => {
    for (const more of [{}, { loadedSize: 1742 }, { headerMessageId: "" }]) {
      const h = await ready((harnessed) => void harnessed.mail.folder(INBOX1).messages.forEach((message) => (message.id += 10_000)));
      arrives(h, more);
      await h.engine.tick();
      expect(h.mail.ids(INBOX1)).toEqual([]);
      expect(h.mail.ids(JUNK1)).toHaveLength(1);
      expect(h.state.entries.get(entryKey("address", "anna@client.example", "all"))).toMatchObject({ list: "black", source: "ai" });
    }
  });

  it("goes to Spam when Thunderbird cannot say where it is", async () => {
    const h = await ready();
    const message = arrives(h);
    h.mail.current = async () => Promise.reject(new Error("busy"));
    h.mail.findByMessageId = () => {
      throw new Error("busy");
    };
    await h.engine.tick();
    expect(h.mail.ids(JUNK1)).toEqual([message.id]);
    expect(blocked(h)).toHaveLength(1);
  });

  it("costs no search", async () => {
    const h = await ready();
    arrives(h);
    await h.engine.tick();
    expect(h.mail.idSearches).toBe(0);
    expect(h.mail.ids(JUNK1)).toHaveLength(1);
  });
});
