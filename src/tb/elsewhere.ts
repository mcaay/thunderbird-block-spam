// Exclusions made on another computer with the same mailbox, with an add-on that is not installed here: AI Translator and
// AI Responder each keep a record of all of theirs in their own IMAP folder (docs/together.md). Block Spam only reads it.

import { normalizeAddress, normalizeDomain } from "../core/address";
import { recordFolder } from "../core/folders";
import { UNREAD_MS } from "../core/recent";
import type { MessageInfo } from "../core/types";
import { withKeepAlive } from "./keepAlive";
import { collect, headersOf } from "./mail";

/** How the record of each add-on is known: by its author, as written, and the end of its Message-ID. */
interface Source {
  id: string;
  /** Of the add-on, and of its folder. */
  name: string;
  author: RegExp;
  messageId: RegExp;
}
const SOURCES: readonly Source[] = [
  { id: "ai-translator@mcaay.github.io", name: "AI Translator", author: /^"?AI Translator"?\s*:\s*;$/, messageId: /^<?[^<>\s]+@ai-translator>?$/ },
  { id: "ai-responder@thunderbird-ai-responder", name: "AI Responder", author: /^(?:"?AI Responder"? )?<?ai-responder@localhost>?$/, messageId: /^<?[^<>\s]+@ai-responder>?$/ },
];
const SUBJECT = "exclusions";
/** Every message that was delivered has one of these: a filter may have moved it there from outside. */
const DELIVERED = ["received", "return-path", "delivered-to"];

/** Far more than anybody excludes. What is larger is no record. */
const MAX_ENTRIES = 50_000;
const MAX_SIZE = 5_000_000;
/** So many messages with the subject and the ID of a record are read at one look, the newest first. */
const MAX_READ = 50;

/** What was read counts for so long without another look. Every check for missed mail, which runs every 5 minutes, looks too. */
const FRESH_MS = 10 * 60 * 1000;
/** How long a message waits for a look. */
const WAIT_MS = 5000;
/** The news of the folder is there when no message came or went for so long. The first time Thunderbird has to connect. */
const SETTLE_MS = 3000;
const FIRST_SETTLE_MS = 8000;
const STEP_MS = 250;
/** So often Thunderbird is asked to look into the folder: it may do so in vain, not only before it is connected. */
const NUDGE_MS = 1000;
/** A folder that keeps changing is read as it is after this. */
const LONGEST_MS = 60_000;
/**
 * One that nothing was ever read from counts as empty only after this: a new one looks so until Thunderbird loads it,
 * which it does by itself within a minute or two. Nothing tells an add-on sooner that it is empty (measured in
 * Thunderbird 153): no question about the folder or its messages reaches the server, and when Thunderbird has asked
 * the server itself and heard of no message, nothing an add-on can read changes. Only a tab that shows the folder
 * loads it, before the eyes of the user. So 15 seconds are a decision of the owner (2027-01-01): mail must not wait for
 * minutes, and exclusions in a folder that Thunderbird loads later than that count from the next look on, see FRESH_MS.
 */
const EMPTY_MS = 15_000;
/** A step that took longer than this was no waiting: the computer slept, and Thunderbird loaded nothing. */
const LONG_STEP_MS = 1000;
/** After a reading that failed the next one waits. */
const AGAIN_MS = 10_000;

/** In the storage of the session, because the background page starts many times in it: when each record was read last, and those that could not be. */
const SESSION_KEY = "elsewhereRead";
const SESSION_UNREAD = "elsewhereUnread";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const keyOf = (id: string, accountId: string): string => `${id} ${accountId}`;
const isEntry = (value: unknown): value is string => typeof value === "string" && value.length <= 320 && normalizedEntry(value) !== null;

function normalizedEntry(entry: string): string | null {
  return entry.includes("@") && !entry.trim().startsWith("@") ? normalizeAddress(entry) : normalizeDomain(entry);
}

/** As stored: whatever is not a list of entries is left out. */
export function readKnown(value: unknown): Map<string, string[]> {
  const record = typeof value === "object" && value !== null ? Object.entries(value) : [];
  return new Map(record.flatMap(([key, entries]) => (Array.isArray(entries) ? [[key, entries.filter(isEntry)]] : [])));
}

/** The entry an address belongs to: the address itself, or its domain or one above it. */
export function entryOf(addresses: readonly string[], entries: readonly string[]): string | null {
  const byForm = new Map(entries.map((entry) => [normalizedEntry(entry), entry]));
  for (const address of addresses) {
    let form = address;
    for (let next = address.lastIndexOf("@"); next >= 0; next = form.indexOf(".")) {
      const entry = byForm.get(form);
      if (entry !== undefined) {
        return entry;
      }
      form = form.slice(next + 1);
    }
  }
  return null;
}

/** The entries of a record, null when the message is none (from outside, or of another author), "broken" when the add-on wrote it and it cannot be understood. */
async function recordIn(source: Source, message: { id: number }): Promise<string[] | null | "broken"> {
  // As written: decoded, Thunderbird shows the author of AI Translator, a group without members, as nobody.
  const full = await browser.messages.getFull(message.id, { decrypt: false, decodeHeaders: false });
  const headers = headersOf(full);
  const only = (name: string): string => (headers[name] ?? []).map((value) => value.trim()).join();
  if (DELIVERED.some((name) => headers[name] !== undefined) || !source.author.test(only("from")) || !source.messageId.test(only("message-id"))) {
    return null;
  }
  const body = full.body ?? full.parts?.[0]?.body;
  if (body === undefined) {
    throw new Error("the text of a record could not be read");
  }
  try {
    const record = JSON.parse(body.trimEnd().split("\n").at(-1) ?? "") as { type?: unknown; entries?: unknown } | null;
    return record?.type === SUBJECT && Array.isArray(record.entries) && record.entries.length <= MAX_ENTRIES ? record.entries.filter(isEntry) : "broken";
  } catch {
    return "broken";
  }
}

/** The folder of the add-on in this account, see recordFolder. Of two the upper one, as the add-on itself takes it. */
async function folderOf(source: Source, accountId: string): Promise<tb.MailFolder | null> {
  const folders = (await browser.folders.query({ accountId, name: source.name })).filter((folder) => !folder.isVirtual && !folder.isUnified && !folder.isTag && recordFolder(folder.path) !== null);
  return folders.sort((a, b) => a.path.length - b.path.length)[0] ?? null;
}

/**
 * Makes Thunderbird look into a folder on the server, which it does for none by itself but the inbox: it does to write
 * a flag, also one that the message has already, and then sees what is new. An add-on can ask for it in no other way
 * without a further permission (seen in Thunderbird 153). Nothing changes on the message.
 */
async function bringNews(folder: tb.MailFolder, records: readonly MessageInfo[]): Promise<void> {
  const message = records.at(-1) ?? (await collect(await browser.messages.list(folder.id), 0))[0];
  if (message !== undefined) {
    // Not awaited: what comes of it is seen in the folder.
    void browser.messages.update(message.id, { read: message.read }).catch(() => undefined);
  }
}

export class Elsewhere {
  /** The entries by add-on and account, see keyOf. */
  private known = new Map<string, string[]>();
  /** When each was read last since Thunderbird started. */
  private read = new Map<string, number>();
  /**
   * Those without a folder at the last look. It is looked for at every message, which takes no time: Thunderbird knows
   * the folders of a new account only once it was connected, and the other computer may make the folder at any time.
   */
  private readonly absent = new Set<string>();
  private session: Promise<void> | null = null;
  /** What a message waited for in vain, and when the last one did: it is read until that works, see follow. */
  private readonly missed = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();
  /** Those that could not be read, with nothing known from before: nobody can tell who is excluded there. */
  private unread = new Set<string>();
  /** Until when one that failed is left alone. */
  private readonly failed = new Map<string, number>();

  /** `keep`: stores what is known. `ready`: what a message waited for in vain was read. */
  constructor(
    private readonly keep: (known: Record<string, string[]>) => Promise<void>,
    private readonly ready: () => void,
  ) {}

  remember(known: Map<string, string[]>): void {
    this.known = known;
  }

  /** For a reset: everything is read again, and a look that runs keeps nothing. */
  async forget(): Promise<void> {
    await this.load();
    this.known = new Map();
    this.read = new Map();
    this.unread = new Set();
    this.running.clear();
    await this.store();
  }

  /**
   * Who is excluded in this account with this add-on, as far as is known here. Null while its folder is there and was
   * not read yet since Thunderbird started: somebody may have been excluded meanwhile.
   */
  async entries(id: string, accountId: string): Promise<readonly string[] | null> {
    const key = keyOf(id, accountId);
    await this.load();
    // A reading that a message waited for in vain and that still runs is not waited for again: `ready` tells of its end.
    const pending = this.missed.has(key) && this.running.has(key);
    if (!pending && Date.now() - (this.read.get(key) ?? 0) >= FRESH_MS && (this.failed.get(key) ?? 0) <= Date.now()) {
      await Promise.race([this.look(id, accountId), pause(WAIT_MS)]);
    }
    if (!this.read.has(key) && !this.absent.has(key)) {
      this.follow(id, accountId);
      return null;
    }
    return this.known.get(key) ?? [];
  }

  /** The add-ons and accounts whose exclusions could not be read at the last look, with nothing known from before. */
  async notRead(): Promise<{ id: string; by: string; accountId: string }[]> {
    await this.load();
    return [...this.unread].flatMap((key) => SOURCES.filter(({ id }) => key.startsWith(keyOf(id, ""))).map(({ id, name }) => ({ id, by: name, accountId: key.slice(keyOf(id, "").length) })));
  }

  /** Whether a message waits for a record that is being read: `ready` follows. */
  awaited(): boolean {
    return this.missed.size > 0;
  }

  /** Reads what a message waited for in vain until it is known, and tells so. Not for longer than a message waits. */
  private follow(id: string, accountId: string): void {
    const key = keyOf(id, accountId);
    const followed = this.missed.has(key);
    this.missed.set(key, Date.now());
    if (followed) {
      return;
    }
    void withKeepAlive(async () => {
      while (Date.now() - (this.missed.get(key) ?? 0) < UNREAD_MS) {
        await this.look(id, accountId);
        if (this.read.has(key) || this.absent.has(key)) {
          this.missed.delete(key);
          this.ready();
          return;
        }
        await pause(AGAIN_MS);
      }
      this.missed.delete(key);
    });
  }

  /** Looks for news of the add-ons with these ids in every account. */
  async lookAll(ids: readonly string[]): Promise<void> {
    const accounts = ids.length === 0 ? [] : await browser.accounts.list(false);
    await Promise.all(accounts.flatMap((account) => ids.map((id) => this.look(id, account.id))));
  }

  /** Reads the record of an add-on in an account. Never rejects: what was known stays. */
  look(id: string, accountId: string): Promise<void> {
    const key = keyOf(id, accountId);
    const { known, read, running } = this;
    let run = running.get(key);
    if (run === undefined) {
      run = withKeepAlive(async () => {
        await this.load();
        const entries = await this.reading(id, accountId, !read.has(key), known.has(key)).catch((error: unknown) => {
          console.warn("Block Spam: exclusions made on another computer could not be read", error);
          this.failed.set(key, Date.now() + AGAIN_MS);
          return known.has(key) ? null : undefined; // The last known state counts.
        });
        if (this.known !== known || this.read !== read) {
          return;
        }
        if (entries === "absent" || entries === undefined) {
          const before = this.unread.size;
          if (entries === undefined) {
            this.unread.add(key);
          } else {
            this.unread.delete(key);
          }
          if (this.unread.size !== before) {
            await this.store();
          }
          return;
        }
        // Without a record nobody is excluded, unless one was read before.
        const now = entries ?? known.get(key) ?? [];
        if (JSON.stringify(now) !== JSON.stringify(known.get(key))) {
          known.set(key, now);
          await this.keep(Object.fromEntries(known));
        }
        read.set(key, Date.now());
        this.unread.delete(key);
        await this.store();
      })
        .catch((error: unknown) => console.warn("Block Spam: exclusions made on another computer could not be kept", error))
        .finally(() => {
          if (running.get(key) === run) {
            running.delete(key);
          }
        });
      running.set(key, run);
    }
    return run;
  }

  /**
   * The entries of the last record, or null when there is none in the folder. `first`: since Thunderbird started. Rejects
   * when there are records, none of which can be understood, and nothing is known from before: somebody may be excluded.
   */
  private async reading(id: string, accountId: string, first: boolean, known: boolean): Promise<string[] | null | "absent"> {
    const source = SOURCES.find((one) => one.id === id);
    const isImap = (await browser.accounts.get(accountId, false))?.type === "imap";
    const folder = source === undefined || !isImap ? null : await folderOf(source, accountId);
    if (source === undefined || folder === null) {
      this.absent.add(keyOf(id, accountId));
      return "absent";
    }
    this.absent.delete(keyOf(id, accountId));
    const records = async (): Promise<MessageInfo[]> =>
      (await collect(await browser.messages.query({ folderId: folder.id, subject: SUBJECT }))).filter(
        (message) => message.subject === SUBJECT && message.size <= MAX_SIZE && source.messageId.test(message.headerMessageId),
      );
    const nudge = async (): Promise<void> => bringNews(folder, await records());
    await nudge();
    await this.settled(folder, first, known, nudge);
    // In the order of the server, the newest last.
    let broken = false;
    for (const message of (await records()).slice(-MAX_READ).reverse()) {
      const entries = await recordIn(source, message);
      if (entries === "broken") {
        broken = true;
      } else if (entries !== null) {
        return entries;
      }
    }
    if (broken && !known) {
      throw new Error("no record in the folder can be understood");
    }
    return null;
  }

  /** Waits until the folder stays as it is. */
  private async settled(folder: tb.MailFolder, first: boolean, known: boolean, nudge: () => Promise<void>): Promise<void> {
    const count = async (): Promise<number | undefined> => (await browser.folders.getFolderInfo(folder.id)).totalMessageCount;
    let start = Date.now();
    let last = await count();
    let nudged = start;
    let same = 0;
    let empty = 0;
    while (last === 0 && !known ? empty < EMPTY_MS : same < (first ? FIRST_SETTLE_MS : SETTLE_MS) && Date.now() - start < LONGEST_MS) {
      const before = Date.now();
      await pause(STEP_MS);
      same += STEP_MS;
      if (Date.now() - nudged >= NUDGE_MS) {
        nudged = Date.now();
        await nudge();
      }
      const now = await count();
      if (now !== last) {
        if (last === 0) {
          start = Date.now(); // Thunderbird loads it now.
        }
        last = now;
        same = 0;
      }
      empty += Math.min(Date.now() - before, LONG_STEP_MS);
    }
  }

  private load(): Promise<void> {
    this.session ??= Promise.all([browser.storage.session.get(SESSION_KEY), browser.storage.session.get(SESSION_UNREAD)]).then(
      ([{ [SESSION_KEY]: times }, { [SESSION_UNREAD]: unread }]) => {
        Object.entries(times ?? {}).forEach(([key, at]) => typeof at === "number" && this.read.set(key, at));
        (Array.isArray(unread) ? unread : []).forEach((key) => typeof key === "string" && this.unread.add(key));
      },
      () => undefined,
    );
    return this.session;
  }

  private store(): Promise<void> {
    return browser.storage.session.set({ [SESSION_KEY]: Object.fromEntries(this.read), [SESSION_UNREAD]: [...this.unread] }).catch(() => undefined);
  }
}
