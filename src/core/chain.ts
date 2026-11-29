// The AI chain: access points are tried in order and the first valid score is final.

import { DIAGNOSTICS } from "./diagnostics";
import { SendCancelled } from "./ports";
import type { AccessPoint } from "./types";

export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
/** A cool-down never lasts longer, whatever a server asks for. */
export const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 30 * 1000;

/**
 * How an access point failed.
 * - transient: network error, timeout, HTTP 5xx, refusal or an answer that was cut off. The next access point is tried.
 * - quota: HTTP 429 or 402, or a quota error. The access point is skipped until retryAfterMs has passed, or for 10 minutes.
 * - auth: HTTP 401 or 403, or a service that cannot be asked (no sign-in, no permission, consent withdrawn). The
 *   access point needs attention and is skipped until the user saves it again, when the built-in sample fails like
 *   this too (ChainOptions.probe); otherwise the failure counts for this message only.
 * - setup: a failure that does not depend on the message: HTTP 400, 404 or 422 (SETUP_STATUSES), or an answer that
 *   holds no score (SETUP_DIAGNOSTICS). Probed like auth: the access point needs attention when the sample fails too.
 * - tool: the answer asked to use a tool. The model runs with tools or was steered by the mail: the access point needs
 *   attention at once, without a probe, because a harmless sample proves nothing about the next message.
 */
export type FailureKind = "transient" | "quota" | "auth" | "setup" | "tool";

/** HTTP statuses that say the request is wrong whatever it carries: a bad request, no such model or address, a request that cannot be processed. */
export const SETUP_STATUSES: readonly number[] = [400, 404, 422];

/**
 * The answers that hold no score, whatever the message: no answer at all (also an empty one), one that is not a number
 * or a probability, or one far too long to be one.
 */
export const SETUP_DIAGNOSTICS: readonly string[] = [
  DIAGNOSTICS.answerMissing,
  DIAGNOSTICS.answerEmpty,
  DIAGNOSTICS.notNumber,
  DIAGNOSTICS.notProbability,
  DIAGNOSTICS.tooLong,
];

/** The failure kinds after which the built-in sample is scored to tell a failure of one message from one of the service. */
const PROBED: ReadonlySet<FailureKind> = new Set(["auth", "setup"]);

/** The failure kinds that need the user, once the sample failed too where one is sent. */
const ATTENTION: ReadonlySet<FailureKind> = new Set(["auth", "setup", "tool"]);

export class AccessPointError extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs: number | null;

  constructor(kind: FailureKind, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "AccessPointError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ChainAttempt {
  accessPoint: string;
  error: string;
}

export interface ChainResult {
  /** Null when no access point is enabled or all of them failed. */
  verdict: { score: number; accessPoint: string } | null;
  /** True when at least one access point is enabled. */
  available: boolean;
  attempts: ChainAttempt[];
  /** True when the temporary state of an access point changed and must be stored. */
  stateChanged: boolean;
  /** The chain ended because the message was no longer to be scored (see ChainOptions.stop and SendCancelled). */
  cancelled: boolean;
}

export function isAvailable(point: AccessPoint, now: number): boolean {
  return point.enabled && !point.needsAttention && point.cooldownUntil <= now;
}

/**
 * True while a service is held because an answer asked to use a tool, with real mail or with the built-in sample: it
 * gets no mail until the user edits it and presses Save, the only thing that clears the hold. A later Test that
 * passes, the switch of the service and a new sign-in keep it.
 */
export function onToolHold(point: Pick<AccessPoint, "needsAttention" | "lastError">): boolean {
  return point.needsAttention && point.lastError === DIAGNOSTICS.toolCall;
}

export interface ChainOptions {
  /**
   * Scores the built-in sample email. Some services answer 401 or 403 because of the
   * content of one request (a moderation filter), and a long or odd message can get a
   * 400 or an answer without a score, so after an auth or setup failure an access point
   * needs attention only when the sample fails with a failure that needs the user too.
   */
  probe?: (point: AccessPoint) => Promise<number>;
  /**
   * Asked before each access point. True ends the chain without a verdict, for example once the sender is on a list
   * or protection was paused: the result is then cancelled.
   */
  stop?: (point: AccessPoint) => boolean;
}

/** At most a day, and always a number that can be stored and validated again. */
function cooldownMs(retryAfterMs: number | null): number {
  return retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? Math.min(retryAfterMs, MAX_COOLDOWN_MS)
    : DEFAULT_COOLDOWN_MS;
}

function asFailure(error: unknown): AccessPointError {
  return error instanceof AccessPointError
    ? error
    : new AccessPointError("transient", error instanceof Error ? error.message : String(error));
}

/**
 * Runs the chain. Mutates cooldownUntil, needsAttention and lastError of the given
 * access points; the caller stores them when stateChanged is true.
 */
export async function runChain(
  points: AccessPoint[],
  score: (point: AccessPoint) => Promise<number>,
  now: () => number,
  options: ChainOptions = {},
): Promise<ChainResult> {
  const result: ChainResult = {
    verdict: null,
    available: points.some((point) => point.enabled),
    attempts: [],
    stateChanged: false,
    cancelled: false,
  };
  for (const point of points) {
    if (!isAvailable(point, now())) {
      continue;
    }
    if (options.stop?.(point) === true) {
      result.cancelled = true;
      break;
    }
    try {
      const value = await score(point);
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new AccessPointError("transient", DIAGNOSTICS.invalidScore);
      }
      if (point.lastError !== "" || point.cooldownUntil !== 0) {
        point.lastError = "";
        point.cooldownUntil = 0;
        result.stateChanged = true;
      }
      result.verdict = { score: value, accessPoint: point.name };
      return result;
    } catch (error) {
      if (error instanceof SendCancelled) {
        // Not a failure of the service: the message was no longer to be scored, and nothing was sent.
        result.cancelled = true;
        break;
      }
      let failure = asFailure(error);
      result.attempts.push({ accessPoint: point.name, error: failure.message });
      point.lastError = failure.message;
      if (PROBED.has(failure.kind) && options.probe !== undefined) {
        // The failure counts for this message only, unless the sample fails too.
        const sample = await options.probe(point).then(
          () => null,
          (probeError: unknown) => asFailure(probeError),
        );
        failure = sample ?? new AccessPointError("transient", failure.message);
        if (sample !== null && ATTENTION.has(sample.kind)) {
          // What the sample got is why the service needs the user: its remedy is read from it.
          point.lastError = sample.message;
        }
      }
      if (failure.kind === "quota") {
        point.cooldownUntil = now() + cooldownMs(failure.retryAfterMs);
      } else if (ATTENTION.has(failure.kind)) {
        point.needsAttention = true;
      }
      result.stateChanged = true;
    }
  }
  return result;
}
