import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOther, Others, readOthers } from "../../src/tb/others";

const TRANSLATOR = "ai-translator@mcaay.github.io";
const RESPONDER = "ai-responder@thunderbird-ai-responder";
const MISSING = "Could not establish connection. Receiving end does not exist.";
type Answer = (message: Record<string, unknown>) => unknown;

/** The add-ons that are installed, and how each answers. */
let addons: Map<string, Answer>;
let sent: { id: string; message: Record<string, unknown> }[];
let changes: string[][];
let others: Others;
let searched: number;
/** What is known of the add-ons that are not installed. Null: not read yet. */
let records: Map<string, string[] | null>;

const never = (): Promise<never> => new Promise(() => undefined);
const ask = (addresses = ["anna@client.example", "jan@wp.pl"], partly = false) => others.exclusion(async () => {
    searched += 1;
    return { addresses, ...(partly ? { partly } : {}) };
  }, "account1");
/** The answer, with the time it took on the fake clock. */
async function timed<T>(run: Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  let done: { value: T; ms: number } | null = null;
  void run.then((value) => (done = { value, ms: Date.now() - started }));
  for (let step = 0; step < 80 && done === null; step += 1) {
    await vi.advanceTimersByTimeAsync(50);
  }
  if (done === null) {
    throw new Error("no answer within 4 seconds");
  }
  return done;
}

beforeEach(() => {
  vi.useFakeTimers();
  addons = new Map();
  sent = [];
  changes = [];
  searched = 0;
  records = new Map();
  vi.stubGlobal("browser", {
    runtime: {
      sendMessage: async (id: string, message: Record<string, unknown>) => {
        sent.push({ id, message });
        const answer = addons.get(id);
        if (answer === undefined) {
          throw new Error(MISSING);
        }
        return answer(message);
      },
    },
  });
  others = new Others(() => changes.push(others.ids()), { entries: async (id) => (records.has(id) ? (records.get(id) ?? null) : []) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the question whether an address is excluded from AI", () => {
  it("costs no time while neither add-on is installed", async () => {
    const { value, ms } = await timed(ask());
    expect(value).toBeNull();
    expect(ms).toBeLessThanOrEqual(50);
    expect(searched).toBe(0);
    expect(changes).toEqual([]);
  });

  it.each([
    ["an address of the message", ["klient.example", "jan@wp.pl"], { is: "excluded", by: "AI Responder", entry: "jan@wp.pl", elsewhere: true }],
    ["nobody in the message", ["klient.example"], null],
    ["who, not known yet", null, { is: "silent", by: "AI Responder", elsewhere: true }],
  ])("counts what was excluded on another computer with one that is not installed here: %s", async (_, entries, barred) => {
    addons.set(TRANSLATOR, () => ({ excluded: false, none: true }));
    records.set(RESPONDER, entries);
    expect((await timed(ask())).value).toEqual(barred);
    expect(searched).toBe(1);
    // The other way round, and with nobody installed at all.
    addons.clear();
    others = new Others(() => undefined, { entries: async (id) => (records.has(id) ? (records.get(id) ?? null) : []) });
    expect((await timed(ask())).value).toEqual(barred);
  });

  it("lets no message go whose text nobody could search, while somebody was excluded on another computer", async () => {
    records.set(TRANSLATOR, ["klient.example"]);
    expect((await timed(ask(["x@y.example"], true))).value).toEqual({ is: "unread" });
  });

  it("asks one that is installed, and does not count its record", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false, none: true }));
    records.set(TRANSLATOR, ["client.example"]);
    expect((await timed(ask())).value).toBeNull();
    expect(searched).toBe(0);
  });

  it("goes to both with every address, the account, and the sender for a version that knows one address only", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false, entry: null }));
    addons.set(RESPONDER, () => ({ excluded: false }));
    expect((await timed(ask())).value).toBeNull();
    const message = { type: "isExcluded", addresses: ["anna@client.example", "jan@wp.pl"], address: "anna@client.example", accountId: "account1" };
    const first = { type: "isExcluded", addresses: [], accountId: "account1" };
    expect(sent).toEqual([first, message].flatMap((asked) => [TRANSLATOR, RESPONDER].map((id) => ({ id, message: asked }))));
  });

  it("names who excludes it, and by what", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false }));
    addons.set(RESPONDER, () => ({ excluded: true, entry: "client.example" }));
    expect((await timed(ask())).value).toEqual({ is: "excluded", by: "AI Responder", entry: "client.example" });
    addons.set(RESPONDER, () => ({ excluded: true }));
    expect((await timed(ask())).value).toEqual({ is: "excluded", by: "AI Responder", entry: "" });
  });

  it("counts an exclusion also when the other add-on does not answer", async () => {
    addons.set(TRANSLATOR, never);
    addons.set(RESPONDER, () => ({ excluded: true, entry: "wp.pl" }));
    expect((await timed(ask())).value).toMatchObject({ is: "excluded" });
  });

  it("is not cleared by one that answered and is gone when it is asked with the addresses", async () => {
    let asked = 0;
    addons.set(TRANSLATOR, () => {
      asked += 1;
      addons.delete(TRANSLATOR); // It is being updated.
      return { excluded: false };
    });
    expect((await timed(ask())).value).toEqual({ is: "silent", by: "AI Translator" });
    expect(asked).toBe(1);
  });

  it("gives up after 3 seconds, and does not wait again for every message that follows", async () => {
    addons.set(TRANSLATOR, never);
    const first = await timed(ask());
    expect(first.value).toEqual({ is: "silent", by: "AI Translator" });
    expect(first.ms).toBeGreaterThanOrEqual(3000);
    expect(first.ms).toBeLessThanOrEqual(3100);
    const second = await timed(ask());
    expect(second.value).toEqual({ is: "silent", by: "AI Translator" });
    expect(second.ms).toBeLessThanOrEqual(50);
    addons.set(TRANSLATOR, () => ({ excluded: false }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await timed(ask())).value).toBeNull();
  });

  it.each([
    ["nonsense", () => ({ excluded: "no" })],
    ["nothing useful", () => ({})],
    ["text", () => "yes"],
    ["a failure", () => Promise.reject(new Error("The page was closed"))],
  ])("takes %s for no answer", async (_what, answer) => {
    addons.set(RESPONDER, answer);
    expect((await timed(ask())).value).toEqual({ is: "silent", by: "AI Responder" });
  });

  it("takes an add-on that is too old to know the question for one that excludes nobody", async () => {
    addons.set(TRANSLATOR, () => undefined);
    expect((await timed(ask())).value).toBeNull();
    expect(others.names()).toEqual(["AI Translator"]);
  });

  it("asks one that was there again after a second, as it may only be starting", async () => {
    others.remember([TRANSLATOR]);
    setTimeout(() => addons.set(TRANSLATOR, () => ({ excluded: true, entry: "wp.pl" })), 600);
    expect((await timed(ask())).value).toMatchObject({ is: "excluded" });
    expect(changes).toEqual([]);
  });

  it("forgets one that was removed or switched off, and then loses no time any more", async () => {
    others.remember([TRANSLATOR]);
    expect((await timed(ask())).value).toBeNull();
    expect(changes).toEqual([[]]);
    expect((await timed(ask())).ms).toBeLessThanOrEqual(50);
  });

  it("lets no message go whose text nobody could search, while one is there that can exclude somebody", async () => {
    expect((await timed(ask(["jan@wp.pl"], true))).value).toBeNull();
    addons.set(TRANSLATOR, () => undefined); // Too old: it excludes nobody.
    expect((await timed(ask(["jan@wp.pl"], true))).value).toBeNull();
    addons.set(RESPONDER, () => ({ excluded: false }));
    expect((await timed(ask(["jan@wp.pl"], true))).value).toEqual({ is: "unread" });
    expect((await timed(ask([], true))).value).toEqual({ is: "unread" });
    expect((await timed(ask(["jan@wp.pl"]))).value).toBeNull();
    addons.set(RESPONDER, () => ({ excluded: true, entry: "wp.pl" }));
    expect((await timed(ask(["jan@wp.pl"], true))).value).toMatchObject({ is: "excluded" });
  });

  it("searches nothing when every one that is there excludes nobody at all, and a message that cannot be read goes", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false, entry: null, none: true }));
    expect((await timed(ask(["jan@wp.pl"], true))).value).toBeNull();
    addons.set(RESPONDER, () => ({ excluded: false, entry: null, none: true }));
    expect((await timed(ask(["jan@wp.pl"], true))).value).toBeNull();
    expect(searched).toBe(0);
  });

  it.each([
    ["does not know the field", { excluded: false }],
    ["excludes somebody", { excluded: false, none: false }],
    ["gives something else for it", { excluded: false, none: "true" }],
  ])("searches when one %s", async (_what, answer) => {
    addons.set(TRANSLATOR, () => ({ excluded: false, none: true }));
    addons.set(RESPONDER, () => answer);
    expect((await timed(ask(["jan@wp.pl"], true))).value).toEqual({ is: "unread" });
    expect(searched).toBe(1);
  });

  it("lets a message go that cannot be read when one excludes nobody and the other is too old for the question", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false, none: true }));
    addons.set(RESPONDER, () => undefined);
    expect((await timed(ask(["jan@wp.pl"], true))).value).toBeNull();
  });

  it("asks one with the addresses that does not understand a question without any", async () => {
    addons.set(TRANSLATOR, ({ addresses }) => ((addresses as string[]).length === 0 ? undefined : { excluded: true, entry: "wp.pl" }));
    expect((await timed(ask())).value).toMatchObject({ is: "excluded" });
  });

  it("counts somebody who is excluded while the message is searched", async () => {
    addons.set(TRANSLATOR, ({ addresses }) => ((addresses as string[]).length === 0 ? { excluded: false, none: true } : { excluded: true, entry: "wp.pl" }));
    addons.set(RESPONDER, () => ({ excluded: false }));
    expect((await timed(ask())).value).toMatchObject({ is: "excluded", by: "AI Translator" });
  });

  it("lets a message go in which no address stands", async () => {
    addons.set(TRANSLATOR, () => ({ excluded: false }));
    expect((await timed(ask([]))).value).toBeNull();
  });
});

describe("who is there", () => {
  it("is found by saying hello, and by what one says", async () => {
    addons.set(TRANSLATOR, () => ({ name: "AI Translator", version: "1.1.0", lock: "lock2.0" }));
    await timed(others.greet());
    expect(others.names()).toEqual(["AI Translator"]);
    others.heard(RESPONDER);
    others.heard(RESPONDER);
    expect(changes).toEqual([[TRANSLATOR], [TRANSLATOR, RESPONDER]]);
  });

  it("is looked at for the settings page now and then only", async () => {
    await timed(others.look());
    await timed(others.look());
    expect(sent).toHaveLength(2);
    addons.set(RESPONDER, () => ({ name: "AI Responder" }));
    await vi.advanceTimersByTimeAsync(30_000);
    await timed(others.look());
    expect(others.names()).toEqual(["AI Responder"]);
  });

  it("is never a stranger, also not in what is stored", () => {
    expect([TRANSLATOR, RESPONDER].every(isOther)).toBe(true);
    expect(["stranger@example.org", "constructor", "", undefined].some(isOther)).toBe(false);
    expect(readOthers(["stranger@example.org", RESPONDER])).toEqual([RESPONDER]);
    expect([undefined, null, "x", { 0: RESPONDER }].map(readOthers)).toEqual([[], [], [], []]);
  });
});
