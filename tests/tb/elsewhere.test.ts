import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Elsewhere, entryOf, readKnown } from "../../src/tb/elsewhere";

const TRANSLATOR = "ai-translator@mcaay.github.io";
const RESPONDER = "ai-responder@thunderbird-ai-responder";
const KEY = `${RESPONDER} account1`;

interface Mail {
  subject: string;
  author: string;
  headerMessageId: string;
  body: string | undefined;
  size: number;
  more: Record<string, string[]>;
}
const json = (entries: unknown): string => `Do not delete this.\n\n${JSON.stringify({ type: "exclusions", at: 1, entries })}`;
let next: number;
const record = (entries: unknown, more: Partial<Mail> = {}): Mail => ({
  subject: "exclusions",
  author: "AI Responder <ai-responder@localhost>",
  headerMessageId: `${(next += 1)}@ai-responder`,
  body: json(entries),
  size: 500,
  more: {},
  ...more,
});

/** What the folder holds on the server, and how much of it Thunderbird shows. */
let server: Mail[];
let shown: Mail[];
let folders: { path: string; id: string }[];
let type: string;
/** How long the server takes to tell of news. */
let slow: number;
/** So many of the next writes do not make Thunderbird look into the folder. */
let vain: number;
let writes: object[];
let reads: number;
let queries: number;
let session: Record<string, unknown>;
let kept: Record<string, string[]>[];
let ready: number;
let elsewhere: Elsewhere;

const all: Mail[] = [];
const idOf = (mail: Mail): number => (all.includes(mail) || all.push(mail), all.indexOf(mail) + 1);
const mailOf = (id: number): Mail => all[id - 1] as Mail;
const list = (mails: Mail[]) => ({
  id: null,
  messages: mails.map((mail) => ({ ...mail, id: idOf(mail), recipients: [], ccList: [], bccList: [], date: new Date(), read: false, folder: { accountId: "account1", path: "/AI Responder", specialUse: [] } })),
});
const page = (): Elsewhere => new Elsewhere(async (known) => void kept.push(structuredClone(known)), () => (ready += 1));

/** The answer, with the time it took on the fake clock. */
async function timed<T>(run: Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  let done: { value: T; ms: number } | null = null;
  void run.then((value) => (done = { value, ms: Date.now() - started }));
  for (let step = 0; step < 8000 && done === null; step += 1) {
    await vi.advanceTimersByTimeAsync(50);
  }
  return done ?? Promise.reject(new Error("no answer"));
}
/** What a message is told: at once, or after a moment. */
const ask = (id = RESPONDER) => timed(elsewhere.entries(id, "account1"));
/** The same once the first look is through. */
const read = async (id = RESPONDER) => {
  await timed(elsewhere.look(id, "account1"));
  return (await ask(id)).value;
};
const later = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-26T12:00:00Z") });
  next = 0;
  all.length = 0;
  server = [];
  shown = [];
  folders = [{ path: "/AI Responder", id: "f" }];
  type = "imap";
  slow = 1000;
  vain = 0;
  writes = [];
  reads = 0;
  queries = 0;
  session = {};
  kept = [];
  ready = 0;
  const open = (): void => {
    const now = [...server];
    setTimeout(() => (shown = now), slow);
  };
  vi.stubGlobal("browser", {
    accounts: { get: async () => ({ id: "account1", type }), list: async () => [{ id: "account1", type }] },
    folders: {
      query: async ({ name }: { name: string }) => folders.filter(({ path }) => path.endsWith(`/${name}`)),
      getFolderInfo: async () => ({ totalMessageCount: shown.length }),
    },
    messages: {
      query: async ({ subject }: { subject: string }) => {
        queries += 1;
        return list(shown.filter((mail) => mail.subject.includes(subject)));
      },
      list: async () => list(shown),
      update: async (id: number, change: object) => {
        writes.push({ id, ...change });
        if (vain > 0) {
          vain -= 1;
        } else {
          open();
        }
      },
      getFull: async (id: number, options: object) => {
        expect(options).toEqual({ decrypt: false, decodeHeaders: false });
        reads += 1;
        const { author, headerMessageId, body, more } = mailOf(id);
        if (body === undefined) {
          throw new Error("offline");
        }
        return { rawHeaders: { from: [author], "message-id": [`<${headerMessageId}>`], ...more }, parts: [{ contentType: "text/plain", body }] };
      },
    },
    storage: { session: { get: async (key: string) => ({ [key]: session[key] }), set: async (items: object) => void Object.assign(session, structuredClone(items)) } },
    runtime: { getPlatformInfo: async () => ({}) },
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  elsewhere = page();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("exclusions made on another computer", () => {
  it.each([
    ["there is no folder of the add-on", () => (folders = [])],
    ["the account is no IMAP account", () => (type = "pop3")],
    ["the folder is one of the user's own somewhere below", () => (folders = [{ path: "/Projects/AI Responder", id: "f" }])],
  ])("cost nothing while %s", async (_, set) => {
    set();
    server = shown = [record(["client.example"])];
    expect(await ask()).toEqual({ value: [], ms: 0 });
    expect([writes, queries, kept]).toEqual([[], 0, []]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("are looked for as soon as the folder is there, which Thunderbird may learn only after its start", async () => {
    folders = [];
    server = [record(["client.example"])];
    expect(await ask()).toEqual({ value: [], ms: 0 });
    folders = [{ path: "/AI Responder", id: "f" }];
    // It is empty until Thunderbird loads it by itself, one message after the other.
    server = [record(["old.example"]), ...server];
    setTimeout(() => (shown = server.slice(0, 1)), 10_000);
    setTimeout(() => (shown = server), 12_000);
    expect((await ask()).value).toBeNull();
    await later(8000);
    expect((await ask()).value).toBeNull();
    await later(25_000);
    expect(ready).toBe(1);
    expect((await ask()).value).toEqual(["client.example"]);
  });

  it("are nobody in a folder that stays empty, which takes 15 seconds only once", async () => {
    const started = Date.now();
    expect(await read()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(16_000);
    expect(Date.now() - started).toBeGreaterThan(14_000);
    expect(kept).toEqual([{ [KEY]: [] }]);
    session = {};
    elsewhere = page();
    elsewhere.remember(readKnown(kept[0]));
    expect(await read()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(25_000);
  });

  it("are not nobody because the computer slept while the folder was looked at", async () => {
    server = [record(["client.example"])];
    const run = elsewhere.look(RESPONDER, "account1");
    await later(5000);
    vi.setSystemTime(Date.now() + 8 * 60 * 60_000);
    await later(5000);
    expect(kept).toEqual([]);
    shown = server;
    await later(15_000);
    await run;
    expect((await ask()).value).toEqual(["client.example"]);
  });

  it("are read as soon as it is possible for a message that waits, without another message or check", async () => {
    server = shown = [record([], { body: undefined })];
    expect((await ask()).value).toBeNull();
    await later(60_000);
    expect([ready, elsewhere.awaited()]).toEqual([0, true]);
    server = shown = [record(["client.example"])];
    await later(25_000);
    expect([ready, elsewhere.awaited()]).toEqual([1, false]);
    expect(await ask()).toEqual({ value: ["client.example"], ms: 0 });
  });

  it("are not tried without end for it", async () => {
    server = shown = [record([], { body: undefined })];
    expect((await ask()).value).toBeNull();
    await later(6 * 60_000);
    expect([ready, elsewhere.awaited()]).toEqual([0, false]);
    reads = 0;
    await later(10 * 60_000);
    expect(reads).toBe(0);
  });

  it("hold nothing up any more when the folder goes while a message waits", async () => {
    expect((await ask()).value).toBeNull();
    server = shown = [record([], { body: undefined })];
    await later(20_000);
    folders = [];
    await later(20_000);
    expect(ready).toBe(1);
    expect(await ask()).toEqual({ value: [], ms: 0 });
  });

  it("are read from the newest record", async () => {
    server = shown = [record(["old.example"]), record(["client.example", "jan@wp.pl"])];
    expect(await read()).toEqual(["client.example", "jan@wp.pl"]);
    expect(kept).toEqual([{ [KEY]: ["client.example", "jan@wp.pl"] }]);
    // From then on without the network, for this page and the next one.
    writes = [];
    queries = 0;
    expect((await ask()).ms).toBeLessThanOrEqual(50);
    elsewhere = page();
    elsewhere.remember(readKnown(kept[0]));
    expect(await ask()).toEqual({ value: ["client.example", "jan@wp.pl"], ms: 0 });
    expect([writes, queries]).toEqual([[], 0]);
  });

  it("are found in a folder below the inbox, and of two folders in the upper one", async () => {
    folders = [{ path: "/INBOX/AI Responder", id: "f" }];
    server = shown = [record(["client.example"])];
    expect(await read()).toEqual(["client.example"]);
  });

  it("are brought from the server without changing a message", async () => {
    shown = [record(["old.example"])];
    server = [...shown, record(["client.example"])];
    expect(await read()).toEqual(["client.example"]);
    expect(new Set(writes.map((write) => JSON.stringify(write)))).toEqual(new Set(['{"id":1,"read":false}', '{"id":2,"read":false}']));
  });

  it("are found although Thunderbird was not connected yet when it was asked to look", async () => {
    shown = [record(["old.example"])];
    const { update } = browser.messages;
    browser.messages.update = async () => undefined;
    setTimeout(() => (browser.messages.update = update), 3000);
    server = [...shown, record(["client.example"])];
    expect(await read()).toEqual(["client.example"]);
  });

  it("make a message wait for the first look only for a moment, and then tell that they are there", async () => {
    slow = 1500;
    shown = [record(["old.example"])];
    server = [...shown, record(["a.example"])];
    // Every message that comes meanwhile brings more: the folder does not settle.
    for (let more = 1; more < 5; more += 1) {
      setTimeout(() => (shown = [...shown, record(["a.example"])]), more * 2000);
    }
    const first = await ask();
    expect(first.value).toBeNull();
    expect(first.ms).toBeLessThanOrEqual(5100);
    expect(ready).toBe(0);
    await later(15_000);
    expect(ready).toBe(1);
    expect((await ask()).value).toEqual(["a.example"]);
  });

  it("are read as they are after a minute from a folder that never settles", async () => {
    server = shown = [record(["client.example"])];
    const more = setInterval(() => (server = shown = [...shown, record(["client.example"], { subject: "glossary" })]), 1000);
    expect(await read()).toEqual(["client.example"]);
    clearInterval(more);
    expect(shown.length).toBeLessThan(75);
  });

  it("count as last known while the folder cannot be read, is gone, or has no record any more", async () => {
    elsewhere.remember(readKnown({ [KEY]: ["client.example"] }));
    server = shown = [record([], { body: undefined })];
    expect(await read()).toEqual(["client.example"]);
    for (const set of [() => (server = shown = []), () => (server = shown = [record([], { body: "broken" })]), () => (folders = [])]) {
      set();
      await later(11 * 60_000);
      expect((await ask()).value).toEqual(["client.example"]);
    }
    expect(kept).toEqual([]);
  });

  it("are not known while a record is there that cannot be read, and it is tried again only after a while", async () => {
    server = shown = [record([], { body: undefined })];
    expect(await read()).toBeNull();
    writes = [];
    expect(await ask()).toEqual({ value: null, ms: 0 });
    expect(writes).toEqual([]);
    await later(10_000);
    server = shown = [record(["client.example"])];
    expect(await read()).toEqual(["client.example"]);
  });

  it.each([["broken"], ['{"type":"exclusions","entries":{}}'], [""]])("are not nobody while the folder holds records none of which can be understood (%s): a message waits, and it is said", async (body) => {
    server = shown = [record([], { body }), record([], { body })];
    expect(await read()).toBeNull();
    expect(kept).toEqual([]);
    expect(await elsewhere.notRead()).toEqual([{ id: RESPONDER, by: "AI Responder", accountId: "account1" }]);
    // Known also to the next background page, until a record can be read.
    elsewhere = page();
    expect(await elsewhere.notRead()).toHaveLength(1);
    server = shown = [...shown, record(["client.example"])];
    expect(await read()).toEqual(["client.example"]);
    expect(await elsewhere.notRead()).toEqual([]);
  });

  it("are nobody in a folder that holds only messages of somebody else, and nothing is said of one that was read before", async () => {
    server = shown = [record(["client.example"], { author: "Eve <eve@evil.example>" }), record([], { more: { received: ["from mx.evil.example"] } })];
    expect(await read()).toEqual([]);
    expect(await elsewhere.notRead()).toEqual([]);
    session = {};
    elsewhere = page();
    elsewhere.remember(readKnown({ [KEY]: ["client.example"] }));
    server = shown = [record([], { body: "broken" })];
    expect(await read()).toEqual(["client.example"]);
    expect(await elsewhere.notRead()).toEqual([]);
  });

  it("are no longer missing once the folder is gone", async () => {
    server = shown = [record([], { body: undefined })];
    expect(await read()).toBeNull();
    expect(await elsewhere.notRead()).toHaveLength(1);
    folders = [];
    await later(11_000);
    expect(await read()).toEqual([]);
    expect(await elsewhere.notRead()).toEqual([]);
  });

  it("are gone when the add-on took them all back", async () => {
    elsewhere.remember(readKnown({ [KEY]: ["client.example"] }));
    server = shown = [record([])];
    expect(await read()).toEqual([]);
    expect(kept).toEqual([{ [KEY]: [] }]);
  });

  it.each<[string, Partial<Mail>]>([
    ["was received", { more: { Received: ["from mx.evil.example"] } }],
    ["has a return path", { more: { "return-path": ["<>"] } }],
    ["was delivered", { more: { "delivered-to": ["biuro@firma.example"] } }],
    ["has another author", { author: "AI Responder <eve@evil.example>" }],
    ["has the author of the other add-on", { author: "AI Translator:;" }],
    ["has two authors", { more: { from: ["AI Responder <ai-responder@localhost>", "eve@evil.example"] } }],
    ["has a Message-ID from elsewhere", { headerMessageId: "1@evil.example" }],
    ["has a Message-ID that only looks like it", { headerMessageId: "1@ai-responder.evil.example" }],
    ["has another subject", { subject: "Re: exclusions" }],
    ["is broken", { body: "{\"type\":\"exclusions\",\"entries\":[" }],
    ["is empty", { body: "" }],
    ["is no object", { body: "null" }],
    ["is a record of something else", { body: JSON.stringify({ type: "glossary", entries: [] }) }],
    ["has no list", { body: JSON.stringify({ type: "exclusions", entries: "client.example" }) }],
    ["has a list without end", { body: json(Array(50_001).fill("a.example")) }],
    ["is far too large", { size: 6_000_000 }],
  ])("are not taken from a newer message that %s", async (_, wrong) => {
    server = shown = [record(["client.example"]), record(["wp.pl"], wrong)];
    expect(await read()).toEqual(["client.example"]);
  });

  it("are found under a heap of forged messages", async () => {
    server = shown = [record(["client.example"]), ...Array.from({ length: 300 }, (__, n) => record([], { headerMessageId: `${n}@evil.example` }))];
    expect(await read()).toEqual(["client.example"]);
    expect(reads).toBe(1);
  });

  it("are read with AI Translator as author too, each only from its own folder", async () => {
    folders = [{ path: "/AI Translator", id: "t" }];
    server = shown = [record(["client.example"], { author: "AI Translator:;", headerMessageId: "1@ai-translator" }), record(["wp.pl"])];
    expect(await read(TRANSLATOR)).toEqual(["client.example"]);
    expect((await ask()).value).toEqual([]);
  });

  it("leave out what is no entry", async () => {
    server = shown = [record(["client.example", 5, null, "", "not a domain", { a: 1 }, "x".repeat(400), "jan@wp.pl"])];
    expect(await read()).toEqual(["client.example", "jan@wp.pl"]);
  });

  it("are looked for again now and then, by one look for everybody who asks", async () => {
    server = shown = [record(["client.example"])];
    await read();
    writes = [];
    await later(9 * 60_000);
    expect((await ask()).ms).toBeLessThanOrEqual(50);
    expect(writes).toEqual([]);
    server = [record(["client.example", "b.example"])];
    await later(60_000);
    const answers = await Promise.all([ask(), ask(), timed(elsewhere.lookAll([RESPONDER]))]);
    expect(answers[1].value).toEqual(["client.example", "b.example"]);
    expect(writes.length).toBeLessThanOrEqual(4);
  });

  it("are asked for again when Thunderbird looked into the folder in vain, also at a later look", async () => {
    server = shown = [record(["client.example"])];
    await read();
    writes = [];
    server = [record(["client.example", "b.example"])];
    vain = 2;
    expect(await read()).toEqual(["client.example", "b.example"]);
    // In vain all the time: the next look asks anew.
    server = [record([])];
    vain = 1000;
    expect(await read()).toEqual(["client.example", "b.example"]);
    vain = 0;
    expect(await read()).toEqual([]);
  });

  it("are all forgotten with a reset, also those of a look that runs", async () => {
    server = shown = [record(["client.example"])];
    const running = elsewhere.look(RESPONDER, "account1");
    await later(500);
    await elsewhere.forget();
    await later(10_000);
    await running;
    expect(kept).toEqual([]);
    expect(session).toEqual({ elsewhereRead: {}, elsewhereUnread: [] });
    expect(await read()).toEqual(["client.example"]);
  });
});

describe("the entry an address belongs to", () => {
  it.each([
    ["anna@client.example", "client.example"],
    ["anna@mail.client.example", "client.example"],
    ["jan@wp.pl", "Jan@WP.pl"],
    ["ola@wp.pl", null],
    ["anna@notclient.example", null],
    ["anna@client.example.evil.example", null],
    ["biuro@xn--d-uga-jxa.example", null],
    ["biuro@xn--dby-1na62aca.example", null],
    ["ela@xn--rda-gna.example", "róda.example"],
  ])("%s: %s", (address, entry) => {
    expect(entryOf(["nobody@else.example", address], ["client.example", "Jan@WP.pl", "róda.example"])).toBe(entry);
  });
});

it("reads nothing but lists of entries from the storage", () => {
  expect([null, 5, "x", undefined].map((value) => readKnown(value).size)).toEqual([0, 0, 0, 0]);
  expect(readKnown({ a: ["client.example", 5], b: "x" })).toEqual(new Map([["a", ["client.example"]]]));
});
