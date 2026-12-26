import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MailLock } from "../../src/tb/lock";
import { FakeBrowser, FakeEvent } from "../helpers/browser";

const LOCK = "lock1.0";
const header = (id: number): tb.MessageHeader => FakeBrowser.header(id, "a@b.example");

/** Tags as Thunderbird 153 keeps them: a moved message gets a new id, and only listed tags are shown, written and found. */
class FakeMail {
  readonly messages = new Map<number, { folder: string; tags: string[] }>();
  readonly listed = new Set(["$label1", "$label2", "lock2.0"]);
  readonly onUpdated = new FakeEvent();
  readonly onMoved = new FakeEvent();
  readonly onDeleted = new FakeEvent();
  queries = 0;
  /** Runs once between the next read of the tags and the write that follows it. */
  between: (() => void) | null = null;
  failing = false;

  add(id: number, tags: string[] = [], folder = "INBOX"): void {
    this.messages.set(id, { folder, tags });
  }

  tags(id: number): string[] {
    return this.messages.get(id)?.tags ?? ["gone"];
  }

  fire(event: FakeEvent, ...args: unknown[]): void {
    for (const listener of [...event.listeners]) {
      (listener as (...values: unknown[]) => void)(...args);
    }
  }

  write(id: number, wanted: string[]): void {
    const message = this.messages.get(id);
    if (message !== undefined) {
      const old = message.tags.filter((tag) => this.listed.has(tag));
      const hidden = message.tags.filter((tag) => !this.listed.has(tag));
      const tags = wanted.filter((tag) => this.listed.has(tag));
      message.tags = [...hidden, ...tags];
      this.fire(this.onUpdated, { id }, { tags }, { tags: old });
    }
  }

  move(id: number, to: number, folder = "Junk"): void {
    const message = this.messages.get(id);
    this.messages.delete(id);
    this.messages.set(to, { folder, tags: [...(message?.tags ?? [])] });
    this.fire(this.onMoved, { id: null, messages: [header(id)] }, { id: null, messages: [header(to)] });
  }

  readonly api = {
    messages: {
      onUpdated: this.onUpdated,
      onMoved: this.onMoved,
      onDeleted: this.onDeleted,
      get: async (id: number) => {
        const message = this.messages.get(id);
        if (message === undefined || this.failing) {
          throw new Error("Message not found");
        }
        const tags = message.tags.filter((tag) => this.listed.has(tag));
        this.between?.();
        this.between = null;
        return { id, tags };
      },
      update: async (id: number, { tags }: { tags: string[] }) => this.write(id, tags),
      query: async ({ tags }: { tags: { tags: Record<string, boolean> } }) => {
        this.queries += 1;
        const [key = ""] = Object.keys(tags.tags);
        return { id: null, messages: this.listed.has(key) ? [...this.messages].filter(([, message]) => message.tags.includes(key)).map(([id]) => header(id)) : [] };
      },
      tags: {
        create: async (key: string) => {
          if (this.listed.has(key)) {
            throw new Error("Specified key already exists");
          }
          this.listed.add(key);
        },
        delete: async (key: string) => {
          if (!this.listed.delete(key)) {
            throw new Error("Specified key does not exist");
          }
        },
      },
    },
  };
}

let mail: FakeMail;
let lock: MailLock;
const warn = vi.spyOn(console, "warn");
const soon = (): Promise<unknown> => vi.advanceTimersByTimeAsync(10);
const later = (): Promise<unknown> => vi.advanceTimersByTimeAsync(3000);

/** No message has the lock, the user does not see its tag, and nothing listens any more. */
function expectClean(): void {
  expect([...mail.messages.values()].flatMap(({ tags }) => tags)).not.toContain(LOCK);
  expect(mail.listed.has(LOCK)).toBe(false);
  expect([mail.onUpdated, mail.onMoved, mail.onDeleted].map((event) => event.listeners.length)).toEqual([0, 0, 0]);
}

beforeEach(() => {
  vi.useFakeTimers();
  mail = new FakeMail();
  vi.stubGlobal("browser", mail.api);
  warn.mockReset();
  lock = new MailLock();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the lock of new mail for other add-ons", () => {
  it("is on a message until it is decided, next to the tags that are there", async () => {
    mail.add(1, ["$label1", "lock2.0"]);
    lock.put([1]);
    await soon();
    expect(mail.tags(1)).toEqual(["$label1", "lock2.0", LOCK]);
    await later();
    expect(mail.tags(1)).toContain(LOCK);
    lock.release(1);
    await later();
    expect(mail.tags(1)).toEqual(["$label1", "lock2.0"]);
    expectClean();
    expect(warn).not.toHaveBeenCalled();
  });

  it("is not put on a message that was decided before", async () => {
    mail.add(1);
    lock.release(1);
    lock.put([1]);
    await later();
    expectClean();
  });

  it("goes with a message that is moved, and comes off where it is then", async () => {
    mail.add(1, ["$label1"]);
    lock.put([1]);
    await later();
    // Decided, while the server has not moved it yet: whoever waits must not take it for a message that stays.
    lock.release(1, true);
    await later();
    expect(mail.tags(1)).toContain(LOCK);
    mail.move(1, 2);
    await later();
    expect(mail.tags(2)).toEqual(["$label1"]);
    expectClean();
  });

  it("comes off as well when Thunderbird tells of the move before the decision is told", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    mail.move(1, 2);
    lock.release(1, true);
    await later();
    expectClean();
  });

  it("of another computer that is there already comes off too when the message is moved here", async () => {
    mail.add(1, [LOCK]);
    lock.put([1]);
    await later();
    lock.release(1, true);
    await later();
    mail.move(1, 2);
    await later();
    expect(mail.tags(2)).toEqual([]);
    expectClean();
  });

  it("is forgotten with a message that another computer took away", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    mail.messages.delete(1);
    mail.fire(mail.onDeleted, { id: null, messages: [header(1)] });
    await later();
    expect(mail.queries).toBe(0);
    expectClean();
  });

  it("is put on again when another add-on writes its tags over it", async () => {
    mail.add(1);
    lock.put([1]);
    await soon();
    mail.write(1, ["lock2.0"]);
    await later();
    expect(mail.tags(1).sort()).toEqual([LOCK, "lock2.0"]);
    lock.release(1);
    await soon();
    mail.write(1, ["lock2.0", LOCK]);
    await later();
    expect(mail.tags(1)).toEqual(["lock2.0"]);
    expectClean();
  });

  it("puts a tag back that came between its read and its write", async () => {
    mail.add(1);
    mail.between = () => mail.write(1, ["$label2"]);
    lock.put([1]);
    await later();
    expect(mail.tags(1).sort()).toEqual(["$label2", LOCK]);
    mail.between = () => mail.write(1, ["$label2", LOCK, "lock2.0"]);
    lock.release(1);
    await later();
    expect(mail.tags(1).sort()).toEqual(["$label2", "lock2.0"]);
    expectClean();
  });

  it("does not put back a tag that the user takes off", async () => {
    mail.add(1, ["$label1"]);
    lock.put([1]);
    await soon();
    mail.write(1, [LOCK]);
    await later();
    lock.release(1);
    await later();
    expect(mail.tags(1)).toEqual([]);
  });

  it("keeps the tag on the list until the last message is decided", async () => {
    mail.add(1);
    mail.add(2);
    lock.put([1, 2]);
    await later();
    lock.release(1);
    await later();
    expect(mail.tags(1)).toEqual([]);
    expect(mail.tags(2)).toEqual([LOCK]);
    lock.release(2);
    await later();
    expectClean();
  });

  it("left by a Thunderbird that was closed in the middle comes off at the next start", async () => {
    mail.add(1, ["$label1", LOCK]);
    mail.add(2, [LOCK], "Junk");
    mail.add(3);
    mail.listed.add(LOCK);
    await lock.takeLeftOver(async () => undefined);
    // New mail in the meantime is not taken for a message left over.
    lock.put([3]);
    await later();
    expect([1, 2, 3].map((id) => mail.tags(id))).toEqual([["$label1"], [], [LOCK]]);
    lock.release(3);
    await later();
    expectClean();
  });

  it("searches no folder at a start with nothing left over", async () => {
    const decide = vi.fn(async () => undefined);
    await lock.takeLeftOver(decide);
    expect(mail.queries).toBe(0);
    expect(decide).not.toHaveBeenCalled();
  });

  it("left over stays on until the messages are decided, and comes off each as soon as that one is", async () => {
    mail.add(1, [LOCK]);
    mail.add(2, [LOCK]);
    mail.add(3, [LOCK]);
    mail.listed.add(LOCK);
    let decided = (): void => undefined;
    const taken = lock.takeLeftOver(() => new Promise((resolve) => (decided = resolve)));
    await later();
    expect([1, 2, 3].map((id) => mail.tags(id))).toEqual([[LOCK], [LOCK], [LOCK]]);
    lock.release(1);
    lock.release(2, true);
    mail.move(2, 20);
    await later();
    expect([1, 20, 3].map((id) => mail.tags(id))).toEqual([[], [LOCK], [LOCK]]);
    decided();
    await taken;
    await later();
    expectClean();
  });

  it("left over comes off also when the messages cannot be decided", async () => {
    warn.mockImplementation(() => undefined);
    mail.add(1, [LOCK]);
    mail.listed.add(LOCK);
    await lock.takeLeftOver(async () => Promise.reject(new Error("no")));
    await later();
    expectClean();
  });

  it("is put back when something else wipes it before the decision, but not for ever", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    for (let wiped = 0; wiped < 3; wiped += 1) {
      mail.write(1, ["lock2.0"]);
      await later();
      expect(mail.tags(1)).toEqual(["lock2.0", LOCK]);
    }
    // Another computer that has decided takes it off, and keeps taking it off.
    mail.write(1, ["lock2.0"]);
    await later();
    expect(mail.tags(1)).toEqual(["lock2.0"]);
    lock.release(1);
    await later();
    mail.write(1, []);
    await later();
    expectClean();
  });

  it("is off every message, and its tag off the list, once it is stopped", async () => {
    mail.add(1);
    mail.add(2);
    lock.put([1, 2]);
    await soon();
    const stopped = lock.stop();
    await later();
    await stopped;
    expectClean();
  });

  it("only warns when Thunderbird refuses", async () => {
    mail.add(1);
    mail.api.messages.tags.create = async () => {
      throw new Error("no");
    };
    mail.api.messages.update = async () => {
      throw new Error("no");
    };
    warn.mockImplementation(() => undefined);
    lock.put([1]);
    await later();
    lock.release(1);
    await later();
    expect(warn).toHaveBeenCalled();
  });
});
