// What recent decisions and requests leave behind: the senders whose mail passed, the tries of messages that could not
// be read, how many messages were sent for scoring in the last hour and the last 24 hours and the requests whose
// message is not logged yet, and the check right before a request goes.

import { parseSender, registrableDomain } from "./address";
import { isAvailable, requestOf, sameRequest } from "./chain";
import type { AccessPoint, LogEntry, Sender, Settings, Target } from "./types";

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

/**
 * Tries per key, in memory, of at most 1000 keys, the oldest going first: a restart only means more tries. `limit`
 * says which try is the last one.
 */
export class TryCounter {
  private readonly counts = new Map<string, number>();

  constructor(private readonly limit: number) {}

  /** Counts one more try and says whether it was the last one, after which the key starts over. */
  last(key: string): boolean {
    const count = (this.counts.get(key) ?? 0) + 1;
    if (count >= this.limit) {
      this.counts.delete(key);
      return true;
    }
    if (!this.counts.has(key) && this.counts.size >= 1000) {
      this.counts.delete(this.counts.keys().next().value ?? "");
    }
    this.counts.set(key, count);
    return false;
  }

  forget(key: string): void {
    this.counts.delete(key);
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
 * anew. Only the newest SCORING_PER_DAY times are kept: each pause ends when the oldest time it counts leaves its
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

  /** Counts one message in memory, when the first service gets its mail, and returns the ledger to store. */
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
 * passed on.
 */
export async function reserveThenCheck(
  point: AccessPoint,
  checks: () => Promise<void>,
  wanted: (point: AccessPoint) => boolean,
  reserve: (point: AccessPoint) => Promise<() => Promise<void>>,
  live: { readonly accessPoints: readonly AccessPoint[] },
  routeApproved: (point: AccessPoint) => boolean,
  now: () => number,
): Promise<boolean> {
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
    return sends;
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
