// What Block Spam, AI Translator and AI Responder, three add-ons of the same owner, tell each other. The agreement is in
// docs/together.md. Each answers from its own data, only to the two others, and whoever asks waits only for a moment.

import type { Barred } from "../core/decision";
import type { Mentioned } from "../core/mentioned";
import { type Elsewhere, entryOf } from "./elsewhere";

/** The two others: their ids, as Thunderbird knows them, and their names. */
const NAMES: Readonly<Record<string, string>> = {
  "ai-translator@mcaay.github.io": "AI Translator",
  "ai-responder@thunderbird-ai-responder": "AI Responder",
};
const IDS = Object.keys(NAMES);

/** How long an answer is waited for. */
const LONGEST_MS = 3000;
/** One that did not answer is not asked again so soon: a hundred messages would wait one after the other. */
const QUIET_MS = 10_000;
/** One that was there a moment ago and now looks missing may only be starting or updating: it is asked again after this. */
const AGAIN_MS = 1000;
/** The settings page asks who is there on every look at it: not more often than this. */
const LOOK_MS = 30_000;

export const isOther = (id: string | undefined): id is string => id !== undefined && Object.hasOwn(NAMES, id);
export const nameOf = (id: string): string => NAMES[id] ?? id;

/** As stored: whatever is not the id of one of the two others is left out. */
export const readOthers = (value: unknown): string[] => (Array.isArray(value) ? IDS.filter((id) => value.includes(id)) : []);

/**
 * - missing: not installed, switched off, or too old to listen. Thunderbird says so at once.
 * - unknown: it is there, and does not know the message.
 * - silent: it is there and gave no answer in time, or none that makes sense.
 */
type Said = "missing" | "unknown" | "silent" | Record<string, unknown>;

/** It says that it excludes nobody at all for this account. */
const excludesNobody = (said: Said): boolean => typeof said === "object" && said["excluded"] === false && said["none"] === true;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class Others {
  private readonly there = new Set<string>();
  /** Those that did not answer, and until when they are not asked again. */
  private readonly quiet = new Map<string, number>();
  private looked = 0;

  /** `changed`: another add-on came or went. `elsewhere`: what was excluded with one that is not installed here. */
  constructor(
    private readonly changed: () => void,
    private readonly elsewhere: Pick<Elsewhere, "entries">,
  ) {}

  /** The ids of those that are installed, as far as is known: a failed call tells when one is gone. */
  ids(): string[] {
    return IDS.filter((id) => this.there.has(id));
  }

  /** The ids of those that are not installed, as far as is known. */
  missing(): string[] {
    return IDS.filter((id) => !this.there.has(id));
  }

  names(): string[] {
    return this.ids().map(nameOf);
  }

  /** Who was there when Thunderbird was last open, so that new mail is locked from the first moment on. */
  remember(ids: readonly string[]): void {
    ids.forEach((id) => this.there.add(id));
  }

  /** It spoke to Block Spam, or answered. */
  heard(id: string): void {
    this.quiet.delete(id);
    this.note(id, true);
  }

  /** Says hello to both, so that they know of Block Spam and Block Spam of them. */
  async greet(): Promise<void> {
    this.looked = Date.now();
    await Promise.all(IDS.map((id) => this.ask(id, { type: "hello" })));
  }

  /** For the settings page: looks who is there, now and then. */
  async look(): Promise<void> {
    if (Date.now() - this.looked >= LOOK_MS) {
      await this.greet();
    }
  }

  /**
   * Whether one of the others excludes an address of a message, asked right before it goes to an AI service. First with
   * no address, whether they exclude anybody at all: otherwise the message is not searched, which can take a second. The
   * first address is the sender's: a version that knows only one address is asked about that one. A message whose text
   * could not be searched does not go while one of them is there that excludes somebody. For one that is not installed
   * the exclusions made with it on another computer count.
   */
  async exclusion(search: () => Promise<Mentioned>, accountId: string): Promise<Barred> {
    const question = { type: "isExcluded", accountId };
    const first = await Promise.all(IDS.map((id) => this.ask(id, { ...question, addresses: [] })));
    // Whatever else one says, also nothing: a version that does not know the question without an address is asked with them.
    const records = await Promise.all(IDS.map((id, index) => (first[index] === "missing" ? this.elsewhere.entries(id, accountId) : [])));
    if (first.every((said, index) => (said === "missing" ? records[index]?.length === 0 : excludesNobody(said)))) {
      return null;
    }
    const { addresses, partly } = await search();
    if (addresses.length === 0 && partly !== true) {
      return null;
    }
    let somebody = false;
    const all = await Promise.all(
      IDS.map(async (id, index): Promise<Barred> => {
        const by = nameOf(id);
        const known = records[index];
        if (first[index] === "missing" && known?.length !== 0) {
          if (!known) {
            return { is: "silent", by, elsewhere: true };
          }
          somebody = true;
          const entry = entryOf(addresses, known);
          return entry === null ? null : { is: "excluded", by, entry, elsewhere: true };
        }
        const said = await this.ask(id, { ...question, addresses, address: addresses[0] });
        if (((said === "missing" || said === "unknown") && said === first[index]) || excludesNobody(said)) {
          return null;
        }
        // One that answered a moment ago and is gone now, as while it is updated, has cleared nothing.
        if (said === "missing" || said === "unknown" || said === "silent" || typeof said["excluded"] !== "boolean") {
          return { is: "silent", by };
        }
        somebody = true;
        const { excluded, entry } = said;
        return excluded ? { is: "excluded", by, entry: typeof entry === "string" ? entry.slice(0, 320) : "" } : null;
      }),
    );
    return all.find((one) => one?.is === "excluded") ?? all.find((one) => one !== null) ?? (partly === true && somebody ? { is: "unread" } : null);
  }

  private note(id: string, there: boolean): void {
    if (this.there.has(id) !== there) {
      if (there) {
        this.there.add(id);
      } else {
        this.there.delete(id);
      }
      this.changed();
    }
  }

  private async ask(id: string, message: object): Promise<Said> {
    if ((this.quiet.get(id) ?? 0) > Date.now()) {
      return "silent";
    }
    const end = Date.now() + LONGEST_MS;
    let said = await this.once(id, message, end);
    if (said === "missing" && this.there.has(id)) {
      await pause(AGAIN_MS);
      said = await this.once(id, message, end);
    }
    this.note(id, said !== "missing");
    return said;
  }

  private async once(id: string, message: object, end: number): Promise<Said> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), end - Date.now());
    });
    try {
      const answer = await Promise.race([browser.runtime.sendMessage(id, message), late]);
      if (answer === "late") {
        this.quiet.set(id, Date.now() + QUIET_MS);
        return "silent";
      }
      this.quiet.delete(id);
      if (answer === undefined || answer === null) {
        return "unknown";
      }
      return typeof answer === "object" ? (answer as Record<string, unknown>) : "silent";
    } catch (error) {
      // Every other failure is one of an add-on that is there: its listener threw, or its page was closed.
      return /receiving end does not exist/i.test(String((error as Error | undefined)?.message ?? error)) ? "missing" : "silent";
    } finally {
      clearTimeout(timer);
    }
  }
}
