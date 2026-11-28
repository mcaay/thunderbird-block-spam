// What recent decisions say, kept in memory: the senders whose mail passed, and how many messages were sent for
// scoring in the last hour.

import { parseSender, registrableDomain } from "./address";
import type { LogEntry, Target } from "./types";

/**
 * The addresses and domains of senders whose mail an AI service let pass in a real decision (not a test). Built when
 * the log loads and kept up to date as decisions are logged; a cleared log empties it.
 */
export class PassedIndex {
  private readonly addresses = new Set<string>();
  private readonly domains = new Set<string>();

  add(entry: Pick<LogEntry, "outcome" | "test" | "sender">): void {
    if (entry.outcome !== "passed" || entry.test || entry.sender === "") {
      return;
    }
    const sender = parseSender(entry.sender);
    if (sender !== null) {
      this.addresses.add(sender.address);
      this.domains.add(registrableDomain(sender.host));
    }
  }

  /** True when earlier mail of this target passed: of the address, or of any address of the domain. */
  has(target: Target): boolean {
    return target.kind === "address" ? this.addresses.has(target.value) : this.domains.has(target.value);
  }

  clear(): void {
    this.addresses.clear();
    this.domains.clear();
  }
}

/** At most this many messages are sent for scoring in any hour. */
export const SCORING_PER_HOUR = 300;
export const HOUR_MS = 60 * 60 * 1000;

/**
 * When messages were sent for scoring in the last hour, oldest first. Kept in memory and seeded from the log when it
 * loads, so that an unload of the background page does not start the count anew.
 */
export class ScoringCeiling {
  private times: number[] = [];

  private prune(now: number): void {
    const since = now - HOUR_MS;
    if (this.times.length > 0 && (this.times[0] as number) <= since) {
      this.times = this.times.filter((time) => time > since);
    }
  }

  /** Until when scoring is paused, or null when a message may be sent now. */
  pausedUntil(now: number): number | null {
    this.prune(now);
    return this.times.length >= SCORING_PER_HOUR ? (this.times[0] as number) + HOUR_MS : null;
  }

  /** One message, when the first service gets its mail. */
  record(now: number): void {
    this.prune(now);
    this.times.push(now);
    if (this.times.length > 1 && now < (this.times.at(-2) as number)) {
      // The clock went back: the times stay in order, oldest first.
      this.times.sort((a, b) => a - b);
    }
  }

  /**
   * Counts the messages of the last hour whose mail the log says went to a service, once each, whichever services
   * got it. Tests are not counted, as they are not when they run.
   */
  seed(entries: readonly Pick<LogEntry, "time" | "test" | "sentTo">[], now: number): void {
    const since = now - HOUR_MS;
    const sent = entries.filter((entry) => !entry.test && (entry.sentTo?.length ?? 0) > 0 && entry.time > since && entry.time <= now);
    this.times = [...this.times, ...sent.map((entry) => entry.time)].sort((a, b) => a - b);
  }
}
