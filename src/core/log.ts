// The decision log: stored in chunks and capped at 5000 entries. Message bodies are never stored.

import type { LogMeta } from "./keys";
import { REASON_UNCONFIRMED } from "./reasons";
import type { PendingDispatch } from "./recent";
import { asArray, asBoolean, asFolderRef, asNumber, asOneOf, asRecord, asString, ValidationError } from "./settings";
import { TEXT_LEFT_OUT } from "./types";
import type { Action, LogEntry, MessageInfo, Outcome } from "./types";

/** Each logged decision rewrites the newest chunk, so chunks are kept small. */
export const LOG_CHUNK_SIZE = 50;
export const LOG_MAX_ENTRIES = 5000;
export const LOG_MAX_CHUNKS = LOG_MAX_ENTRIES / LOG_CHUNK_SIZE;
const LOG_SUBJECT_LIMIT = 200;
const LOG_DETAIL_LIMIT = 300;
/**
 * A longer Message-ID is not stored: it could not be looked up when cut. The entry keeps the identity of its copy, by
 * which the message is found again where the decision left it.
 */
export const LOG_MESSAGE_ID_LIMIT = 300;
/**
 * The entries of the Log for dispatches that were interrupted (see PendingDispatches): one per copy and kind, with
 * every service its mail went to, in the order they were asked. No sender, subject or Message-ID: the record keeps none.
 */
export function unconfirmedEntries(dispatches: readonly PendingDispatch[]): LogEntry[] {
  const groups = new Map<string, PendingDispatch[]>();
  for (const dispatch of [...dispatches].sort((a, b) => a.time - b.time)) {
    const key = `${dispatch.test ? "test" : "in"} ${dispatch.copy}`;
    groups.set(key, [...(groups.get(key) ?? []), dispatch]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0] as PendingDispatch;
    return {
      time: first.time,
      accountId: first.accountId,
      account: first.account,
      sender: "",
      via: "",
      subject: "",
      outcome: "no-verdict",
      action: "none",
      score: null,
      accessPoint: "",
      reason: REASON_UNCONFIRMED,
      detail: "",
      observed: false,
      test: first.test,
      messageId: "",
      copy: first.copy,
      sentTo: group.map((item) => item.name),
      sentToIds: group.map((item) => item.service),
    };
  });
}

/** The entry about a message in an account of this name, with nothing decided: `fields` on top of the empty values. */
export function logEntry(message: Pick<MessageInfo, "accountId" | "subject" | "headerMessageId">, time: number, account: string, fields: Partial<LogEntry> = {}): LogEntry {
  return {
    time,
    accountId: message.accountId,
    account,
    sender: "",
    via: "",
    subject: message.subject,
    outcome: "error",
    action: "none",
    score: null,
    accessPoint: "",
    reason: "",
    detail: "",
    observed: false,
    test: false,
    messageId: message.headerMessageId,
    ...fields,
  };
}

interface LogWrite {
  meta: LogMeta;
  chunkIndex: number;
  chunk: LogEntry[];
  removeChunks: number[];
}

/**
 * Appends one entry. Takes the current meta and the newest chunk, returns what to
 * store. When the newest chunk is full a new one is started, and chunks beyond the
 * cap are dropped from the old end.
 */
export function appendLog(meta: LogMeta, lastChunk: readonly LogEntry[], entry: LogEntry): LogWrite {
  const trimmed: LogEntry = {
    ...entry,
    subject: entry.subject.slice(0, LOG_SUBJECT_LIMIT),
    detail: entry.detail.slice(0, LOG_DETAIL_LIMIT),
    ...(entry.excluded === undefined ? {} : { excluded: { ...entry.excluded, detail: entry.excluded.detail.slice(0, LOG_DETAIL_LIMIT) } }),
    ...(entry.model === undefined ? {} : { model: entry.model.slice(0, LOG_DETAIL_LIMIT) }),
    messageId: entry.messageId.length > LOG_MESSAGE_ID_LIMIT ? "" : entry.messageId,
  };
  if (lastChunk.length < LOG_CHUNK_SIZE) {
    return { meta, chunkIndex: meta.last, chunk: [...lastChunk, trimmed], removeChunks: [] };
  }
  const last = meta.last + 1;
  const removeChunks: number[] = [];
  let first = meta.first;
  while (last - first + 1 > LOG_MAX_CHUNKS) {
    removeChunks.push(first);
    first += 1;
  }
  return { meta: { first, last }, chunkIndex: last, chunk: [trimmed], removeChunks };
}

/** At most as many chunks as the cap keeps, so that nothing loops over an unbounded range. */
export function validateLogMeta(value: unknown): LogMeta {
  if (
    typeof value === "object" &&
    value !== null &&
    Number.isSafeInteger((value as LogMeta).first) &&
    Number.isSafeInteger((value as LogMeta).last) &&
    (value as LogMeta).first >= 0 &&
    (value as LogMeta).last >= (value as LogMeta).first &&
    (value as LogMeta).last - (value as LogMeta).first < LOG_MAX_CHUNKS
  ) {
    return { first: (value as LogMeta).first, last: (value as LogMeta).last };
  }
  throw new ValidationError("logMeta: expected first and last chunk numbers");
}

const OUTCOMES: readonly Outcome[] =["trusted", "blocked", "spam", "passed", "no-verdict", "released", "error"];
const ACTIONS: readonly Action[] = ["none", "junk", "screening", "inbox"];

export function validateLogEntry(value: unknown, path: string): LogEntry {
  const record = asRecord(value, path);
  return {
    time: asNumber(record.time, `${path}.time`),
    accountId: asString(record.accountId, `${path}.accountId`),
    account: asString(record.account, `${path}.account`),
    sender: asString(record.sender, `${path}.sender`),
    via: asString(record.via, `${path}.via`),
    subject: asString(record.subject, `${path}.subject`),
    outcome: asOneOf(record.outcome, OUTCOMES, `${path}.outcome`),
    action: asOneOf(record.action, ACTIONS, `${path}.action`),
    score: record.score === null ? null : asNumber(record.score, `${path}.score`),
    accessPoint: asString(record.accessPoint, `${path}.accessPoint`),
    ...(record.model === undefined ? {} : { model: asString(record.model, `${path}.model`) }),
    reason: asString(record.reason, `${path}.reason`),
    ...(record.decided === undefined ? {} : { decided: asString(record.decided, `${path}.decided`) }),
    ...(record.moveError === undefined ? {} : { moveError: asString(record.moveError, `${path}.moveError`) }),
    ...(record.excluded === undefined ? {} : { excluded: asExcluded(record.excluded, `${path}.excluded`) }),
    ...(record.gaveUp === undefined ? {} : { gaveUp: asArray(record.gaveUp, `${path}.gaveUp`, asGaveUp) }),
    detail: asString(record.detail, `${path}.detail`),
    observed: asBoolean(record.observed, `${path}.observed`),
    test: asBoolean(record.test, `${path}.test`),
    // Entries logged before the field existed have none. They load with an empty value.
    messageId: record.messageId === undefined ? "" : asString(record.messageId, `${path}.messageId`),
    // Entries logged before the copy was identified have neither: their actions accept only a single copy.
    ...(record.copy === undefined ? {} : { copy: asString(record.copy, `${path}.copy`) }),
    ...(record.also === undefined ? {} : { also: asString(record.also, `${path}.also`) }),
    ...(record.folder === undefined ? {} : { folder: asFolderRef(record.folder, `${path}.folder`) }),
    ...(record.markedRead === undefined ? {} : { markedRead: asBoolean(record.markedRead, `${path}.markedRead`) }),
    ...(record.forged === undefined ? {} : { forged: asBoolean(record.forged, `${path}.forged`) }),
    ...(record.withoutText === undefined ? {} : { withoutText: asOneOf(record.withoutText, TEXT_LEFT_OUT, `${path}.withoutText`) }),
    ...(record.unread === undefined ? {} : { unread: asBoolean(record.unread, `${path}.unread`) }),
    ...(record.recovered === undefined ? {} : { recovered: asBoolean(record.recovered, `${path}.recovered`) }),
    ...(record.verifiedPass === undefined ? {} : { verifiedPass: asBoolean(record.verifiedPass, `${path}.verifiedPass`) }),
    ...(record.sentTo === undefined ? {} : { sentTo: asArray(record.sentTo, `${path}.sentTo`, asString) }),
    ...sentToIds(record, path),
  };
}

function asGaveUp(value: unknown, path: string): NonNullable<LogEntry["gaveUp"]>[number] {
  const record = asRecord(value, path);
  return { accessPoint: asString(record.accessPoint, `${path}.accessPoint`), error: asString(record.error, `${path}.error`) };
}

function asExcluded(value: unknown, path: string): NonNullable<LogEntry["excluded"]> {
  const record = asRecord(value, path);
  return { reason: asString(record.reason, `${path}.reason`), detail: asString(record.detail, `${path}.detail`) };
}

/**
 * The ids of the services in sentTo, one for each of them, none when the mail was sent nowhere. Those that gave no
 * answer are some of them.
 */
function sentToIds(record: Record<string, unknown>, path: string): Pick<LogEntry, "sentToIds" | "unanswered"> {
  if (record.sentToIds === undefined) {
    if (record.unanswered !== undefined) {
      throw new ValidationError(`${path}.unanswered: expected the ids of the services in sentTo`);
    }
    if (record.sentTo !== undefined) {
      throw new ValidationError(`${path}.sentToIds: expected one id for each service in sentTo`);
    }
    return {};
  }
  const ids = asArray(record.sentToIds, `${path}.sentToIds`, asString);
  if (!Array.isArray(record.sentTo) || record.sentTo.length !== ids.length) {
    throw new ValidationError(`${path}.sentToIds: expected one id for each service in sentTo`);
  }
  if (record.unanswered === undefined) {
    return { sentToIds: ids };
  }
  const unanswered = asArray(record.unanswered, `${path}.unanswered`, asString);
  if (unanswered.some((id) => !ids.includes(id))) {
    throw new ValidationError(`${path}.unanswered: expected the ids of the services in sentTo`);
  }
  return { sentToIds: ids, unanswered };
}

/**
 * The services of an entry the mail was sent to, which answered, and those whose delivery is not confirmed: their
 * request got no answer, or Block Spam stopped before their message was logged.
 */
export function deliveries(entry: Pick<LogEntry, "sentTo" | "sentToIds" | "unanswered" | "reason">): { sent: string[]; unconfirmed: string[] } {
  const names = entry.sentTo ?? [];
  if (entry.reason === REASON_UNCONFIRMED) {
    return { sent: [], unconfirmed: [...names] };
  }
  const unanswered = new Set(entry.unanswered ?? []);
  const open = (index: number): boolean => unanswered.has(entry.sentToIds?.[index] ?? "");
  return { sent: names.filter((_, index) => !open(index)), unconfirmed: names.filter((_, index) => open(index)) };
}
