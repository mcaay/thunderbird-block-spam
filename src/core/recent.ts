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

/** When messages were sent for scoring in the last hour, in memory. */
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

  record(now: number): void {
    this.prune(now);
    this.times.push(now);
  }
}
