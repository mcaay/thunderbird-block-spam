// The decision log: stored in chunks and capped at 5000 entries. Message bodies are never stored.

import type { LogMeta } from "./keys";
import { asArray, asBoolean, asNumber, asOneOf, asRecord, asString, ValidationError } from "./settings";
import type { Action, FolderRef, LogEntry, MessageInfo, Outcome } from "./types";

/** Each logged decision rewrites the newest chunk, so chunks are kept small. */
export const LOG_CHUNK_SIZE = 50;
export const LOG_MAX_ENTRIES = 5000;
export const LOG_MAX_CHUNKS = LOG_MAX_ENTRIES / LOG_CHUNK_SIZE;
export const LOG_SUBJECT_LIMIT = 200;
export const LOG_DETAIL_LIMIT = 300;
/** A longer Message-ID is not stored: it could not be looked up when cut. */
export const LOG_MESSAGE_ID_LIMIT = 300;
/**
 * The reason of an entry that only records where the mail of a message went: its decision was not made, because
 * something changed while it was being scored (protection paused, the account or a service switched off). It
 * decides nothing, and the message is not recorded as processed.
 */
export const REASON_UNDECIDED = "undecided";

export { EMPTY_LOG_META, logChunkKey } from "./keys";
export type { LogMeta } from "./keys";

/** The entry about a message in an account of this name, with nothing decided: `fields` on top of the empty values. */
export function logEntry(message: MessageInfo, time: number, account: string, fields: Partial<LogEntry> = {}): LogEntry {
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

export interface LogWrite {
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

function asFolder(value: unknown, path: string): FolderRef {
  const record = asRecord(value, path);
  return { accountId: asString(record.accountId, `${path}.accountId`), path: asString(record.path, `${path}.path`) };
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
    reason: asString(record.reason, `${path}.reason`),
    detail: asString(record.detail, `${path}.detail`),
    observed: asBoolean(record.observed, `${path}.observed`),
    test: asBoolean(record.test, `${path}.test`),
    // Entries logged before the field existed have none. They load with an empty value.
    messageId: record.messageId === undefined ? "" : asString(record.messageId, `${path}.messageId`),
    // Entries logged before the copy was identified have neither: their actions accept only a single copy.
    ...(record.copy === undefined ? {} : { copy: asString(record.copy, `${path}.copy`) }),
    ...(record.folder === undefined ? {} : { folder: asFolder(record.folder, `${path}.folder`) }),
    ...(record.markedRead === undefined ? {} : { markedRead: asBoolean(record.markedRead, `${path}.markedRead`) }),
    ...(record.forged === undefined ? {} : { forged: asBoolean(record.forged, `${path}.forged`) }),
    ...(record.sentTo === undefined ? {} : { sentTo: asArray(record.sentTo, `${path}.sentTo`, asString) }),
    ...sentToIds(record, path),
  };
}

/** The ids of the services in sentTo: one for each of them, or none in entries logged before they were kept. */
function sentToIds(record: Record<string, unknown>, path: string): Pick<LogEntry, "sentToIds"> {
  if (record.sentToIds === undefined) {
    return {};
  }
  const ids = asArray(record.sentToIds, `${path}.sentToIds`, asString);
  if (!Array.isArray(record.sentTo) || record.sentTo.length !== ids.length) {
    throw new ValidationError(`${path}.sentToIds: expected one id for each service in sentTo`);
  }
  return { sentToIds: ids };
}

export { logEntryKey } from "./keys";
