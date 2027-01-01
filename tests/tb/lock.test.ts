import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCK_ALARM, MailLock } from "../../src/tb/lock";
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

  /** What outlives the page. */
  session: Record<string, unknown> = {};
  alarms = 0;
  private alarm: ReturnType<typeof setTimeout> | undefined;
  /** What the alarm wakes: the page as it is then. */
  wake = (): void => void lock.look();

  readonly api = {
    runtime: { getPlatformInfo: async () => ({}) },
    storage: { session: { get: async (key: string) => ({ [key]: this.session[key] }), set: async (items: object) => void Object.assign(this.session, structuredClone(items)) } },
    alarms: {
      create: (name: string, { delayInMinutes }: { delayInMinutes: number }) => {
        expect(name).toBe(LOCK_ALARM);
        this.alarms += 1;
        clearTimeout(this.alarm);
        this.alarm = setTimeout(() => this.wake(), delayInMinutes * 60_000);
      },
    },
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

const minutes = (count: number): Promise<unknown> => vi.advanceTimersByTimeAsync(count * 60_000);

/** No message has the lock, and after some minutes the user does not see its tag and nothing listens any more. */
async function expectClean(): Promise<void> {
  const none = (): void => expect([...mail.messages.values()].flatMap(({ tags }) => tags)).not.toContain(LOCK);
  none();
  await minutes(4);
  none();
  expect(mail.listed.has(LOCK)).toBe(false);
  expect([mail.onUpdated, mail.onMoved, mail.onDeleted].map((event) => event.listeners.length)).toEqual([0, 0, 0]);
}

/** The page is closed, and the next one starts as Thunderbird starts it. */
function restart(decide = async (): Promise<void> => undefined): Promise<void> {
  mail.onUpdated.listeners.length = mail.onMoved.listeners.length = mail.onDeleted.listeners.length = 0;
  lock = new MailLock();
  return lock.takeLeftOver(decide);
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
    await expectClean();
    expect(warn).not.toHaveBeenCalled();
  });

  it("is not put on a message that was decided before", async () => {
    mail.add(1);
    lock.release(1);
    lock.put([1]);
    await later();
    await expectClean();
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
    await expectClean();
  });

  it("comes off as well when Thunderbird tells of the move before the decision is told", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    mail.move(1, 2);
    lock.release(1, true);
    await later();
    await expectClean();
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
    await expectClean();
  });

  it("is forgotten with a message that another computer took away", async () => {
    mail.add(1);
    lock.put([1]);
    await later();
    mail.messages.delete(1);
    mail.fire(mail.onDeleted, { id: null, messages: [header(1)] });
    await later();
    expect(mail.queries).toBe(0);
    await expectClean();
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
    await expectClean();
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
    await expectClean();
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
    expect(steps).toEqual(["message "]); // Not before the change has held for some minutes.
    await minutes(2);
    expect(steps).toEqual(["message "]);
    await minutes(2);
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
    await expectClean();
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
    await expectClean();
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
    await expectClean();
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
    await minutes(4);
    expect(left).toEqual([[]]);
    await expectClean();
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
    await restart();
    await later();
    await expectClean();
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
    await expectClean();
  });

  it("left over comes off also when the messages cannot be decided", async () => {
    warn.mockImplementation(() => undefined);
    mail.add(1, [LOCK]);
    mail.listed.add(LOCK);
    await lock.takeLeftOver(async () => Promise.reject(new Error("no")));
    await later();
    await expectClean();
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
    await expectClean();
  });

  describe("on a slow server", () => {
    /** The server carries out the lock late and tells Thunderbird, which shows it again. */
    const back = (id = 1): void => mail.write(id, [...mail.tags(id), LOCK]);
    const decided = async (): Promise<void> => {
      mail.add(1, ["$label1"]);
      lock.put([1]);
      await soon();
      lock.release(1);
      await later();
      expect(mail.tags(1)).toEqual(["$label1"]);
    };

    it.each([1, 20, 120])("comes off again when it is back after %s seconds", async (seconds) => {
      await decided();
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      expect(mail.listed.has(LOCK)).toBe(true);
      back();
      await minutes(2.8);
      expect(mail.tags(1)).toEqual(["$label1"]);
      await minutes(3);
      expect(mail.queries).toBe(0);
      await expectClean();
      expect(warn).not.toHaveBeenCalled();
    });

    it("comes off although an older answer hid it when the message was decided", async () => {
      mail.add(1);
      lock.put([1]);
      await later();
      const message = mail.messages.get(1);
      if (message !== undefined) {
        message.tags = [];
      }
      lock.release(1);
      await soon();
      back();
      await vi.advanceTimersByTimeAsync(6000);
      expect(mail.tags(1)).toEqual([]);
      await expectClean();
    });

    it("comes off the copy of a message that was moved", async () => {
      mail.add(1);
      lock.put([1]);
      await later();
      lock.release(1, true);
      mail.move(1, 2);
      await later();
      back(2);
      await vi.advanceTimersByTimeAsync(6000);
      expect(mail.tags(2)).toEqual([]);
      mail.move(2, 3, "Clients"); // By the user, while it is still looked at.
      await soon();
      back(3);
      await vi.advanceTimersByTimeAsync(6000);
      expect(mail.tags(3)).toEqual([]);
      await expectClean();
    });

    it("comes off also when the page was asleep meanwhile, without a search", async () => {
      await decided();
      await vi.advanceTimersByTimeAsync(10_000);
      const decide = vi.fn(async () => undefined);
      mail.wake = () => void restart(decide).then(() => lock.look());
      back();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mail.tags(1)).toEqual(["$label1"]);
      back();
      await minutes(3);
      expect(mail.tags(1)).toEqual(["$label1"]);
      await minutes(3);
      expect(mail.queries).toBe(0);
      expect(decide).not.toHaveBeenCalled();
      await expectClean();
    });

    it("is searched for when the page was closed with a message that was not decided", async () => {
      await decided();
      mail.add(2);
      lock.put([2]);
      await later();
      const decide = vi.fn(async () => undefined);
      await restart(decide);
      await later();
      expect(decide).toHaveBeenCalledOnce();
      expect(mail.queries).toBe(1);
      await expectClean();
    });

    it("stays on a message that got a new one on purpose, until that is decided", async () => {
      await decided();
      await restart();
      lock.put([1]);
      await minutes(4);
      expect(mail.tags(1)).toEqual(["$label1", LOCK]);
      expect(mail.listed.has(LOCK)).toBe(true);
      lock.release(1);
      await later();
      back();
      await vi.advanceTimersByTimeAsync(6000);
      expect(mail.tags(1)).toEqual(["$label1"]);
      await expectClean();
    });

    it("stays on when it is put on anew while the last one is just coming off", async () => {
      await decided();
      await restart();
      back();
      mail.between = () => lock.put([1]);
      await vi.advanceTimersByTimeAsync(6000);
      expect(mail.tags(1)).toEqual(["$label1", LOCK]);
      lock.release(1);
      await later();
      await expectClean();
    });

    it("is left to another computer that wants it there for good", async () => {
      await decided();
      const writes = vi.fn();
      mail.onUpdated.addListener((_message: unknown, { tags }: { tags: string[] }) => {
        if (!tags.includes(LOCK)) {
          writes();
          setTimeout(() => back(), 1000);
        }
      });
      back();
      await minutes(30);
      expect(writes.mock.calls.length).toBeLessThanOrEqual(8);
      expect(mail.listed.has(LOCK)).toBe(false);
    });

    it("is no longer looked for on a message that is gone", async () => {
      await decided();
      mail.messages.delete(1);
      mail.fire(mail.onDeleted, { id: null, messages: [header(1)] });
      await later();
      expect(mail.listed.has(LOCK)).toBe(false);
    });

    it("wakes the page three times for many messages, not for each", async () => {
      const ids = Array.from({ length: 50 }, (_, id) => id + 1);
      ids.forEach((id) => mail.add(id));
      lock.put(ids);
      await later();
      ids.forEach((id) => lock.release(id));
      await minutes(5);
      expect(mail.alarms).toBeLessThanOrEqual(4);
      await expectClean();
    });
  });

  describe("of a message that waits for the next check", () => {
    beforeEach(async () => {
      mail.add(1, ["$label1"]);
      lock.put([1]);
      await later();
      lock.postpone(1);
      lock.leave(1); // The work of the check that left it is over.
    });

    it("stays on until that check has decided it, however long that takes", async () => {
      await minutes(4);
      expect(mail.tags(1)).toEqual(["$label1", LOCK]);
      lock.put([1], true);
      await minutes(4);
      expect(mail.tags(1)).toEqual(["$label1", LOCK]);
      lock.release(1);
      await later();
      await expectClean();
    });

    it("comes off when it is five minutes old, once for all checks", async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 3100);
      expect(mail.tags(1)).toContain(LOCK);
      await later();
      expect(mail.tags(1)).toEqual(["$label1"]);
      await minutes(1);
      // The next check takes it up, and leaves it again.
      lock.put([1], true);
      await later();
      expect(mail.tags(1)).toContain(LOCK);
      lock.postpone(1);
      await later();
      await expectClean();
    });

    it("has its five minutes once also when the page was closed meanwhile", async () => {
      await minutes(6);
      await restart();
      lock.put([1], true);
      await later();
      expect(mail.tags(1)).toContain(LOCK);
      lock.postpone(1);
      await later();
      await expectClean();
    });

    it("is put back when somebody wipes it", async () => {
      await minutes(1);
      mail.write(1, ["$label1", "lock2.0"]);
      await later();
      expect(mail.tags(1)).toEqual(["$label1", "lock2.0", LOCK]);
      lock.release(1);
      await later();
      await expectClean();
    });

    it("comes off where the message is once the user moves it", async () => {
      await minutes(1);
      mail.move(1, 11, "Archive");
      await later();
      expect(mail.tags(11)).toEqual(["$label1"]);
      await expectClean();
      await minutes(5);
      expect(mail.tags(11)).toEqual(["$label1"]);
    });

    it.each(["stop", "stopWaiting"] as const)("comes off with %s", async (how) => {
      void lock[how]();
      await later();
      await expectClean();
    });

    it("stays on over the search of a page that starts anew, when the check leaves it once more", async () => {
      await restart(async () => {
        lock.put([1], true);
        await later();
        lock.postpone(1);
      });
      await minutes(1);
      expect(mail.tags(1)).toEqual(["$label1", LOCK]);
      await minutes(5);
      await expectClean();
    });
  });

  it("is on a message again that was let go before, when a check goes through it", async () => {
    mail.add(1);
    lock.release(1);
    lock.put([1]);
    await later();
    expect(mail.tags(1)).toEqual([]);
    lock.put([1], true);
    await later();
    expect(mail.tags(1)).toEqual([LOCK]);
    lock.release(1);
    await later();
    await expectClean();
  });

  it("is off every message, and its tag off the list, once it is stopped", async () => {
    mail.add(1);
    mail.add(2);
    lock.put([1, 2]);
    await soon();
    const stopped = lock.stop();
    await later();
    await stopped;
    await expectClean();
  });

  it("is put on Thunderbird's list again after that failed once", async () => {
    mail.add(1);
    mail.add(2);
    const { tags } = mail.api.messages;
    const { create, update } = tags;
    tags.create = async () => Promise.reject(new Error("no"));
    tags.update = async () => Promise.reject(new Error("no"));
    warn.mockImplementation(() => undefined);
    lock.put([1]);
    await soon();
    const again = vi.fn(create);
    Object.assign(tags, { create: again, update });
    lock.put([2]);
    await soon();
    expect(again).toHaveBeenCalled();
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
