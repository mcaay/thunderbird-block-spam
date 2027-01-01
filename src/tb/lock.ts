// The numbered lock, an open convention among add-ons that handle new mail, so that each waits for the ones before it.
// Block Spam is `lock1.0`, the lowest number, and waits for nobody; any other add-on takes a number of its own.
//
// - An add-on tags a new message with the name of its lock at once, and takes the tag off when it is done.
// - One with a higher number waits a second for the locks to appear, and then until no lower one is on the message. A
//   message that is gone from its folder by then was moved away, for example as spam, and is not for it any more.
// - Thunderbird writes the tags of a message as a whole list, so two add-ons can wipe each other's: each reads them
//   again after a moment and repeats until its change holds.
// - Thunderbird only takes a tag that is on its list of tags. The user is not to see this one there, so it is on the
//   list only while a message has it: first the tag goes from the message, and once that holds, it goes from the list.
//   The other way round Thunderbird would not notice that a message lost it, and its open window would go on showing it.
// - A slow server may carry out the first change of a tag after the second, and an older answer of it hides a tag that it
//   puts on later. So each message is looked at for some minutes more, and for so long the tag stays on the list.
// - A message whose decision waits for a check within the next minutes keeps its lock, but not for longer than the others
//   wait for one.
//
// No decision waits for any of this, and what fails here is only warned about.

import { hold as stayAwake } from "./keepAlive";
import { collect, messagePages } from "./mail";

export const LOCK = "lock1.0";
/** Thunderbird draws a tagged row in the color of the tag: a gray that can be read in the light and the dark theme. */
const COLOR = "#808080";
const CONFIRM_MS = 100;
/** How often the tags of a message are read at most until they hold. */
const READS = 20;
/**
 * How often a lock that went away before the decision is put back: another add-on that wrote its own tag at the same
 * time, or an answer of the server that was older than the tag, wiped it. Not more often: on a shared mailbox another
 * computer that has decided takes it off, and is right.
 */
const PUT_BACK = 3;

/** So long after it was put on, a lock counts as left behind for the others: a message that waits loses it by then. */
const LONGEST_MS = 5 * 60_000;

/** Looks at a message that has lost its lock are due after about 5 seconds, 30 seconds and 3 minutes: the time from one to the next. */
const LOOKS_MS = [5_000, 25_000, 150_000];
/** A lock that is back is taken off, and the same look repeated, at most so often: another computer may want it there. */
const REPEATED = 5;
/** Wakes the background page for the next look, see MailLock.look. */
export const LOCK_ALARM = "lock";
/** In the storage of the session, which outlives the background page as the ids of the messages do. */
const SESSION_KEY = "lock";

/** A message that has lost its lock: which look is next, when, and how often the lock was back. */
interface Watched {
  look: number;
  at: number;
  back: number;
}

/** What the page was doing when it was closed. `open`: messages had the lock or were losing it. `until`: see MailLock. */
interface Stored {
  open: boolean;
  watched: [number, Watched][];
  until?: [number, number][]; // Not from an earlier version in the same session.
}

interface Held {
  /** Whether the message is to have the lock: until it is decided. */
  on: boolean;
  /** When it got the lock. */
  since: number;
  /** Ends the wait for a later check, and null while there is none, see MailLock.postpone. */
  wait: (() => void) | null;
  /** Its tags are being brought in line. */
  running: boolean;
  /** The lock is on it on the server, or can be: it was written, or was there already, from another computer. */
  written: boolean;
  /** It is gone from its folder: a lock that was written went with it, and comes off where it is now (see onMoved). */
  gone: boolean;
  /** The write whose change Thunderbird has not told yet: the tags as read right before it, and whether it leaves the lock on. */
  write: { before: readonly string[]; on: boolean } | null;
  /** Tags that write took off without having read them: the user or another add-on put them on in between. */
  lost: string[];
  /** Tags that write puts back because it had read them: somebody took them off in between. */
  taken: string[];
  /** How often the lock was put back, see PUT_BACK. */
  again: number;
  /** Whether the looks at the message begin once the lock is off: not when a look found it. */
  watch: boolean;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const warn = (error: unknown): void => console.warn("Block Spam: the lock of new mail for other add-ons", error);

/** Fails when the tag is not on Thunderbird's list. Changes nothing: to read the list would need a further permission. */
const isListed = (): Promise<void> => browser.messages.tags.update(LOCK, {});

export class MailLock {
  /** The messages that have the lock, are to get it or are losing it, by id. In memory only, see takeLeftOver. */
  private readonly held = new Map<number, Held>();
  /** Messages that have lost their lock and may get it back from the server, by id. */
  private readonly watched = new Map<number, Watched>();
  /** Until when a message that waits for a later check may keep its lock, by id. Kept until it is decided, so that each has this time once. */
  private readonly until = new Map<number, number>();
  /** What the storage of the session has, and when the alarm is set for. */
  private stored = "";
  private alarm = 0;
  /** Messages decided before their lock was asked for: they get none any more, unless a check goes through them again. */
  private readonly decided = new Set<number>();
  /** True while locks left over are being looked for. */
  private searching = false;
  /** Whether this page put the tag on Thunderbird's list. Changed by one step after the other, in `listing`. */
  private listed = false;
  private listing: Promise<void> = Promise.resolve();

  /**
   * Locks messages that are about to be decided. One that is still looked at for its last lock gets a new one. `open`:
   * they are known to be undecided, whatever was told of them before.
   */
  put(messageIds: readonly number[], open = false): void {
    if (open) {
      messageIds.forEach((id) => this.decided.delete(id));
    }
    for (const id of messageIds.filter((one) => !this.decided.has(one))) {
      this.watched.delete(id);
      const item = this.held.get(id);
      item?.wait?.(); // It is decided now, however long that takes.
      if (item === undefined) {
        this.hold(id, true);
      } else if (!item.on) {
        item.on = item.watch = true;
        item.since = Date.now();
        void this.settle(id, item);
      }
    }
  }

  /** The message is decided, or waits for a check that is too far away. The lock of one that was moved is not taken off here:
   * Thunderbird can show a message in its old folder until the server has moved it, and without its lock an add-on
   * that waits would take it for one that stays.
   */
  release(id: number, moved = false): void {
    this.decided.add(id);
    this.until.delete(id);
    const item = this.held.get(id);
    if (item !== undefined) {
      item.wait?.();
      item.on = false;
      item.gone ||= moved;
      void this.settle(id, item);
    } else if (this.searching && !moved) {
      this.hold(id, false); // One left over, see takeLeftOver.
    }
  }

  /**
   * A check within the next minutes decides the message: its lock stays on until then, and at most until it is
   * LONGEST_MS old. The page stays awake for that: asleep it would not hear when the user moves the message.
   */
  postpone(id: number): void {
    const item = this.held.get(id);
    if (item?.on !== true) {
      return;
    }
    const until = this.until.get(id) ?? item.since + LONGEST_MS;
    this.until.set(id, until);
    item.wait?.();
    const sleep = stayAwake();
    const timer = setTimeout(
      () => {
        item.wait?.();
        item.on = false;
        void this.settle(id, item);
      },
      Math.max(until - Date.now(), 0),
    );
    item.wait = () => {
      clearTimeout(timer);
      sleep();
      item.wait = null;
    };
    void this.list();
  }

  /** Whoever wanted to decide the message is through with its work: it loses its lock, unless it waits for a later check. */
  leave(id: number): void {
    if (this.until.has(id)) {
      this.postpone(id);
    } else {
      this.release(id);
    }
  }

  /** No later check comes: takes the lock off the messages that wait for one. */
  stopWaiting(): void {
    for (const id of [...this.until.keys()]) {
      this.release(id);
    }
  }

  /**
   * Takes off the locks left by a page that was closed in the middle, with Thunderbird or alone. Called first when the
   * page starts. Only then is the tag still on Thunderbird's list, so no folder is searched otherwise, and none either
   * when that page had only messages left to look at: this one goes on with them. The messages that have a lock may not
   * be decided yet, and other add-ons still wait for them: `decide` does that first.
   */
  async takeLeftOver(decide: () => Promise<void>): Promise<void> {
    this.listing = this.listing.then(async () => {
      const before = await browser.storage.session.get(SESSION_KEY).then(({ [SESSION_KEY]: value }) => value as Stored | undefined, () => undefined);
      before?.until?.forEach(([id, until]) => this.until.set(id, until));
      if (!(await isListed().then(() => true, () => false))) {
        return;
      }
      before?.watched.forEach(([id, item]) => this.held.has(id) || this.watched.set(id, item));
      this.searching = before?.open !== false;
      this.listed = true;
      this.listen(true);
    });
    await this.listing;
    await this.list();
    if (!this.searching) {
      return;
    }
    // The tag stays on the list until the search is over: Thunderbird finds and changes only tags that are there.
    await decide().catch(warn);
    try {
      for await (const page of messagePages(await browser.messages.query({ tags: { mode: "any", tags: { [LOCK]: true } } }))) {
        for (const { id } of page) {
          if (!this.held.has(id)) {
            this.hold(id, false);
          }
        }
      }
    } catch (error) {
      warn(error);
      return; // The tag stays on the list, so the next start searches again.
    }
    this.searching = false;
    await this.list();
  }

  /** For LOCK_ALARM: looks at the messages whose turn it is, and takes the lock off those that have it again. */
  async look(): Promise<void> {
    await this.listing;
    for (const [id, item] of [...this.watched]) {
      if (item.at > Date.now() + CONFIRM_MS) {
        continue;
      }
      const tags = await browser.messages.get(id).then((message) => message.tags ?? [], () => null);
      if (this.watched.get(id) !== item) {
        continue; // It has got a new lock on purpose, or was moved.
      }
      const isBack = tags?.includes(LOCK) === true;
      if (isBack && !this.held.has(id)) {
        this.hold(id, false, false);
      }
      if (isBack && item.back < REPEATED) {
        item.back += 1;
      } else {
        item.look += 1;
      }
      const next = LOOKS_MS[item.look];
      if (tags === null || next === undefined) {
        this.watched.delete(id);
      } else {
        item.at = Date.now() + next;
      }
    }
    await this.list();
  }

  /** Takes off every lock. What takes longer than two seconds goes on by itself, and so do the looks at the messages. */
  async stop(): Promise<void> {
    for (const id of [...this.held.keys()]) {
      this.release(id);
    }
    for (let read = 0; read < READS && this.held.size > 0; read += 1) {
      await pause(CONFIRM_MS);
    }
    await this.list();
  }

  private hold(id: number, on: boolean, watch = true): void {
    const item: Held = { on, since: Date.now(), wait: null, running: false, written: !on, gone: false, write: null, lost: [], taken: [], again: 0, watch };
    this.held.set(id, item);
    void this.settle(id, item);
  }

  private drop(id: number): void {
    this.held.get(id)?.wait?.();
    this.held.delete(id);
    void this.list();
  }

  private watch(id: number): void {
    if (!this.watched.has(id)) {
      this.watched.set(id, { look: 0, at: Date.now() + (LOOKS_MS[0] ?? 0), back: 0 });
    }
  }

  /** Brings the lock of a message in line with `on`: reads its tags, writes them when they differ, and reads again until they hold. */
  private async settle(id: number, item: Held): Promise<void> {
    if (item.running) {
      return; // The round that runs sees the change.
    }
    item.running = true;
    await this.list();
    let holds = false;
    for (let read = 0; read < READS && !item.gone && !holds; read += 1) {
      if (read > 0) {
        await pause(CONFIRM_MS);
      }
      const tags = await browser.messages.get(id).then((message) => message.tags ?? [], () => null);
      item.gone ||= tags === null;
      if (tags === null || item.gone) {
        break;
      }
      const lost = item.lost.splice(0).filter((tag) => !tags.includes(tag));
      const taken = item.taken.splice(0).filter((tag) => tags.includes(tag));
      item.write = null;
      item.written ||= tags.includes(LOCK);
      if (tags.includes(LOCK) !== item.on || lost.length > 0 || taken.length > 0) {
        item.write = { before: tags, on: item.on };
        item.written = true;
        // Not awaited: Thunderbird answers once it has seen the change, which never comes for a message that is moved
        // at the same time. The next read tells.
        void browser.messages.update(id, { tags: [...tags.filter((tag) => tag !== LOCK && !taken.includes(tag)), ...lost, ...(item.on ? [LOCK] : [])] }).catch(() => undefined);
      } else {
        holds = read > 0;
      }
    }
    item.running = false;
    if (item.gone ? !item.written : holds && !item.on) {
      if (!item.gone && item.written && item.watch) {
        this.watch(id);
      }
      this.drop(id);
    } else if (!item.gone && !holds) {
      warn("the tags of a message do not hold");
    }
  }

  /** Puts the tag on Thunderbird's list, or takes it off it, as the messages need it now, and notes which these are. */
  private list(): Promise<void> {
    this.listing = this.listing
      .then(async () => {
        const open = this.held.size > 0 || this.searching;
        const needed = open || this.watched.size > 0;
        const changed = needed !== this.listed;
        if (needed) {
          await this.keep({ open, watched: [...this.watched], until: [...this.until] });
        }
        if (!changed) {
          return;
        }
        this.listen(needed);
        const { tags } = browser.messages;
        await (needed ? tags.create(LOCK, LOCK, COLOR).catch(isListed) : tags.delete(LOCK));
        this.listed = needed; // Only now: what failed is tried again with the next message.
      })
      .catch(warn);
    return this.listing;
  }

  /** Notes for the next page what this one is doing, and has it started for the next look. */
  private async keep(now: Stored): Promise<void> {
    const text = JSON.stringify(now);
    if (text !== this.stored) {
      this.stored = text;
      await browser.storage.session.set({ [SESSION_KEY]: JSON.parse(text) as Stored }).catch(warn);
    }
    const next = Math.min(...now.watched.map(([, { at }]) => at));
    if (Number.isFinite(next) && next !== this.alarm) {
      this.alarm = next;
      await browser.alarms.create(LOCK_ALARM, { delayInMinutes: Math.max(next - Date.now(), CONFIRM_MS) / 60_000 });
    }
  }

  /**
   * Not at the top level of the background as every other listener: they serve only the messages this page knows, and
   * Thunderbird would start the page for every message that is read, moved or deleted.
   */
  private listen(on: boolean): void {
    const { onUpdated, onMoved, onDeleted } = browser.messages;
    if (on) {
      onUpdated.addListener(this.onUpdated);
      onMoved.addListener(this.onMoved);
      onDeleted.addListener(this.onDeleted);
    } else {
      onUpdated.removeListener(this.onUpdated);
      onMoved.removeListener(this.onMoved);
      onDeleted.removeListener(this.onDeleted);
    }
  }

  /**
   * Notes what a write did to the tags of others because they were changed after its read, and the next round makes it
   * good. Only until Thunderbird tells of the lock that this write put on or took off: whatever changes after that,
   * somebody else has changed, and it stays so. And puts the lock back when something else wiped it before the message
   * is decided.
   */
  private readonly onUpdated = (message: tb.MessageHeader, changed: { tags?: string[] }, old: { tags?: string[] }): void => {
    const item = this.held.get(message.id);
    if (item?.write && changed.tags !== undefined) {
      const { tags } = changed;
      const { before, on } = item.write;
      for (const tag of (old.tags ?? []).filter((one) => one !== LOCK && !tags.includes(one))) {
        (before.includes(tag) ? item.taken : item.lost).push(tag);
      }
      if (tags.includes(LOCK) === on) {
        item.write = null;
      }
    }
    if (item?.on === true && !item.running && changed.tags?.includes(LOCK) === false && item.again < PUT_BACK) {
      item.again += 1;
      void this.settle(message.id, item);
    }
  };

  /** Block Spam or the user moved messages: a lock that went along comes off where the message is now. */
  private readonly onMoved = (from: tb.MessageList, to: tb.MessageList): void => {
    void Promise.all([collect(from), collect(to)])
      .then(([originals, copies]) => {
        for (const [index, { id }] of originals.entries()) {
          const item = this.held.get(id);
          const copy = copies[index];
          if (item !== undefined) {
            item.gone = true;
            this.drop(id);
            if (copy !== undefined) {
              this.hold(copy.id, false);
            }
          } else if (this.watched.has(id) && copy !== undefined) {
            this.watch(copy.id);
          }
          if (this.watched.delete(id)) {
            void this.list();
          }
        }
      })
      .catch(warn);
  };

  /**
   * Gone from its folder: deleted for good, or moved on another computer or a phone. Where it is then is not told, so a
   * lock that went along stays on it: to search every folder for each such message would cost too much.
   */
  private readonly onDeleted = (list: tb.MessageList): void => {
    void collect(list)
      .then((messages) =>
        messages.forEach(({ id }) => {
          if (this.watched.delete(id) || this.held.has(id)) {
            this.drop(id);
          }
        }),
      )
      .catch(warn);
  };
}
