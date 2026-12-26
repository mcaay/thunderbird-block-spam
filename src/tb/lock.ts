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
//
// No decision waits for any of this, and what fails here is only warned about.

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

interface Held {
  /** Whether the message is to have the lock: until it is decided. */
  on: boolean;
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
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const warn = (error: unknown): void => console.warn("Block Spam: the lock of new mail for other add-ons", error);

/** Fails when the tag is not on Thunderbird's list. Changes nothing: to read the list would need a further permission. */
const isListed = (): Promise<void> => browser.messages.tags.update(LOCK, {});

export class MailLock {
  /** The messages that have the lock, are to get it or are losing it, by id. In memory only, see takeLeftOver. */
  private readonly held = new Map<number, Held>();
  /** Messages decided before their lock was asked for: they get none any more. */
  private readonly decided = new Set<number>();
  /** True while locks left over are being looked for. */
  private searching = false;
  /** Whether this page put the tag on Thunderbird's list. Changed by one step after the other, in `listing`. */
  private listed = false;
  private listing: Promise<void> = Promise.resolve();

  /** Locks messages that are about to be decided. */
  put(messageIds: readonly number[]): void {
    for (const id of messageIds) {
      if (!this.held.has(id) && !this.decided.has(id)) {
        this.hold(id, true);
      }
    }
  }

  /**
   * The message is decided, or left for a later check. The lock of one that was moved is not taken off here:
   * Thunderbird can show a message in its old folder until the server has moved it, and without its lock an add-on
   * that waits would take it for one that stays.
   */
  release(id: number, moved = false): void {
    this.decided.add(id);
    const item = this.held.get(id);
    if (item !== undefined) {
      item.on = false;
      item.gone ||= moved;
      void this.settle(id, item);
    } else if (this.searching && !moved) {
      this.hold(id, false); // One left over, see takeLeftOver.
    }
  }

  /**
   * Takes off the locks left by a page that was closed in the middle, with Thunderbird or alone. Called first when the
   * page starts. Only then is the tag still on Thunderbird's list, so no folder is searched otherwise. The messages
   * that have one may not be decided yet, and other add-ons still wait for them: `decide` does that first.
   */
  async takeLeftOver(decide: () => Promise<void>): Promise<void> {
    this.listing = this.listing.then(async () => {
      this.searching = await isListed().then(() => true, () => false);
    });
    await this.listing;
    if (!this.searching) {
      return;
    }
    // It stays on the list until the search is over: Thunderbird finds and changes only tags that are there.
    await this.list();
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

  /** Takes off every lock, and the tag from Thunderbird's list. What takes longer than two seconds goes on by itself. */
  async stop(): Promise<void> {
    for (const id of [...this.held.keys()]) {
      this.release(id);
    }
    for (let read = 0; read < READS && this.held.size > 0; read += 1) {
      await pause(CONFIRM_MS);
    }
    await this.list();
  }

  private hold(id: number, on: boolean): void {
    const item: Held = { on, running: false, written: !on, gone: false, write: null, lost: [], taken: [], again: 0 };
    this.held.set(id, item);
    void this.settle(id, item);
  }

  private drop(id: number): void {
    this.held.delete(id);
    void this.list();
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
      this.drop(id);
    } else if (!item.gone && !holds) {
      warn("the tags of a message do not hold");
    }
  }

  /** Puts the tag on Thunderbird's list, or takes it off it, as the messages held now need it. */
  private list(): Promise<void> {
    this.listing = this.listing
      .then(async () => {
        const needed = this.held.size > 0 || this.searching;
        if (needed === this.listed) {
          return;
        }
        this.listed = needed;
        // Not at the top level of the background as every other listener: they serve only the messages held by this
        // page, and Thunderbird would start the page for every message that is read, moved or deleted.
        const { messages } = browser;
        if (needed) {
          messages.onUpdated.addListener(this.onUpdated);
          messages.onMoved.addListener(this.onMoved);
          messages.onDeleted.addListener(this.onDeleted);
          await messages.tags.create(LOCK, LOCK, COLOR).catch(isListed);
        } else {
          messages.onUpdated.removeListener(this.onUpdated);
          messages.onMoved.removeListener(this.onMoved);
          messages.onDeleted.removeListener(this.onDeleted);
          await messages.tags.delete(LOCK);
        }
      })
      .catch(warn);
    return this.listing;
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
      .then((messages) => messages.filter(({ id }) => this.held.has(id)).forEach(({ id }) => this.drop(id)))
      .catch(warn);
  };
}
