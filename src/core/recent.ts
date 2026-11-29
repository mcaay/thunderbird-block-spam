// What recent decisions say, kept in memory: the senders whose mail passed, and how many messages were sent for
// scoring in the last hour.

import { parseSender, registrableDomain } from "./address";
import type { AccessPoint, LogEntry, Settings, Target } from "./types";

/** The storage key of the PassedIndex. */
export const KEY_PASSED = "passedSenders";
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
    if (entry.outcome !== "passed" || entry.test || entry.sender === "") {
      return false;
    }
    const sender = parseSender(entry.sender);
    if (sender === null) {
      return false;
    }
    const added = [remember(this.addresses, passedDigest(sender.address)), remember(this.domains, passedDigest(registrableDomain(sender.host)))];
    return added.some(Boolean);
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

/** At most this many messages are sent for scoring in any hour. */
export const SCORING_PER_HOUR = 300;
export const HOUR_MS = 60 * 60 * 1000;

/**
 * When messages were sent for scoring in the last hour, oldest first: a ledger of times and nothing else (no sender,
 * subject or id). It is stored under its own key with every message it counts, so that neither an unload of the
 * background page nor clearing the log starts the count anew. Only the newest SCORING_PER_HOUR times are kept: the
 * pause ends when the oldest of them is an hour old, as it would with all of them.
 */
export class ScoringCeiling {
  private times: number[] = [];

  /** `persist` stores the ledger; a write that fails leaves the count in memory as it is. */
  constructor(private readonly persist: (times: number[]) => Promise<void> = async () => undefined) {}

  private prune(now: number): void {
    const since = now - HOUR_MS;
    if (this.times.length > 0 && (this.times[0] as number) <= since) {
      this.times = this.times.filter((time) => time > since);
    }
    if (this.times.length > SCORING_PER_HOUR) {
      this.times = this.times.slice(-SCORING_PER_HOUR);
    }
  }

  /** Until when scoring is paused, or null when a message may be sent now. */
  pausedUntil(now: number): number | null {
    this.prune(now);
    return this.times.length >= SCORING_PER_HOUR ? (this.times[0] as number) + HOUR_MS : null;
  }

  /** One message, when the first service gets its mail. Resolves when the ledger is stored. */
  async record(now: number): Promise<void> {
    await this.persist(this.note(now)).catch(() => undefined);
  }

  /** Counts one message in memory and returns the ledger to store, for a caller that stores it with other data. */
  note(now: number): number[] {
    this.times.push(now);
    if (this.times.length > 1 && now < (this.times.at(-2) as number)) {
      // The clock went back: the times stay in order, oldest first.
      this.times.sort((a, b) => a - b);
    }
    this.prune(now);
    return [...this.times];
  }

  /** The stored ledger, read leniently: what is not a time of the last hour is left out. */
  load(value: unknown, now: number): void {
    const since = now - HOUR_MS;
    const stored = Array.isArray(value) ? value.filter((time): time is number => typeof time === "number" && time > since && time <= now) : [];
    this.times = stored.sort((a, b) => a - b);
    this.prune(now);
  }

  /**
   * Before the ledger was kept: counts the messages of the last hour whose mail the log says went to a service, once
   * each, whichever services got it. Tests are not counted, as they are not when they run.
   */
  seed(entries: readonly Pick<LogEntry, "time" | "test" | "sentTo">[], now: number): void {
    const since = now - HOUR_MS;
    const sent = entries.filter((entry) => !entry.test && (entry.sentTo?.length ?? 0) > 0 && entry.time > since && entry.time <= now);
    this.times = [...this.times, ...sent.map((entry) => entry.time)].sort((a, b) => a - b);
    this.prune(now);
  }
}

/** The storage key of the PendingDispatches. */
export const KEY_PENDING_DISPATCHES = "pendingDispatches";
/** How many pending dispatches are kept at most: a decision or a test has a few at a time, the newest are kept. */
export const PENDING_LIMIT = 100;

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

/** The fields a request of a service is made of, as the AI layer reads them once before it sends (see createAi). */
export type RequestFields = Pick<AccessPoint, "type" | "endpoint" | "apiKey" | "model">;

export function requestOf(point: AccessPoint): RequestFields {
  return { type: point.type, endpoint: point.endpoint, apiKey: point.apiKey, model: point.model };
}

/**
 * What follows the reservation of a request: the checks of the AI layer (consent, the host and the agreed
 * destination), then `go`, the caller's own check, which awaits nothing, so that nothing is awaited between the last
 * check and the request. A request that is not to go, or whose check failed, takes back its note (`release`), so that
 * nothing says it was sent; the failure is passed on.
 */
export async function afterReservation(checks: () => Promise<void>, go: () => boolean, release: () => Promise<void>): Promise<boolean> {
  let sends = false;
  try {
    await checks();
    sends = go();
    return sends;
  } finally {
    if (!sends) {
      await release();
    }
  }
}

/**
 * Asked last before a request goes, after its reservation was stored: the service is still there, switched on and
 * holds the request that was checked, and the user's agreement still covers its route. A service saved or replaced
 * while the reservation was stored sends nothing.
 */
export function sendsAsChecked(
  points: readonly AccessPoint[],
  point: AccessPoint,
  request: RequestFields,
  routeApproved?: (point: AccessPoint) => boolean,
): boolean {
  const live = points.find((item) => item.id === point.id);
  if (live === undefined || !live.enabled) {
    return false;
  }
  const now = requestOf(live);
  const same = now.type === request.type && now.endpoint === request.endpoint && now.apiKey === request.apiKey && now.model === request.model;
  return same && (routeApproved?.(live) ?? true);
}

/**
 * The settings that tell who sent a forwarded message: the forwarding mailboxes and the labels of their header lines.
 * A request whose sender was resolved with others is not sent.
 */
export function forwardResolution(settings: Pick<Settings, "forwardingMailboxes" | "forwardLabels">): string {
  return JSON.stringify([settings.forwardingMailboxes, settings.forwardLabels]);
}
