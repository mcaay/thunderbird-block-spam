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
  /** Runs once between the next write and the read of the tags before it. */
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
      // One event for the tags that go, and then one for those that come.
      const hidden = message.tags.filter((tag) => !this.listed.has(tag));
      const change = (tags: string[]): void => {
        const old = message.tags.filter((tag) => this.listed.has(tag));
        if (tags.length !== old.length) {
          message.tags = [...hidden, ...tags];
          this.fire(this.onUpdated, { id }, { tags }, { tags: old });
        }
      };
      change(message.tags.filter((tag) => this.listed.has(tag) && wanted.includes(tag)));
      change([...message.tags.filter((tag) => this.listed.has(tag)), ...wanted.filter((tag) => this.listed.has(tag) && !message.tags.includes(tag))]);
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
        return { id, tags };
      },
      update: async (id: number, { tags }: { tags: string[] }) => {
        const { between } = this;
        this.between = null;
        between?.();
        this.write(id, tags);
      },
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
        update: async (key: string) => {
          if (!this.listed.has(key)) {
            throw new Error("Specified key does not exist");
          }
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

  it.each([true, false])("does not put back a tag that somebody else puts on and takes off again right after its write (lock on: %s)", async (on) => {
    mail.add(1);
    lock.put([1]);
    if (!on) {
      await later();
      lock.release(1);
    }
    await soon();
    const now = on ? [LOCK] : [];
    expect(mail.tags(1)).toEqual(now);
    mail.write(1, [...now, "lock2.0"]);
    mail.write(1, now);
    await later();
    expect(mail.tags(1)).toEqual(now);
  });

  it.each([true, false])("takes off again what its write put back: a tag that somebody took off between its read and its write (lock on: %s)", async (on) => {
    mail.add(1, ["$label1", "lock2.0"]);
    if (!on) {
      lock.put([1]);
      await later();
    }
    mail.between = () => mail.write(1, on ? ["$label1"] : ["$label1", LOCK]);
    if (on) {
      lock.put([1]);
    } else {
      lock.release(1);
    }
    await later();
    expect(mail.tags(1)).toEqual(on ? ["$label1", LOCK] : ["$label1"]);
  });

  it("goes from the message before its tag goes from the list, so that Thunderbird can still show the change", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    const steps: string[] = [];
    mail.onUpdated.addListener((_message: unknown, { tags }: { tags: string[] }) => steps.push(`message ${tags.join()}`));
    const { delete: remove } = mail.api.messages.tags;
    mail.api.messages.tags.delete = async (key) => {
      steps.push(`list, on the message: ${mail.tags(1).join()}`);
      return remove(key);
    };
    lock.release(1);
    await soon();
    expect(steps).toEqual(["message "]); // Not before the change has held.
    await later();
    expect(steps).toEqual(["message ", "list, on the message: "]);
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

  it("left over is off every message before its tag goes from the list", async () => {
    mail.add(1, [LOCK]);
    mail.add(2, [LOCK]);
    mail.listed.add(LOCK);
    const { delete: remove } = mail.api.messages.tags;
    const left: string[][] = [];
    mail.api.messages.tags.delete = async (key) => {
      left.push([...mail.tags(1), ...mail.tags(2)]);
      return remove(key);
    };
    await lock.takeLeftOver(async () => undefined);
    await later();
    expect(left).toEqual([[]]);
    expectClean();
  });

  it("left over keeps its tag on the list when it cannot be searched for, so that the next start does it", async () => {
    warn.mockImplementation(() => undefined);
    mail.add(1, [LOCK]);
    mail.listed.add(LOCK);
    const { query } = mail.api.messages;
    mail.api.messages.query = async () => Promise.reject(new Error("no"));
    await lock.takeLeftOver(async () => undefined);
    await later();
    expect(mail.listed.has(LOCK)).toBe(true);
    mail.api.messages.query = query;
    mail.onUpdated.listeners.length = mail.onMoved.listeners.length = mail.onDeleted.listeners.length = 0;
    await new MailLock().takeLeftOver(async () => undefined);
    await later();
    expectClean();
  });

  it("stays on the list while a message does not lose it, also when the lock is stopped", async () => {
    warn.mockImplementation(() => undefined);
    mail.add(1);
    lock.put([1]);
    await later();
    const { update } = mail.api.messages;
    mail.api.messages.update = async () => undefined; // The server is slow.
    const stopped = lock.stop();
    await vi.advanceTimersByTimeAsync(1000);
    mail.api.messages.update = update;
    expect([mail.tags(1), mail.listed.has(LOCK)]).toEqual([[LOCK], true]);
    await later();
    await stopped;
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
