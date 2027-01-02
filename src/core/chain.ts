// The AI chain: access points are tried in order and the first valid score is final.

import { DIAGNOSTICS, isPlainRefusal, timeoutDiagnostic } from "./diagnostics";
import { SendCancelled } from "./ports";
import { isSpam } from "./score";
import type { AccessPoint, Effort, HoldKind, OutputCap } from "./types";

/**
 * The fields a request of a service is made of: its type, address, key, model and effort. A request reads them once, before
 * anything is awaited, and is sent only while the service still holds them all (sameRequest), so that an edit saved
 * while the request was prepared (another address with another key) never pairs the key of one address with another
 * one.
 */
export type RequestFields = Pick<AccessPoint, "type" | "endpoint" | "apiKey" | "model" | "effort">;

export function requestOf(point: AccessPoint): RequestFields {
  return { type: point.type, endpoint: point.endpoint, apiKey: point.apiKey, model: point.model, ...(point.effort === undefined ? {} : { effort: point.effort }) };
}

export function sameRequest(a: RequestFields, b: RequestFields): boolean {
  return a.type === b.type && a.endpoint === b.endpoint && a.apiKey === b.apiKey && a.model === b.model && a.effort === b.effort;
}

export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
/** A cool-down never lasts longer, whatever a server asks for. */
export const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 30 * 1000;
/** A model that thinks longer gets more time. Chosen with care, not measured. */
const HIGH_EFFORT_TIMEOUT_MS = 60 * 1000;
const HIGHEST_EFFORT_TIMEOUT_MS = 2 * 60 * 1000;

/** So long an answer with this effort is waited for. */
export function answerTimeout(effort: Effort | undefined): number {
  if (effort === "xhigh" || effort === "max") {
    return HIGHEST_EFFORT_TIMEOUT_MS;
  }
  return effort === "high" ? HIGH_EFFORT_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

/** The most tokens an answer may take, the thinking included: more where the model thinks longer. */
export function outputRoom(effort: Effort | undefined): number {
  return effort === "xhigh" || effort === "max" ? 64_000 : effort === "high" ? 32_000 : 16_000;
}

/** So long a service is waited for while another one can be asked: longer only for an effort the user chose, High or more. */
function patience(point: AccessPoint, hurry: number): number {
  return point.effort === "high" || point.effort === "xhigh" || point.effort === "max" ? Math.max(hurry, answerTimeout(point.effort)) : hurry;
}

/** New mail lies in the Inbox while it is scored: so long a service is waited for while another one can be asked, see patience. */
export const HURRY_MS = 10 * 1000;
/** So long a service that did not answer in time is skipped once another one gave the score. */
export const SLOW_REST_MS = 2 * 60 * 1000;

/**
 * How an access point failed.
 * - transient: network error, timeout, HTTP 5xx or refusal. The next access point is tried.
 * - cut-off: an answer cut off at the output cap, or far too long to be a score. It is final for the message: no other
 *   access point gets it (another one would most likely be billed to its cap too), and the message has no verdict
 *   (ChainResult.cutOff). Probed like auth: the access point needs attention when the sample fails too.
 * - quota: HTTP 429 or 402, or a quota error. The access point is skipped until retryAfterMs has passed, or for 10 minutes.
 * - auth: HTTP 401 or 403, or a service that cannot be asked (no sign-in, no permission, consent withdrawn). The
 *   access point needs attention and is held ("sample") until the user saves it again or a Test passes, when the
 *   built-in sample fails like this too (ChainOptions.probe); otherwise the failure counts for this message only.
 * - setup: a failure that does not depend on the message: HTTP 400, 404 or 422 (SETUP_STATUSES), or an answer that
 *   holds no score (SETUP_DIAGNOSTICS). Probed like auth: the access point needs attention when the sample fails too.
 * - tool: the answer asked to use a tool. The model runs with tools or was steered by the mail: the access point is
 *   held ("tool") at once, without a probe, until the user saves it, because a harmless sample proves nothing about
 *   the next message.
 */
export type FailureKind = "transient" | "cut-off" | "quota" | "auth" | "setup" | "tool";

/** HTTP statuses that say the request is wrong whatever it carries: a bad request, no such model or address, a request that cannot be processed. */
export const SETUP_STATUSES: readonly number[] = [400, 404, 422];

/**
 * The answers that hold no score, whatever the message: no answer at all (also an empty one), one whose text is not
 * where an answer carries it, or one that is not a number or a probability. A service without a model never gives one. One far too long to be a score is cut off
 * (CUT_OFF_DIAGNOSTICS).
 */
export const SETUP_DIAGNOSTICS: readonly string[] = [
  DIAGNOSTICS.answerMissing,
  DIAGNOSTICS.answerEmpty,
  DIAGNOSTICS.malformed,
  DIAGNOSTICS.notNumber,
  DIAGNOSTICS.notProbability,
  DIAGNOSTICS.noModelSet,
  DIAGNOSTICS.noModelSelected,
];

/**
 * The answers that were cut off (kind "cut-off"): at the output cap, as incomplete, or far too long to be a score (a
 * ChatGPT plan answer longer than a score can be, or whose stream is larger than the limit). A service whose built-in
 * sample is cut off too needs the user, as after a failure of SETUP_DIAGNOSTICS.
 */
export const CUT_OFF_DIAGNOSTICS: readonly string[] = [DIAGNOSTICS.cutOff, DIAGNOSTICS.incomplete, DIAGNOSTICS.tooLong, DIAGNOSTICS.tooLarge];

/** The failure kinds after which the built-in sample is scored to tell a failure of one message from one of the service. */
const PROBED: ReadonlySet<FailureKind> = new Set(["auth", "setup", "cut-off"]);

/**
 * The failure kinds of the built-in sample itself that hold a service ("sample") at its Test and the test right after
 * Save, as after a message whose sample failed so: they do not depend on what a request carries, so every message would
 * fail the same way, after it went out.
 */
export const SAMPLE_HOLDS: ReadonlySet<FailureKind> = PROBED;

/** The failure kinds that need the user, once the sample failed too where one is sent. */
const ATTENTION: ReadonlySet<FailureKind> = new Set(["auth", "setup", "tool"]);

export class AccessPointError extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs: number | null;
  /** The HTTP status of the answer that failed, null when the failure was not an HTTP error. */
  readonly status: number | null;
  /** The service named something else of the request than its output cap as what is wrong. */
  notTheCap = false;

  constructor(kind: FailureKind, message: string, retryAfterMs: number | null = null, status: number | null = null) {
    super(message);
    this.name = "AccessPointError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

/** The kinds of hold a stored service may have. */
export const HOLD_KINDS: readonly HoldKind[] = ["tool", "sample"];

/**
 * The output caps an OpenAI-compatible chat service is tried with, in this order, by its Test and the test right
 * after Save: the first one the service accepts with the built-in sample is stored with it (`outputCap`), and
 * requests that carry mail send that one. "large" stands for the room of the effort, see outputRoom. Providers refuse a cap above the output limit of their model, which is why
 * the cap is learned and never guessed; a cut-off answer fails anyway.
 */
export const OUTPUT_CAPS: readonly OutputCap[] = ["completion-large", "tokens-large", "completion-16000", "tokens-16000", "tokens-8192", "none"];

/** The caps to try for this effort: the large ones only where they are larger. */
export function capsFor(effort: Effort | undefined): readonly OutputCap[] {
  return outputRoom(effort) > outputRoom(undefined) ? OUTPUT_CAPS : OUTPUT_CAPS.filter((cap) => !cap.endsWith("-large"));
}

/** The HTTP statuses with which a service refuses the cap of a request: the test tries the next form. */
const CAP_REFUSED: readonly number[] = [400, 422];

/** True when a test of the sample failed in a way that may be the refusal of its output cap. */
export function capRefused(error: unknown): boolean {
  return error instanceof AccessPointError && error.status !== null && CAP_REFUSED.includes(error.status) && !error.notTheCap && !isPlainRefusal(error.message);
}

interface ChainAttempt {
  accessPoint: string;
  error: string;
}

/**
 * A score and the service that gave it: its name for the Log, its id, and the fields of the request that got the
 * answer (see requestOf), read when the request was made, and the exact model it named. Kept in memory only.
 */
export interface Verdict {
  score: number;
  accessPoint: string;
  service: string;
  request: ReturnType<typeof requestOf>;
  /** The exact model that gave the score. Missing for a service without one. */
  model?: string;
}

/**
 * True while the answer of a verdict still counts: its service is there, switched on, not held or otherwise in need of
 * attention, and holds the request that got the answer. A service switched off, edited, replaced or removed while it
 * answered, or held meanwhile, gave an answer that decides nothing: the message is decided again by a later check.
 */
export function verdictHolds(verdict: Verdict, points: readonly AccessPoint[]): boolean {
  const current = points.find((point) => point.id === verdict.service);
  return current !== undefined && current.enabled && !current.needsAttention && sameRequest(current, verdict.request);
}

export interface ChainResult {
  /** Null when no access point is enabled or all of them failed. */
  verdict: Verdict | null;
  /** True when at least one access point is enabled. */
  available: boolean;
  attempts: ChainAttempt[];
  /** True when the temporary state of an access point changed and must be stored. */
  stateChanged: boolean;
  /** The chain ended because the message was no longer to be scored (see ChainOptions.stop and SendCancelled). */
  cancelled: boolean;
  /** The chain ended without a verdict because an answer was cut off (FailureKind "cut-off"): no later service was asked. */
  cutOff: boolean;
}

export function isAvailable(point: AccessPoint, now: number): boolean {
  return point.enabled && !point.needsAttention && point.cooldownUntil <= now;
}

/**
 * True while a service is held because an answer asked to use a tool, with real mail or with the built-in sample: it
 * gets no mail until the user edits it and presses Save, the only thing that clears the hold. A later Test that
 * passes, the switch of the service and a new sign-in keep it.
 */
export function onToolHold(point: Pick<AccessPoint, "needsAttention" | "hold">): boolean {
  return point.needsAttention && point.hold === "tool";
}

/**
 * True while a service is held because it scored the built-in sample that is not spam above the cutoff
 * (DIAGNOSTICS.allSpam): its model or the prompt is the remedy, not its sign-in, so signing out and a new sign-in keep
 * the hold. Save ends it, and so does a Test whose sample that is not spam scores at or below the cutoff.
 */
export function onAllSpamHold(point: Pick<AccessPoint, "needsAttention" | "hold" | "lastError">): boolean {
  return point.needsAttention && point.hold === "sample" && point.lastError === DIAGNOSTICS.allSpam;
}

/**
 * True while a service is held for either reason (see HoldKind): the switch of the service keeps it. A "sample" hold
 * also ends with a Test that passes, which shows that the service works again.
 */
export function onHold(point: Pick<AccessPoint, "needsAttention" | "hold">): boolean {
  return point.needsAttention && point.hold !== undefined;
}

/** Clears what a failure left on a service (needs attention, the hold and the last error), unless `held` keeps all of it. */
export function clearFailure(point: Pick<AccessPoint, "needsAttention" | "hold" | "lastError">, held: boolean): void {
  point.needsAttention = held;
  if (!held) {
    delete point.hold;
    point.lastError = "";
  }
}

/**
 * Answers to mail in a row above the cutoff after which a service is checked with the built-in sample that is not
 * spam (ChainOptions.notSpam): at most one such request per this many verdicts that would send mail to Spam.
 */
export const SPAM_STREAK = 20;

/**
 * True when a service scored the built-in sample that is not spam above the cutoff and gave both samples the same
 * score: its score does not depend on the email, and every message from an unknown sender would go to Spam.
 */
export function callsAllSpam(spam: number, notSpam: number, cutoff: number): boolean {
  return isSpam(notSpam, cutoff) && notSpam === spam;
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
   * The check of a service that calls every email spam. Each answer above `cutoff` counts (`spamStreak`), any other
   * one ends the count; after SPAM_STREAK in a row the built-in sample that is not spam is scored with `probe`, no mail
   * going out. When that scores above the cutoff too, the service is held ("sample") with DIAGNOSTICS.allSpam, so that
   * the answer of this message counts for nothing (verdictHolds) and a later check asks the next service.
   */
  notSpam?: { cutoff: number; probe: (point: AccessPoint) => Promise<number> };
  /**
   * The next service is asked when one does not answer in so many milliseconds, see HURRY_MS. The last one that can be
   * asked gets its full time, and so does one with an effort of High or more that the user chose. What the slow one
   * answers later is dropped.
   */
  hurry?: number;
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

/** Rejects when `answer` does not come in time, after `late` was called. */
async function inTime<T>(answer: Promise<T>, within: number, late: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      answer,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          late();
          reject(new AccessPointError("transient", timeoutDiagnostic(Math.round(within / 1000))));
        }, within);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function asFailure(error: unknown): AccessPointError {
  return error instanceof AccessPointError
    ? error
    : new AccessPointError("transient", error instanceof Error ? error.message : String(error));
}

/**
 * Counts an answer to mail for the check of ChainOptions.notSpam and runs the check once the count is reached. True
 * when the service changed and must be stored. `mayChange` is asked before a hold, after the sample came back.
 */
async function countSpam(
  point: AccessPoint,
  score: number,
  check: NonNullable<ChainOptions["notSpam"]>,
  mayChange: (kind: FailureKind) => boolean,
): Promise<boolean> {
  if (!isSpam(score, check.cutoff)) {
    if (point.spamStreak === undefined) {
      return false;
    }
    delete point.spamStreak;
    return true;
  }
  const streak = (point.spamStreak ?? 0) + 1;
  if (streak < SPAM_STREAK) {
    point.spamStreak = streak;
    return true;
  }
  // The count starts again whatever the sample shows, so that the check costs one request per SPAM_STREAK answers.
  delete point.spamStreak;
  const failure = await check.probe(point).then(
    (notSpam) => (isSpam(notSpam, check.cutoff) ? new AccessPointError("setup", DIAGNOSTICS.allSpam) : null),
    // Only a tool call of the sample holds, as with the sample spam email: any other failure says nothing about scores.
    (error: unknown) => (asFailure(error).kind === "tool" ? asFailure(error) : null),
  );
  if (failure !== null && mayChange(failure.kind)) {
    point.needsAttention = true;
    point.hold = failure.kind === "tool" ? "tool" : "sample";
    point.lastError = failure.message;
  }
  return true;
}

/**
 * Runs the chain. Mutates cooldownUntil, needsAttention and lastError of the given
 * access points; the caller stores them when stateChanged is true. `score` is told whether its answer is still waited
 * for (see ChainOptions.hurry): nothing more is sent once it is not.
 */
export async function runChain(
  points: AccessPoint[],
  score: (point: AccessPoint, wanted: () => boolean) => Promise<number>,
  now: () => number,
  options: ChainOptions = {},
): Promise<ChainResult> {
  const result: ChainResult = {
    verdict: null,
    available: points.some((point) => point.enabled),
    attempts: [],
    stateChanged: false,
    cancelled: false,
    cutOff: false,
  };
  /** The services that were not waited for any longer. */
  const slow: AccessPoint[] = [];
  for (const [index, point] of points.entries()) {
    if (!isAvailable(point, now())) {
      continue;
    }
    if (options.stop?.(point) === true) {
      result.cancelled = true;
      break;
    }
    // The fields the request is made of, read with it, before anything is awaited (see createAi.score).
    const request = requestOf(point);
    /**
     * False once what this request got (a failure of `kind`, or an answer for null) may not change the service any
     * more: it was edited while the request ran, so that the result is about a configuration that is gone, or another
     * request held it meanwhile. A hold and its diagnostic give way only to a result as strong: a hold after a tool call
     * to another tool call, a hold after a failure of the sample to a failure that needs the user.
     */
    const mayChange = (kind: FailureKind | null): boolean => {
      if (!sameRequest(point, request)) {
        return false;
      }
      if (onToolHold(point)) {
        return kind === "tool";
      }
      return !onHold(point) || (kind !== null && ATTENTION.has(kind));
    };
    try {
      const { hurry } = options;
      const another = hurry !== undefined && points.slice(index + 1).some((next) => isAvailable(next, now()));
      const value = await (another ? inTime(score(point, () => !slow.includes(point)), patience(point, hurry), () => slow.push(point)) : score(point, () => true));
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new AccessPointError("transient", DIAGNOSTICS.invalidScore);
      }
      // A service that needs attention meanwhile keeps its diagnostic; its answer does not count anyway (see verdictHolds).
      if (mayChange(null) && !point.needsAttention && (point.lastError !== "" || point.cooldownUntil !== 0)) {
        point.lastError = "";
        point.cooldownUntil = 0;
        result.stateChanged = true;
      }
      // A service that scored many messages in a row above the cutoff is checked with the sample that is not spam: held
      // before its verdict is used, the answer of this message counts for nothing.
      if (options.notSpam !== undefined && point.enabled && mayChange(null) && !point.needsAttention && (await countSpam(point, value, options.notSpam, mayChange))) {
        result.stateChanged = true;
      }
      for (const late of slow) {
        if (isAvailable(late, now())) {
          late.cooldownUntil = now() + SLOW_REST_MS;
          result.stateChanged = true;
        }
      }
      result.verdict = { score: value, accessPoint: point.name, service: point.id, request };
      return result;
    } catch (error) {
      if (error instanceof SendCancelled) {
        // Not a failure of the service: the message was no longer to be scored, and nothing was sent.
        result.cancelled = true;
        break;
      }
      let failure = asFailure(error);
      result.attempts.push({ accessPoint: point.name, error: failure.message });
      let diagnostic = failure.message;
      // An answer that was cut off ends the chain for this message, whatever its sample shows about the service.
      const cutOff = failure.kind === "cut-off";
      if (PROBED.has(failure.kind) && options.probe !== undefined && mayChange(failure.kind)) {
        // The failure counts for this message only, unless the sample fails too. A sample that is cut off as well
        // shows a service that cuts off every answer: it needs the user, as after a failure that does not depend on the message.
        const sample = await options.probe(point).then(
          () => null,
          (probeError: unknown) => {
            const failed = asFailure(probeError);
            return failed.kind === "cut-off" ? new AccessPointError("setup", failed.message) : failed;
          },
        );
        failure = sample ?? new AccessPointError(cutOff ? "cut-off" : "transient", failure.message);
        if (sample !== null && ATTENTION.has(sample.kind)) {
          // What the sample got is why the service needs the user: its remedy is read from it.
          diagnostic = sample.message;
        }
      }
      if (mayChange(failure.kind)) {
        point.lastError = diagnostic;
        if (failure.kind === "quota") {
          point.cooldownUntil = now() + cooldownMs(failure.retryAfterMs);
        } else if (ATTENTION.has(failure.kind)) {
          // Held: after a tool call until Save, after a failure that the sample got too until Save or a Test that passes.
          point.needsAttention = true;
          point.hold = failure.kind === "tool" ? "tool" : "sample";
        }
        result.stateChanged = true;
      }
      // Otherwise edited, or held by another request, while this one or its sample ran: that stays as it is.
      if (cutOff) {
        // No other service gets the message: the next one would most likely be billed to its cap for it too.
        result.cutOff = true;
        break;
      }
    }
  }
  return result;
}
