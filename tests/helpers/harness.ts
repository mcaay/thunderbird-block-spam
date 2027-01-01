// A complete engine wired to fakes, for tests of the pipeline.

import { AccessPointError } from "../../src/core/chain";
import { Engine } from "../../src/core/engine";
import type { Barred } from "../../src/core/decision";
import type { Mentioned } from "../../src/core/mentioned";
import { logChunkKey } from "../../src/core/keys";
import { NOT_SPAM_SAMPLE_PAYLOAD } from "../../src/core/payload";
import { SendCancelled } from "../../src/core/ports";
import type { AiPort, SendGuard } from "../../src/core/ports";
import { UNREADABLE_WAITS_MS } from "../../src/core/recent";
import type { AppState } from "../../src/core/state";
import type { AccessPoint, FolderRef, LogEntry, OutputCap } from "../../src/core/types";
import { FakeMail, makeState, MemoryStore, NOW } from "./fakes";

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

export const INBOX1: FolderRef = { accountId: "account1", path: "/INBOX" };
export const SENT1: FolderRef = { accountId: "account1", path: "/Sent" };
export const JUNK1: FolderRef = { accountId: "account1", path: "/Junk" };
export const INBOX2: FolderRef = { accountId: "account2", path: "/INBOX" };
export const SENT2: FolderRef = { accountId: "account2", path: "/Sent" };
export const JUNK2: FolderRef = { accountId: "account2", path: "/Junk" };
export const SCREEN1: FolderRef = { accountId: "account1", path: "/Screening" };

export type Reply = number | Error | ((point: AccessPoint, payload: string, cap?: OutputCap) => number | Promise<number>);

export class FakeAi implements AiPort {
  /** `cap` only when the caller gave one: the test of a service, trying an output cap. */
  calls: { point: string; prompt: string; payload: string; cap?: OutputCap }[] = [];
  /** Reply per access point id. "*" is the default. */
  replies: Record<string, Reply> = { "*": 0.5 };
  /**
   * Reply to the built-in sample that is not spam, which a service that works scores low; null answers it with
   * `replies`, as any other payload.
   */
  notSpam: Reply | null = 0.05;

  async score(point: AccessPoint, prompt: string, payload: string, _guard?: SendGuard, cap?: OutputCap): Promise<number> {
    this.calls.push({ point: point.id, prompt, payload, ...(cap === undefined ? {} : { cap }) });
    const reply = (payload === NOT_SPAM_SAMPLE_PAYLOAD ? this.notSpam : null) ?? this.replies[point.id] ?? this.replies["*"] ?? 0.5;
    if (reply instanceof Error) {
      throw reply;
    }
    return typeof reply === "function" ? reply(point, payload, cap) : reply;
  }
}

/**
 * Asks the guard of a request as the AI layer does, with checks of consent and the grants that pass, and tells it that
 * the request went and got an HTTP answer. Rejects with SendCancelled when the guard keeps the request back.
 */
export async function sendThrough(guard: SendGuard | undefined, answered = true): Promise<void> {
  if (guard !== undefined && !(await guard.beforeSend(async () => undefined))) {
    throw new SendCancelled();
  }
  guard?.sending?.();
  if (answered) {
    guard?.answered?.();
  }
}

export function accessPoint(partial: Partial<AccessPoint> = {}): AccessPoint {
  return {
    id: "ap1",
    type: "openai-chat",
    name: "Primary",
    enabled: true,
    endpoint: "https://api.example.com/v1",
    model: "model-1",
    apiKey: "secret-key",
    auth: null,
    cooldownUntil: 0,
    needsAttention: false,
    lastError: "",
    ...partial,
  };
}

export const quota = (retryAfterMs: number | null = null): AccessPointError =>
  new AccessPointError("quota", "HTTP 429", retryAfterMs);
export const unauthorized = (): AccessPointError => new AccessPointError("auth", "HTTP 401");
export const transient = (): AccessPointError => new AccessPointError("transient", "HTTP 500");

export interface Harness {
  mail: FakeMail;
  state: AppState;
  store: MemoryStore;
  ai: FakeAi;
  engine: Engine;
  warnings: string[];
  /** The messages the engine told to be done with, in order. */
  decided: number[];
  /** Those among them it told to have moved: their lock stays until the server has moved them. */
  moved: number[];
  /** Those it told that the next check decides, and those a check did not decide after all. */
  postponed: number[];
  left: number[];
  /** The checks it asked for, in milliseconds from then. */
  soon: number[];
  /** The messages a check said it is about to decide, page by page. */
  deciding: number[][];
  /** What the other add-ons say about sending mail to an AI service, and the addresses they were asked about, per request. */
  others: { answer: Barred; /** One is installed that excludes somebody, but nobody named to it. */ there: boolean; asked: (Mentioned & { accountId: string })[] };
  clock: { now: number };
  /** All log entries stored so far, oldest first. */
  log(): LogEntry[];
  /** Switches protection on at the current time, as the settings page does. */
  protect(): void;
}

/**
 * Two accounts: account1 "Work" (me@mycompany.example, a custom domain) and
 * account2 "Private" (me@gmail.com). Protection is off, as after installation.
 */
/** `atOnce`: how many messages are decided at once; one, so that the order is always the same, unless a test is about it. */
export async function harness(raw: Record<string, unknown> = {}, atOnce = 1): Promise<Harness> {
  const mail = new FakeMail()
    .addAccount("account1", "me@mycompany.example", "Work")
    .addAccount("account2", "me@gmail.com", "Private");
  const { state, store } = await makeState(raw);
  const ai = new FakeAi();
  const warnings: string[] = [];
  const decided: number[] = [];
  const moved: number[] = [];
  const postponed: number[] = [];
  const left: number[] = [];
  const soon: number[] = [];
  const deciding: number[][] = [];
  const others: Harness["others"] = { answer: null, there: false, asked: [] };
  const clock = { now: NOW };
  const engine = new Engine({
    state,
    mail,
    ai,
    routeApproved: () => true,
    exclusion: async (mentioned, accountId) => {
      if (!others.there && others.answer === null) {
        return null;
      }
      const found = await mentioned();
      others.asked.push({ ...found, accountId });
      return others.answer ?? (found.partly === true ? { is: "unread" } : null);
    },
    now: () => clock.now,
    deciding: (messageIds) => deciding.push([...messageIds]),
    decided: (messageId, wasMoved) => {
      decided.push(messageId);
      if (wasMoved) {
        moved.push(messageId);
      }
    },
    postponed: (messageId) => postponed.push(messageId),
    atOnce,
    soon: (ms) => soon.push(ms),
    pause: async () => undefined,
    left: (messageId) => left.push(messageId),
    warn: (message) => warnings.push(message),
  });
  return {
    mail,
    state,
    store,
    ai,
    engine,
    warnings,
    decided,
    moved,
    postponed,
    left,
    soon,
    deciding,
    others,
    clock,
    log() {
      const meta = (store.data.logMeta ?? { first: 0, last: 0 }) as { first: number; last: number };
      const entries: LogEntry[] = [];
      for (let index = meta.first; index <= meta.last; index += 1) {
        entries.push(...((store.data[logChunkKey(index)] ?? []) as LogEntry[]));
      }
      return entries;
    },
    protect() {
      state.settings.protection = true;
      state.settings.protectionOnAt = clock.now;
    },
  };
}

/**
 * The tries of an incoming message that cannot be read, each at the check that finds it due (see UNREADABLE_WAITS_MS):
 * `tries` checks, the first at the current time and each later one after the wait that follows the tries before it.
 * By default every try but the last one, which decides (see lastTry).
 */
export async function triesBeforeLast(h: Harness, tries = UNREADABLE_WAITS_MS.length, check: () => Promise<unknown> = () => h.engine.tick()): Promise<void> {
  for (let index = 0; index < tries; index += 1) {
    if (index > 0) {
      h.clock.now += UNREADABLE_WAITS_MS[index - 1] ?? 0;
    }
    await check();
  }
}

/** The last try of a message that cannot be read, after the tries of triesBeforeLast: the check after the last wait. */
export async function lastTry(h: Harness, check: () => Promise<unknown> = () => h.engine.tick()): Promise<void> {
  h.clock.now += UNREADABLE_WAITS_MS.at(-1) ?? 0;
  await check();
}
