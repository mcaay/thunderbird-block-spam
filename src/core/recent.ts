// What recent decisions and requests leave behind: the senders whose mail passed, the tries and waits of messages that
// are not decided yet, how many messages were sent for scoring in the last hour and the last 24 hours and the requests
// whose message is not logged yet, and the check right before a request goes.

import { parseSender, registrableDomain } from "./address";
import { isAvailable, requestOf, sameRequest } from "./chain";
import type { AccessPoint, FolderRef, LogEntry, Sender, Settings, Target } from "./types";

/** How many addresses, and how many domains, the index keeps: the oldest go first. */
export const PASSED_LIMIT = 5000;

/** A digest of an address or a domain (two FNV-1a hashes, 64 bits): the index holds no address itself. */
function passedDigest(text: string): string {
  let first = 0x811c9dc5;
  let second = 0x050c5d1f;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x01000193) >>> 0;
  }
  return first.toString(16).padStart(8, "0") + second.toString(16).padStart(8, "0");
}

const isDigests = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= PASSED_LIMIT && value.every((item) => typeof item === "string" && /^[0-9a-f]{16}$/.test(item));

/**
 * The addresses and domains of senders whose mail an AI service let pass in a real decision (not a test), as
 * digests. Stored under its own key, so that clearing the log and its limit of 5000 decisions keep it; built from
 * the log once when nothing valid is stored, and kept up to date as decisions are logged.
 */
export class PassedIndex {
  private readonly addresses = new Set<string>();
  private readonly domains = new Set<string>();

  /** Whether a stored index is valid. */
  static valid(raw: unknown): raw is { addresses: string[]; domains: string[] } {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return false;
    }
    const { addresses, domains } = raw as { addresses?: unknown; domains?: unknown };
    return isDigests(addresses) && isDigests(domains);
  }

  /** Takes the stored index. False when nothing valid was stored, so that it is built from the log. */
  restore(raw: unknown): boolean {
    if (!PassedIndex.valid(raw)) {
      return false;
    }
    const { addresses, domains } = raw;
    this.clear();
    addresses.forEach((item) => this.addresses.add(item));
    domains.forEach((item) => this.domains.add(item));
    return true;
  }

  /** Adds the sender of a real decision that passed. True when the index changed. */
  add(entry: Pick<LogEntry, "outcome" | "test" | "sender">): boolean {
    const sender = passedSender(entry);
    if (sender === null) {
      return false;
    }
    const added = [remember(this.addresses, passedDigest(sender.address)), remember(this.domains, passedDigest(registrableDomain(sender.host)))];
    return added.some(Boolean);
  }

  /**
   * Adds as add does, and returns what takes that back exactly, the oldest digests the add let go included, for a
   * write that fails. Null when the index did not change.
   */
  added(entry: Pick<LogEntry, "outcome" | "test" | "sender">): (() => void) | null {
    if (passedSender(entry) === null) {
      return null;
    }
    const before = this.stored();
    return this.add(entry) ? () => void this.restore(before) : null;
  }

  /** True when earlier mail of this target passed: of the address, or of any address of the domain. */
  has(target: Target): boolean {
    return (target.kind === "address" ? this.addresses : this.domains).has(passedDigest(target.value));
  }

  /** True while it holds no sender. */
  isEmpty(): boolean {
    return this.addresses.size === 0 && this.domains.size === 0;
  }

  /** What is stored. */
  stored(): { addresses: string[]; domains: string[] } {
    return { addresses: [...this.addresses], domains: [...this.domains] };
  }

  clear(): void {
    this.addresses.clear();
    this.domains.clear();
  }
}

/** The sender a log entry gives the index: that of a real decision (not a test) that passed, or null. */
function passedSender(entry: Pick<LogEntry, "outcome" | "test" | "sender">): Sender | null {
  return entry.outcome !== "passed" || entry.test || entry.sender === "" ? null : parseSender(entry.sender);
}

/** Adds a digest as the newest one, the oldest going once there are too many. True when it was not there yet. */
function remember(set: Set<string>, digest: string): boolean {
  if (set.has(digest)) {
    return false;
  }
  set.add(digest);
  if (set.size > PASSED_LIMIT) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  return true;
}

/** How many messages the record of tries keeps at most, see MessageTries. */
export const TRIES_LIMIT = 2000;
/** When the record of tries is full, a message that no check touched for this long gives way to a new one. */
export const TRIES_IDLE_MS = 60 * 60 * 1000;
/** A message that no check touched for this many days is dropped from the record of tries. */
export const TRIES_KEEP_DAYS = 30;

/**
 * What is counted per message, check by check, up to a limit: "unreadable" (its sender, its encryption or its text
 * could not be read), "reply-incomplete" (a recipient of the user's message it answers could not be read),
 * "reply-check" (whether it answers one of the user's own could not be checked), "exclusion" (another add-on did not say whether it is excluded from AI), "service" (every service that was asked
 * pauses for a moment or could not be reached), "pause" (none could be asked, because they pause), and for a sent message "sent" (its recipients could not be read by a watch).
 */
export type TryKind = "unreadable" | "reply-incomplete" | "reply-check" | "exclusion" | "service" | "pause" | "sent";
/**
 * What is remembered of a message: "own" (it was found to answer one of the user's own messages, so that a later try
 * whose lookup fails still knows it).
 */
export type TryMark = "own";
/** A decision that was put off is tried again so soon after its first and its second try, and then at the periodic checks. */
export const SOON_MS: readonly number[] = [3_000, 15_000];
/**
 * How long an incoming message that could not be read waits before a check tries it again, by the number of its tries
 * that failed: a few seconds twice (see SOON_MS), then 5 minutes, 15 minutes, an hour, 4 hours and 18 hours. Thunderbird
 * or the server usually give the message a moment later, and a read that does not come costs its time-out at every try,
 * so the tries thin out over about a day.
 */
export const UNREADABLE_WAITS_MS: readonly number[] = [...SOON_MS, ...[5, 15, 60, 240, 1080].map((minutes) => minutes * 60 * 1000)];
/** The tries of a message that cannot be read: the first and one after each wait. The last one that fails decides. */
export const UNREADABLE_TRIES = UNREADABLE_WAITS_MS.length + 1;
/** A check this much before the end of a wait tries already: the periodic check comes every 5 minutes, give or take. The short waits are always over. */
const WAIT_SLACK_MS = 60 * 1000;

/**
 * How long a message waits for the exclusions made on another computer while they cannot be read. Its checks are not
 * counted meanwhile. A little less than the 5 minutes its lock lasts (see tb/lock.ts), so that it is decided before
 * the other add-ons take it.
 */
export const UNREAD_MS = 285_000;

/** A service that is back within this time is waited for: the setting for mail without a verdict is for one that stays away. */
export const SERVICE_PAUSE_MS = 2 * 60 * 1000;
/** So long a message waits for services that pause again and again without being asked about once. */
export const SERVICE_WAIT_MS = 30 * 60 * 1000;
/** After its short tries a message whose service could not be reached waits for the next periodic check, a minute early at most. */
export const NEXT_CHECK_MS = 4 * 60 * 1000;

/** What the decision of an incoming message counts and remembers until the message is decided, */
export const INCOMING_TRIES: readonly (TryKind | TryMark)[] = ["unreadable", "reply-incomplete", "reply-check", "exclusion", "service", "pause"];
/** and what the Sent watch counts for a sent message until it is recorded. */
export const SENT_TRIES: readonly (TryKind | TryMark)[] = ["sent"];

const TRY_NAMES: ReadonlySet<string> = new Set<TryKind | TryMark>(["unreadable", "reply-incomplete", "reply-check", "exclusion", "service", "pause", "sent", "own"]);

/**
 * What finds a message again whose decision was put off, whatever date its sender wrote: no sender, no subject and no
 * Message-ID.
 */
export interface Place {
  /** The folder it lay in. */
  folder: FolderRef;
  /** Its Date. */
  date: number;
  /** Thunderbird's number for it, which a move or a start of Thunderbird gives to another message. */
  messageId: number;
  /** When its decision was first put off. */
  since: number;
  /** Its further identities, when loading it changed its size (see Engine.arrival). */
  also: string[];
  /** Its headers could not be read yet, and only they can tell whether it arrived recently enough to be handled. */
  byArrival: boolean;
  /** It waits for an AI service, see ServiceWait. */
  service?: ServiceWait;
}

/** A service a request with the mail of a message went to, as it was named then, and whether it answered. */
export interface Dispatch {
  id: string;
  name: string;
  /** It gave an HTTP answer: only then did it get the mail for certain. */
  answered: boolean;
}

/**
 * A message that waits for a service that pauses for a moment or could not be reached. It gets no row in the Log
 * meanwhile, so where its mail went is kept here for the row of its decision.
 */
export interface ServiceWait {
  /** When it first waited for a service. */
  since: number;
  /** It is not decided before this. */
  until: number;
  sent: Dispatch[];
}

function isServiceWait(value: unknown): value is ServiceWait {
  const item = value as Partial<Record<keyof ServiceWait, unknown>> | null;
  return (
    typeof item === "object" &&
    item !== null &&
    [item.since, item.until].every((time) => typeof time === "number" && Number.isFinite(time)) &&
    Array.isArray(item.sent) &&
    item.sent.every((one: unknown) => {
      const { id, name, answered } = (one ?? {}) as Partial<Record<keyof Dispatch, unknown>>;
      return typeof id === "string" && typeof name === "string" && typeof answered === "boolean";
    })
  );
}

/** Both lists as one, each service once: it answered when it did in either. */
export function joinedDispatches(before: readonly Dispatch[], sent: readonly Dispatch[]): Dispatch[] {
  const joined = new Map<string, Dispatch>();
  for (const item of [...before, ...sent]) {
    joined.set(item.id, { ...item, answered: item.answered || joined.get(item.id)?.answered === true });
  }
  return [...joined.values()];
}

function isPlace(value: unknown): value is Place {
  const item = value as Partial<Record<keyof Place, unknown>> | null | undefined;
  const folder = item?.folder as Partial<Record<keyof FolderRef, unknown>> | null | undefined;
  return (
    typeof item === "object" &&
    typeof folder === "object" &&
    typeof folder?.accountId === "string" &&
    typeof folder.path === "string" &&
    [item?.date, item?.messageId, item?.since].every((number) => typeof number === "number" && Number.isFinite(number)) &&
    Array.isArray(item?.also) &&
    item.also.every((id) => typeof id === "string") &&
    typeof item.byArrival === "boolean" &&
    (item.service === undefined || isServiceWait(item.service))
  );
}

/**
 * A stored record of one message: its identity, when a check last touched it, what is counted or remembered, and where
 * it is while its decision is put off.
 */
export type StoredTries = [id: string, time: number, counts: Record<string, number>, place?: Place];

/**
 * The tries and waits of messages that are not decided yet, by the identity of the message (see processedId: the
 * account and a hash, no sender and no subject). The background page is unloaded between the checks, so the record is
 * stored under its own key: with the decision it belongs to when the message is decided (see AppState.log), which
 * also drops what was counted for it, and by itself when the decision waits for the next check (see
 * AppState.saveTries). It keeps at most TRIES_LIMIT messages, and none that no check touched for TRIES_KEEP_DAYS.
 * When it is full, a message that no check touched for TRIES_IDLE_MS gives way to a new one; while every message in it
 * is still being counted, a new one is not taken in and waits uncounted until one of them is decided. Letting a
 * counted message go instead would let a flood of waiting messages start every count anew at every check, so that
 * none of them was ever decided.
 * It also keeps where each message is whose decision was put off (see Place), so that every check finds it again.
 */
export class MessageTries {
  /** Per message, in the order they were last touched. */
  private readonly records = new Map<string, { time: number; counts: Map<string, number> }>();
  /** Where the messages are whose decision was put off, by identity. At most TRIES_LIMIT: one more is found by its date only. */
  private readonly waiting = new Map<string, Place>();
  /** Since when a message waits for exclusions that cannot be read yet. Not stored: they are read anew after every start. */
  private readonly unread = new Map<string, number>();
  /** True while memory holds a change that is not stored yet. */
  private changed = false;

  /** Takes the stored record, read leniently: what is no record of a message, or is too old, is left out. */
  load(value: unknown, now: number): void {
    this.records.clear();
    this.waiting.clear();
    this.changed = false;
    const since = now - TRIES_KEEP_DAYS * DAY_MS;
    for (const item of Array.isArray(value) ? value.slice(-2 * TRIES_LIMIT) : []) {
      if (!Array.isArray(item)) {
        continue;
      }
      const [id, time, counts, place] = item as unknown[];
      if (typeof id !== "string" || typeof time !== "number" || !Number.isFinite(time) || time <= since || counts === null || typeof counts !== "object" || Array.isArray(counts)) {
        continue;
      }
      const kept = new Map<string, number>();
      for (const [name, count] of Object.entries(counts)) {
        if (TRY_NAMES.has(name) && typeof count === "number" && Number.isInteger(count) && count > 0 && count < 1000) {
          kept.set(name, count);
        }
      }
      if (kept.size > 0) {
        this.records.set(id, { time, counts: kept });
      }
      if (isPlace(place) && place.since > since) {
        this.waiting.set(id, place);
      }
    }
  }

  /**
   * The record of a message as the one touched last, or null when the record is full of messages that checks still
   * touch, so that a new one cannot be taken in (see the class).
   */
  private touch(id: string, now: number): Map<string, number> | null {
    const known = this.records.get(id);
    if (known === undefined && this.records.size >= TRIES_LIMIT) {
      const oldest = this.records.entries().next().value;
      if (oldest === undefined || now - oldest[1].time < TRIES_IDLE_MS) {
        return null;
      }
      this.records.delete(oldest[0]);
    }
    const counts = known?.counts ?? new Map<string, number>();
    this.records.delete(id);
    this.records.set(id, { time: now, counts });
    this.changed = true;
    return counts;
  }

  /** Drops a record that holds nothing any more. */
  private settle(id: string): void {
    if (this.records.get(id)?.counts.size === 0) {
      this.records.delete(id);
    }
  }

  /**
   * Counts one more try of a kind for a message and says whether it was the last one (`limit` says which try that
   * is), after which the count starts over. A message the full record cannot take in is not counted: it is not at
   * its last try.
   */
  last(id: string, kind: TryKind, limit: number, now: number): boolean {
    const counts = this.touch(id, now);
    if (counts === null) {
      return false;
    }
    const count = (counts.get(kind) ?? 0) + 1;
    if (count >= limit) {
      counts.delete(kind);
      this.settle(id);
      return true;
    }
    counts.set(kind, count);
    return false;
  }

  /** How often a try of a kind was counted for a message. */
  count(id: string, kind: TryKind): number {
    return this.records.get(id)?.counts.get(kind) ?? 0;
  }

  /**
   * Whether the service a message waits for may be asked again. A time further ahead than any wait lasts is not one:
   * the clock was set back.
   */
  serviceDue(id: string, now: number): boolean {
    const until = this.placeOf(id)?.service?.until ?? 0;
    return now >= until || until - now > 2 * NEXT_CHECK_MS;
  }

  /** When the first of the messages is due that wait for a service for a moment, or null. */
  nextService(now: number): number | null {
    const ends = [...this.waiting.values()].map((place) => place.service?.until ?? 0).filter((until) => until > now && until - now <= SERVICE_PAUSE_MS);
    return ends.length === 0 ? null : Math.min(...ends);
  }

  /**
   * Whether a check may try a message that could not be read: yes when no try of it failed, or when the wait after
   * its last failed try (see UNREADABLE_WAITS_MS) is over. A check last touched the message at that try.
   */
  unreadableDue(id: string, now: number): boolean {
    const record = this.records.get(id);
    const failed = record?.counts.get("unreadable") ?? 0;
    if (record === undefined || failed === 0) {
      return true;
    }
    const wait = UNREADABLE_WAITS_MS[Math.min(failed, UNREADABLE_WAITS_MS.length) - 1] ?? 0;
    return now - record.time >= wait - WAIT_SLACK_MS;
  }

  /**
   * Whether the next check may decide a message that this one left open: not one that could not be read, which waits
   * for its time.
   */
  nextDecides(id: string, now: number): boolean {
    return this.unreadableDue(id, now);
  }

  /** Whether a message still waits for exclusions that cannot be read yet: for UNREAD_MS from the first time on. */
  waits(id: string, now: number): boolean {
    const since = this.unread.get(id) ?? now;
    this.unread.set(id, since);
    return now - since < UNREAD_MS;
  }

  /** The exclusions could be read. */
  waited(id: string): void {
    this.unread.delete(id);
  }

  /** When that wait is over, or null while the message does not wait. */
  waitEnds(id: string): number | null {
    const since = this.unread.get(id);
    return since === undefined ? null : since + UNREAD_MS;
  }

  /** Remembers something of a message, unless the full record cannot take the message in. */
  mark(id: string, mark: TryMark, now: number): void {
    if (!this.marked(id, mark)) {
      this.touch(id, now)?.set(mark, 1);
    }
  }

  marked(id: string, mark: TryMark): boolean {
    return this.records.get(id)?.counts.has(mark) === true;
  }

  /** Forgets what is counted or remembered of a message under these names. */
  forget(id: string, names: readonly (TryKind | TryMark)[]): void {
    if (names.includes("exclusion")) {
      this.waited(id);
      // What was counted under an identity it had before (see Place.also) goes with it.
      this.found(id).forEach((key) => this.drop(key, names));
    }
    this.drop(id, names);
  }

  private drop(id: string, names: readonly (TryKind | TryMark)[]): void {
    const counts = this.records.get(id)?.counts;
    if (counts === undefined) {
      return;
    }
    for (const name of names) {
      this.changed = counts.delete(name) || this.changed;
    }
    this.settle(id);
  }

  /** Notes where a message is whose decision was put off, by its identities, the one its tries are counted under first. */
  wait(ids: readonly string[], place: Omit<Place, "also">): void {
    const [id, ...also] = ids;
    if (id === undefined) {
      return;
    }
    const known = this.placeOf(id);
    const service = place.service ?? known?.service;
    const next: Place = { ...place, since: known?.since ?? place.since, also, ...(service === undefined ? {} : { service }) };
    if (JSON.stringify(known) === JSON.stringify(next) && this.waiting.has(id)) {
      return;
    }
    const former = ids.flatMap((other) => this.found(other)).filter((key) => key !== id);
    for (const key of former) {
      // Loading it changed its size: what was counted before goes on under the identity it has now.
      for (const [name, count] of this.records.get(key)?.counts ?? []) {
        const counts = this.touch(id, this.records.get(id)?.time ?? place.since);
        counts?.set(name, (counts.get(name) ?? 0) + count);
      }
      this.records.delete(key);
    }
    if (this.waiting.size < TRIES_LIMIT) {
      this.waiting.set(id, next);
      this.changed = true;
    }
  }

  /** Where the message with this identity is, when its decision was put off. */
  placeOf(id: string): Place | undefined {
    return this.waiting.get(id) ?? [...this.waiting.values()].find((place) => place.also.includes(id));
  }

  /** The messages whose decision was put off, and where each is. */
  places(): [id: string, place: Place][] {
    return [...this.waiting];
  }

  /**
   * The message with this identity is decided, or no longer where a check looks: it is not looked for any more. The
   * identities it was kept under.
   */
  found(id: string): string[] {
    const keys = [...this.waiting].filter(([key, place]) => key === id || place.also.includes(id)).map(([key]) => key);
    for (const key of keys) {
      this.waiting.delete(key);
      this.changed = true;
    }
    return keys;
  }

  /** The record to store when it changed since it was last taken, without the messages that are too old; null otherwise. */
  changes(now: number): StoredTries[] | null {
    const since = now - TRIES_KEEP_DAYS * DAY_MS;
    for (const [id, record] of this.records) {
      if (record.time <= since) {
        this.records.delete(id);
        this.changed = true;
      }
    }
    for (const [id, place] of this.waiting) {
      if (place.since <= since) {
        this.found(id);
      }
    }
    if (!this.changed) {
      return null;
    }
    this.changed = false;
    const placed = (id: string): [Place] | [] => {
      const place = this.waiting.get(id);
      return place === undefined ? [] : [{ ...place }];
    };
    return [
      ...[...this.records].map(([id, record]): StoredTries => [id, record.time, Object.fromEntries(record.counts), ...placed(id)]),
      ...[...this.waiting].filter(([id]) => !this.records.has(id)).map(([id, place]): StoredTries => [id, place.since, {}, { ...place }]),
    ];
  }

  /** The record taken with `changes` could not be stored: the next write carries it. */
  unsaved(): void {
    this.changed = true;
  }
}

/** For so long the message that a reply answers is looked for after the reply was moved away, see MovedReplies. */
export const REPLY_WATCH_MS = 10 * 60 * 1000;
/** A moved reply is not looked at again before this after its move or the last look: each look costs several searches. */
const REPLY_PAUSE_MS = 60 * 1000;
/** A moved reply that could not be looked at for this long (protection was off) is forgotten. */
const REPLY_KEEP_MS = 24 * 60 * 60 * 1000;
/** How many moved replies are kept at most: the oldest goes first. */
export const MOVED_REPLIES_LIMIT = 200;

/** A reply that a decision moved away before the message it answers was found: what finds it again, and no subject. */
export interface MovedReply {
  accountId: string;
  messageId: string;
  /** Its identity (see processedId). */
  copy: string;
  /** Its other identity, when loading it changed its size, see LogEntry.also. */
  also?: string;
  /** When it was moved. */
  time: number;
  /** It was marked read when it was moved. */
  markedRead: boolean;
  /**
   * The black list entry that moved it, when the verdict on it or on an earlier reply that is still looked for made that
   * entry: it goes when the reply comes back, and no other entry does. `addedAt` tells it from a later one with its key.
   */
  blocked?: { key: string; addedAt: number };
}

function isMovedReply(value: unknown): value is MovedReply {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    ["accountId", "messageId", "copy"].every((field) => typeof item[field] === "string") &&
    typeof item.time === "number" &&
    Number.isFinite(item.time) &&
    typeof item.markedRead === "boolean" &&
    (item.also === undefined || typeof item.also === "string") &&
    (item.blocked === undefined || isBlocked(item.blocked))
  );
}

function isBlocked(value: unknown): boolean {
  const item = value as Record<string, unknown> | null;
  return item !== null && typeof item === "object" && typeof item.key === "string" && typeof item.addedAt === "number";
}

/**
 * The replies that were moved away although the message they answer was not found (owner decision of 2027-01-01): it may
 * be one the user sent from another device, which Thunderbird finds only once it has loaded its Sent folder. Each is
 * looked at by the checks for REPLY_WATCH_MS, and once more after that, and comes back when the message turns up.
 */
export class MovedReplies {
  private items: MovedReply[] = [];
  /** When each was last looked at, by its identity. In memory only: after an unload one look comes early. */
  private readonly looked = new Map<string, number>();

  /** The stored record, read leniently. */
  load(value: unknown, now: number): void {
    this.items = (Array.isArray(value) ? value.filter(isMovedReply) : []).filter((item) => now - item.time < REPLY_KEEP_MS).slice(-MOVED_REPLIES_LIMIT);
  }

  all(): readonly MovedReply[] {
    return this.items;
  }

  /** Those to look at now, which count as looked at. A time ahead of the clock (the clock was set back) counts as due. */
  due(now: number): MovedReply[] {
    const due = this.items.filter((item) => {
      const since = now - (this.looked.get(item.copy) ?? item.time);
      return since < 0 || since >= REPLY_PAUSE_MS;
    });
    due.forEach((item) => this.looked.set(item.copy, now));
    return due;
  }

  /** The entry with this key that the verdict on a reply made that is still looked for, see MovedReply.blocked. */
  blockedBy(key: string, addedAt: number): MovedReply["blocked"] {
    return this.items.find((item) => item.blocked?.key === key && item.blocked.addedAt === addedAt)?.blocked;
  }

  /** Whether this look at it is the last one. */
  last(item: MovedReply, now: number): boolean {
    return now < item.time || now - item.time >= REPLY_WATCH_MS;
  }

  /** The record with one more, for the store. */
  add(item: MovedReply): MovedReply[] {
    this.items = [...this.items.filter((known) => known.copy !== item.copy), item].slice(-MOVED_REPLIES_LIMIT);
    return this.items;
  }

  /** The record without these copies, for the store. */
  remove(copies: readonly string[]): MovedReply[] {
    this.items = this.items.filter((item) => !copies.includes(item.copy));
    copies.forEach((copy) => this.looked.delete(copy));
    return this.items;
  }
}

/** At most this many messages are sent for automatic scoring in any hour, */
export const SCORING_PER_HOUR = 300;
/** and at most this many in any 24 hours. */
export const SCORING_PER_DAY = 2000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The ceiling that paused automatic scoring: the one of an hour, or the one of 24 hours. */
export type ScoringLimit = "hour" | "day";

/** Until when automatic scoring is paused (epoch milliseconds), and which ceiling paused it. */
export interface ScoringPause {
  until: number;
  limit: ScoringLimit;
}

/**
 * When messages were sent for automatic scoring in the last 24 hours, oldest first: a ledger of times and nothing else
 * (no sender, subject or id). It is stored under its own key with every message it counts (see
 * AppState.reserveDispatch), so that neither an unload of the background page nor clearing the log starts the count
 * anew. Messages are decided several at a time, so each takes its place right before its first request and gives it
 * back when that request does not go. Only the newest SCORING_PER_DAY times are kept: each pause ends when the oldest time it counts leaves its
 * window, as it would with all of them. A test of selected messages is not counted and never paused.
 */
export class ScoringCeiling {
  private times: number[] = [];

  private prune(now: number): void {
    const since = now - DAY_MS;
    if (this.times.length > 0 && (this.times[0] as number) <= since) {
      this.times = this.times.filter((time) => time > since);
    }
    if (this.times.length > SCORING_PER_DAY) {
      this.times = this.times.slice(-SCORING_PER_DAY);
    }
  }

  /**
   * Until when automatic scoring is paused, and by which ceiling, or null when a message may be sent now. When both
   * ceilings are reached, the pause that ends later counts.
   */
  pause(now: number): ScoringPause | null {
    this.prune(now);
    const hour = this.times.filter((time) => time > now - HOUR_MS);
    const pauses: ScoringPause[] = [];
    if (hour.length >= SCORING_PER_HOUR) {
      pauses.push({ until: (hour[hour.length - SCORING_PER_HOUR] as number) + HOUR_MS, limit: "hour" });
    }
    if (this.times.length >= SCORING_PER_DAY) {
      pauses.push({ until: (this.times[this.times.length - SCORING_PER_DAY] as number) + DAY_MS, limit: "day" });
    }
    return pauses.reduce<ScoringPause | null>((later, pause) => (later === null || pause.until >= later.until ? pause : later), null);
  }

  /** Until when automatic scoring is paused, or null when a message may be sent now. */
  pausedUntil(now: number): number | null {
    return this.pause(now)?.until ?? null;
  }

  /** Takes back one place that `note(time)` took, and returns the ledger to store. */
  giveBack(time: number): number[] {
    const index = this.times.lastIndexOf(time);
    if (index !== -1) {
      this.times.splice(index, 1);
    }
    return [...this.times];
  }

  /** Counts one message in memory, right before its first request, and returns the ledger to store. */
  note(now: number): number[] {
    this.times.push(now);
    if (this.times.length > 1 && now < (this.times.at(-2) as number)) {
      // The clock went back: the times stay in order, oldest first.
      this.times.sort((a, b) => a - b);
    }
    this.prune(now);
    return [...this.times];
  }

  /** The stored ledger, read leniently: what is not a time of the last 24 hours is left out. */
  load(value: unknown, now: number): void {
    const since = now - DAY_MS;
    const stored = Array.isArray(value) ? value.filter((time): time is number => typeof time === "number" && time > since && time <= now) : [];
    this.times = stored.sort((a, b) => a - b);
    this.prune(now);
  }
}

/** A message that may not be sent now, because one of the ceilings is reached. */
export class ScoringPaused extends Error {
  constructor(readonly pause: ScoringPause) {
    super("automatic scoring is paused");
    this.name = "ScoringPaused";
  }
}

/** How many pending dispatches are kept at most: a decision or a test has a few at a time, the newest are kept. */
const PENDING_LIMIT = 100;

/**
 * A request that carries the mail of a message, noted before it goes and settled when the message is logged: the
 * identity of the exact copy as a digest (see processedId), the account, the service and the time. No sender, subject
 * or other text of the message.
 */
export interface PendingDispatch {
  accountId: string;
  /** The name of the account then, for the Log. */
  account: string;
  /** The identity of the copy, see processedId: its account and a hash. */
  copy: string;
  /** The id of the service, and its name then. */
  service: string;
  name: string;
  time: number;
  /** A test of selected messages, not a decision. */
  test: boolean;
}

function isPendingDispatch(value: unknown): value is PendingDispatch {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    ["accountId", "account", "copy", "service", "name"].every((field) => typeof item[field] === "string") &&
    typeof item.time === "number" &&
    Number.isFinite(item.time) &&
    typeof item.test === "boolean"
  );
}

/**
 * The requests whose mail went out, or was about to, while their message was not logged yet. One that is still here
 * when the state loads was interrupted (Thunderbird closed or the background stopped before the decision was logged):
 * the Log shows it as a dispatch whose delivery is not confirmed.
 */
export class PendingDispatches {
  private items: PendingDispatch[] = [];

  /** The stored list, read leniently: what is not a dispatch is left out. */
  static read(value: unknown): PendingDispatch[] {
    return Array.isArray(value) ? value.filter(isPendingDispatch).slice(-PENDING_LIMIT) : [];
  }

  all(): PendingDispatch[] {
    return [...this.items];
  }

  set(items: readonly PendingDispatch[]): void {
    this.items = [...items];
  }

  /** The list with this dispatch, in place of one to the same service for the same copy. */
  with(dispatch: PendingDispatch): PendingDispatch[] {
    const others = this.items.filter((item) => !sameDispatch(item, dispatch));
    return [...others, { ...dispatch }].slice(-PENDING_LIMIT);
  }

  /** True when a request to the same service for the same copy is noted already. */
  has(dispatch: PendingDispatch): boolean {
    return this.items.some((item) => sameDispatch(item, dispatch));
  }

  /** The list without the dispatches of this copy, or null when it holds none. */
  without(copy: string, test: boolean): PendingDispatch[] | null {
    const left = this.items.filter((item) => item.copy !== copy || item.test !== test);
    return left.length === this.items.length ? null : left;
  }
}

function sameDispatch(a: PendingDispatch, b: PendingDispatch): boolean {
  return a.copy === b.copy && a.service === b.service && a.test === b.test;
}

/**
 * The check right before a request goes, for a decision and for a test of selected messages: the request as the AI
 * layer read it, read before anything is awaited, is `wanted` and its service available; it is reserved (`reserve`; a
 * reservation that cannot be stored sends nothing); the checks of the AI layer pass (consent, the host and the agreed
 * destination); and then, with nothing awaited before it goes, it is `wanted` again, the service is still there and
 * available (switched on, not needing attention, not cooling down: see isAvailable), holds the request that was
 * checked, and the user's agreement still covers its route. A service saved or replaced while the reservation was
 * stored sends nothing, and so does one that another request put on hold or let cool down meanwhile. A request that is
 * not to go, or whose check failed, takes back its note (`release`), so that nothing says it was sent; the failure is
 * passed on. Answers false then, and otherwise with `release`, for a request that the AI layer calls off after this
 * check, before it left (SendGuard.calledOff).
 */
export async function reserveThenCheck(
  point: AccessPoint,
  checks: () => Promise<void>,
  wanted: (point: AccessPoint) => boolean,
  reserve: (point: AccessPoint) => Promise<() => Promise<void>>,
  live: { readonly accessPoints: readonly AccessPoint[] },
  routeApproved: (point: AccessPoint) => boolean,
  now: () => number,
): Promise<false | (() => Promise<void>)> {
  const request = requestOf(point);
  /** The service as it is now, while it may get mail: there, switched on, not needing attention, not cooling down. */
  const available = (): AccessPoint | undefined => {
    const current = live.accessPoints.find((item) => item.id === point.id);
    return current !== undefined && isAvailable(current, now()) ? current : undefined;
  };
  if (!wanted(point) || available() === undefined) {
    return false;
  }
  let release: () => Promise<void>;
  try {
    release = await reserve(point);
  } catch {
    return false;
  }
  let sends = false;
  try {
    await checks();
    const current = available();
    sends = wanted(point) && current !== undefined && sameRequest(current, request) && routeApproved(current);
    return sends && release;
  } finally {
    if (!sends) {
      await release();
    }
  }
}

/**
 * The settings that tell who sent a forwarded message: the forwarding mailboxes and the labels of their header lines.
 * A request whose sender was resolved with others is not sent.
 */
export function forwardResolution(settings: Pick<Settings, "forwardingMailboxes" | "forwardLabels">): string {
  return JSON.stringify([settings.forwardingMailboxes, settings.forwardLabels]);
}
