// Processed sets: which messages were already handled, by the identity of the exact copy. Stored per day, in parts of
// at most 100 ids, and pruned after 30 days.

import type { MessageInfo } from "./types";

export const PROCESSED_KEEP_DAYS = 30;
/**
 * Ids per stored part of a day. A new id is written with the part that holds it, so
 * the work of one message does not grow with the number of messages that day.
 */
export const PROCESSED_PART_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC day of a timestamp, as YYYY-MM-DD. */
export function dayKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

async function digestOf(text: string, bytes: number): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).slice(0, bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashed(accountId: string, marker: "#" | "=", text: string): Promise<string> {
  return `${accountId} ${marker}${await digestOf(text, 12)}`;
}

/** An id of the identity that versions before the size was part of it recorded: "<account> #<hex>". */
function isLegacy(id: string): boolean {
  return id.includes(" #");
}

/**
 * Identity of a message: the account id plus a hash of the Message-ID header, the
 * author, the date and the size. Copies of one message (in two folders, after a resync)
 * share all four. Another message that reuses the Message-ID, the author and the date mostly
 * differs in its size; one that has the same size too is told apart by the line the receiving
 * server wrote when it took it in (see receivedId). A message without a Message-ID is identified by its date, author,
 * subject and size. The same value identifies the exact copy in the log and in Undo.
 * "=" sets it apart from the identity of earlier versions, which has "#".
 */
export async function processedId(message: MessageInfo): Promise<string> {
  const text =
    message.headerMessageId !== ""
      ? `id\n${message.headerMessageId}\n${message.author}\n${message.date}\n${message.size}`
      : `${message.date}\n${message.author}\n${message.subject}\n${message.size}`;
  return hashed(message.accountId, "=", text);
}

/** What Thunderbird adds to the size of a message whose last line has no line break, once it has loaded it. */
const LINE_BREAK = 2;

/**
 * The identities a message can have been recorded under: the one it has now (see processedId), and the two with a size
 * that differs by exactly one line break. Thunderbird lists a new message with the size the server names and replaces
 * it by the bytes it counted once the message is loaded, and a moved message starts again with the server's. Any other
 * difference is another message; one that a server makes by naming a wrong size is met where the message is at hand
 * (see Engine.arrival and sameMessage in core/decision.ts).
 */
export async function processedIds(message: MessageInfo): Promise<string[]> {
  return Promise.all([0, LINE_BREAK, -LINE_BREAK].map((more) => processedId({ ...message, size: message.size + more })));
}

/** What sets an identity apart from the digest of a Received line behind it, see receivedId. */
const LINE_MARK = "~";

/**
 * An identity with a digest of the newest Received line of the message, recorded beside the identity. The receiving
 * server writes that line, with its own time and number, and it stays as it is when the message is moved: a second
 * message with the same identity has another one.
 */
export async function receivedId(id: string, received: string): Promise<string> {
  return `${id}${LINE_MARK}${await digestOf(received.replace(/\s+/g, " ").trim(), 8)}`;
}

/** Whether an id is such an id of this identity. */
export function isReceivedId(other: string, id: string): boolean {
  return other.startsWith(`${id}${LINE_MARK}`);
}

/** One listing of a folder, page by page: which of its messages can share one identity. */
export class Listing {
  private readonly byHeaders = new Map<string, MessageInfo[]>();
  private readonly shared = new Set<number>();

  /** Takes the next page, and returns the messages of earlier pages that a message of this one can share its identity with. */
  add(page: readonly MessageInfo[]): MessageInfo[] {
    const earlier: MessageInfo[] = [];
    for (const message of page) {
      const key = [message.headerMessageId || message.subject, message.author, message.date].join("\n");
      const same = this.byHeaders.get(key) ?? [];
      for (const other of same) {
        if (other.id !== message.id && Math.abs(other.size - message.size) <= LINE_BREAK) {
          this.shared.add(message.id);
          if (!this.shared.has(other.id)) {
            this.shared.add(other.id);
            earlier.push(other);
          }
        }
      }
      same.push(message);
      this.byHeaders.set(key, same);
    }
    return earlier.filter((message) => !page.includes(message));
  }

  /** Another message of the listing can have the identity of this one. */
  shares(message: MessageInfo): boolean {
    return this.shared.has(message.id);
  }
}

/**
 * Whether two listings agree in all that the sender wrote and loading the message does not change. Only for listings
 * under one id of Thunderbird: another message can copy all of it.
 */
export function sameHeaders(a: MessageInfo, b: MessageInfo): boolean {
  return a.accountId === b.accountId && a.headerMessageId === b.headerMessageId && a.author === b.author && a.date === b.date;
}

/**
 * The identity that versions before the size was part of it recorded. Such records stay
 * valid until they expire, so that an update never handles a message twice.
 */
export async function legacyProcessedId(message: MessageInfo): Promise<string> {
  const text =
    message.headerMessageId !== ""
      ? `id\n${message.headerMessageId}\n${message.author}\n${message.date}`
      : `${message.date}\n${message.author}\n${message.subject}`;
  return hashed(message.accountId, "#", text);
}

/** The storage key suffix of a part: the day for the first part, "day:n" for the others. */
function partKey(day: string, index: number): string {
  return index === 0 ? day : `${day}:${index}`;
}

function parsePartKey(key: string): { day: string; index: number } {
  const match = /^(.*):(\d+)$/.exec(key);
  return match === null ? { day: key, index: 0 } : { day: match[1] as string, index: Number(match[2]) };
}

interface Day {
  ids: Set<string>;
  /** Stored parts in order. Only the last one takes new ids. */
  parts: { index: number; ids: string[] }[];
}

export class ProcessedSet {
  private readonly byDay = new Map<string, Day>();
  /** How many ids of the earlier identity are held: while there are none, nothing needs to look for them. */
  private legacy = 0;

  /** Takes the stored parts, keyed by their storage key suffix (see partKey). */
  constructor(parts: Record<string, readonly string[]> = {}) {
    for (const [key, ids] of Object.entries(parts)) {
      const { day, index } = parsePartKey(key);
      const entry = this.day(day);
      entry.parts.push({ index, ids: [...ids] });
      for (const id of ids) {
        if (!entry.ids.has(id) && isLegacy(id)) {
          this.legacy += 1;
        }
        entry.ids.add(id);
      }
    }
    for (const entry of this.byDay.values()) {
      entry.parts.sort((a, b) => a.index - b.index);
    }
  }

  private day(day: string): Day {
    let entry = this.byDay.get(day);
    if (entry === undefined) {
      entry = { ids: new Set(), parts: [] };
      this.byDay.set(day, entry);
    }
    return entry;
  }

  has(id: string): boolean {
    for (const entry of this.byDay.values()) {
      if (entry.ids.has(id)) {
        return true;
      }
    }
    return false;
  }

  /** The ids of Received lines recorded for an identity, see receivedId. Reads every id: asked only for the few messages met again. */
  receivedIds(id: string): string[] {
    return [...this.byDay.values()].flatMap((entry) => [...entry.ids].filter((other) => isReceivedId(other, id)));
  }

  /**
   * Records an id and returns the part to store: its key suffix and its ids. Null
   * when the id was already recorded on that day. The day is the day of processing in
   * UTC (dayKey), never the date the sender wrote, so every record expires 30 days after
   * its message was handled.
   */
  add(id: string, now: number): { key: string; ids: string[] } | null {
    const day = dayKey(now);
    const entry = this.day(day);
    if (entry.ids.has(id)) {
      return null;
    }
    entry.ids.add(id);
    if (isLegacy(id)) {
      this.legacy += 1;
    }
    let part = entry.parts.at(-1);
    if (part === undefined || part.ids.length >= PROCESSED_PART_SIZE) {
      part = { index: part === undefined ? 0 : part.index + 1, ids: [] };
      entry.parts.push(part);
    }
    part.ids.push(id);
    return { key: partKey(day, part.index), ids: part.ids };
  }

  /** Takes back the record of an id that add made at `now`, when the write that was to store it failed. */
  forget(id: string, now: number): void {
    const entry = this.byDay.get(dayKey(now));
    if (entry === undefined || !entry.ids.delete(id)) {
      return;
    }
    if (isLegacy(id)) {
      this.legacy -= 1;
    }
    for (const part of entry.parts) {
      const index = part.ids.indexOf(id);
      if (index !== -1) {
        part.ids.splice(index, 1);
      }
    }
  }

  /** The key suffixes of the parts of days older than 30 days, which prune drops. */
  expired(now: number): string[] {
    const oldest = dayKey(now - PROCESSED_KEEP_DAYS * DAY_MS);
    return [...this.byDay].filter(([day]) => day < oldest).flatMap(([day, entry]) => entry.parts.map((part) => partKey(day, part.index)));
  }

  /** Drops days older than 30 days. */
  prune(now: number): void {
    const oldest = dayKey(now - PROCESSED_KEEP_DAYS * DAY_MS);
    for (const [day, entry] of this.byDay) {
      if (day < oldest) {
        this.legacy -= [...entry.ids].filter(isLegacy).length;
        this.byDay.delete(day);
      }
    }
  }

  /** Whether ids of the identity of earlier versions are still held, see legacyProcessedId. */
  holdsLegacy(): boolean {
    return this.legacy > 0;
  }
}
