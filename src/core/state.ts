// In-memory application state and its persistence. The background page is the only
// writer; nothing depends on this object surviving, it is rebuilt from storage.

import { buildPublicDomains } from "./address";
import { serverDomainsOf } from "./authResults";
import { isDeferred, trustOnPass } from "./decision";
import { accountProtected, monitoredSinceAfter, screeningSinceAfter, unreadAfter, withCoverage } from "./folders";
import { DEFAULT_FORWARD_LABELS, EARLIER_FORWARD_LABELS } from "./forward";
import { PendingSentCopies } from "./learning";
import type { ScannedAccount, UnreadFolder } from "./folders";
import { addEntry, entriesFromArray, keyOf, removeEntry } from "./lists";
import type { AddResult, EntryMap, NewEntry } from "./lists";
import {
  EMPTY_LOG_META,
  KEY_ACCESS_POINTS,
  KEY_AUTHSERV,
  KEY_ENTRIES,
  KEY_LAST_COMMAND,
  KEY_LOG_META,
  KEY_META,
  KEY_MOVED_REPLIES,
  KEY_PASSED,
  KEY_PENDING_DISPATCHES,
  KEY_PENDING_SENT,
  KEY_SCORING_LEDGER,
  KEY_SENT_WATCHED,
  KEY_SETTINGS,
  KEY_TRIES,
  KEY_TRUST_PASSES,
  logChunkKey,
  PREFIX_LOG,
  PREFIX_PROCESSED_IN,
  PREFIX_PROCESSED_SENT,
} from "./keys";
import type { LogMeta } from "./keys";
import { appendLog, unconfirmedEntries, validateLogEntry, validateLogMeta } from "./log";
import { effortBefore, withoutOldDefault } from "./oldModels";
import { UNRESOLVED_FORWARD_DAYS, UnresolvedForwardIndex } from "./problems";
import type { UnresolvedForwards } from "./problems";
import type { KeyValueStore } from "./ports";
import { isReceivedId, ProcessedSet } from "./processed";
import { REASONS } from "./reasons";
import { INCOMING_TRIES, MessageTries, MovedReplies, PassedIndex, PendingDispatches, ScoringCeiling, ScoringPaused, SENT_TRIES } from "./recent";
import type { MovedReply, PendingDispatch } from "./recent";
import {
  asArray,
  asRecord,
  asString,
  defaultSettings,
  isRecord,
  rebaseSettings,
  validateAccessPoints,
  validateEntries,
  validateSettings,
  ValidationError,
} from "./settings";
import type { AccessPoint, Entry, FolderRef, LogEntry, Settings } from "./types";

export type ProcessedKind = "in" | "sent";

/** The messages a log entry records as processed, in the same write, and when they were handled. */
export interface ProcessedRecord {
  kind: ProcessedKind;
  ids: readonly string[];
  now: number;
}

export interface Meta {
  /** Time of the previous tick. Null before the first tick. */
  lastTick: number | null;
  /** Stable, opaque host id for ChatGPT plan sign-in (ext_agent_host_id). */
  hostId: string;
  /** See AppState.scanned. */
  scanned: ScannedAccount[] | null;
  /** See AppState.scanFrom. */
  scanFrom: number | null;
  /** See AppState.scanFromUnknown. Missing in meta stored before it. */
  scanFromUnknown: boolean;
  /** See AppState.sentUnread. Missing in meta stored before it. */
  sentUnread: string[];
  /** See AppState.mailConsentSeen. */
  mailConsentSeen: boolean;
  /** See AppState.forwardingChangedAt. */
  forwardingChangedAt: number | null;
  /** See AppState.joinedAi. Missing in meta stored before it. */
  joinedAi: string[];
  /** See AppState.joinedNotice. Missing in meta stored before it. */
  joinedNotice: string[];
  /** See AppState.screeningSince. Missing in meta stored before it. */
  screeningSince: Record<string, number>;
  /** See AppState.monitoredSince. Missing in meta stored before it. */
  monitoredSince: Record<string, number>;
  /** See AppState.couldSend. Missing in meta stored before it: then taken from what the meta and the settings say, see couldSendBefore. */
  couldSend: string[];
  /** The old default models of the services became the newest of their families, see oldModels.ts. Missing in meta stored before it. */
  modelsConverted: true;
  /** See AppState.unreadFolders. Missing while every folder could be read. */
  unreadFolders?: readonly UnreadFolder[];
  /** See AppState.knownAccounts. Missing in meta stored before it. */
  knownAccounts?: readonly string[];
}

/** The folders a check could not read, read leniently: what is none is left out. They only make a warning, and the next check finds them anew. */
function unreadFoldersFrom(value: unknown): UnreadFolder[] {
  return !Array.isArray(value)
    ? []
    : value.flatMap((item): UnreadFolder[] =>
        isRecord(item) && typeof item.accountId === "string" && typeof item.path === "string" && (item.list === "monitored" || item.list === "sent")
          ? [{ accountId: item.accountId, path: item.path, list: item.list, last: typeof item.last === "number" && Number.isFinite(item.last) ? item.last : null }]
          : [],
      );
}

/**
 * The accounts whose mail could go to AI services, for meta stored before they were kept: those a scan read that are
 * protected now (one that waits for its scan may never have been protected with its scan done), those the user protects
 * without the scan, and those announced already. Accounts protected again after an update wait with their earlier
 * moment, which keeps them unannounced anyway.
 */
function couldSendBefore(scanned: readonly ScannedAccount[] | null, settings: Pick<Settings, "accountSwitches">, joinedAi: readonly string[]): string[] {
  const protectedNow = (accountId: string): boolean => settings.accountSwitches.find((item) => item.accountId === accountId)?.on !== false;
  return [
    ...new Set([
      ...(scanned ?? []).map((item) => item.accountId).filter(protectedNow),
      ...settings.accountSwitches.filter((item) => item.on && item.scan === "skipped").map((item) => item.accountId),
      ...joinedAi,
    ]),
  ];
}

/** A list of account ids of the meta, read leniently: what is not one is left out, and a missing list is empty. */
function accountIdList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string"))] : [];
}

/** Moments per account of the meta, read leniently: what is not a time is left out, and a missing record is empty. */
function accountTimes(value: unknown): Record<string, number> {
  const times: Record<string, number> = {};
  if (isRecord(value)) {
    for (const [accountId, time] of Object.entries(value)) {
      if (typeof time === "number" && Number.isFinite(time)) {
        times[accountId] = time;
      }
    }
  }
  return times;
}

/** The settings of forwarded mail: the forwarding mailboxes, the labels of their header lines, and the choice for mail without its original sender. */
function forwardingOf(settings: Settings): string {
  return JSON.stringify([settings.forwardingMailboxes, settings.forwardLabels, settings.forwardUnresolved]);
}

/** A stored moment, or null. */
function asTimeOrNull(value: unknown, path: string): number | null {
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new ValidationError(`${path}: expected a number or null`);
  }
  return value;
}

function validateScanned(value: unknown): ScannedAccount[] | null {
  if (value === null) {
    return null;
  }
  return asArray(value, "meta.scanned", (item, path) => {
    const record = asRecord(item, path);
    return { accountId: asString(record.accountId, `${path}.accountId`), folders: asArray(record.folders, `${path}.folders`, asString) };
  });
}

/**
 * The stored moments of the Sent watch, read leniently: a value that is not a time is left out, and then the watch
 * reads from the previous tick, as before the moments were kept.
 */
function sentWatchedFrom(value: unknown): Map<string, number> {
  const watched = new Map<string, number>();
  if (isRecord(value)) {
    for (const [accountId, time] of Object.entries(value)) {
      if (typeof time === "number" && Number.isFinite(time)) {
        watched.set(accountId, time);
      }
    }
  }
  return watched;
}

/** Entries that only a scan of the sent mail writes. */
function holdsScanEntries(entries: EntryMap): boolean {
  return [...entries.values()].some((entry) => entry.source === "scan");
}

/** What AppState.commit makes the live state. */
interface CommitNext {
  settings: Settings;
  entries: EntryMap;
  accessPoints: AccessPoint[];
  scanned?: readonly ScannedAccount[];
}

/** The services an edit was made from were replaced while it waited to be stored: nothing of it was stored. */
export class ServicesReplaced extends Error {}

export class AppState {
  settings: Settings;
  entries: EntryMap;
  accessPoints: AccessPoint[];
  lastTick: number | null;
  hostId: string;
  /**
   * What complete scans of the sent mail read (each ran to its end with no folder left unread and no end date that
   * had passed): per account, its Sent folders. An account, or a Sent folder of it, that is not in it was never
   * scanned, and the people the user writes to from there count as unknown senders. Contacts learned in other ways
   * (a message sent, the Sent folders watched, a trust by hand) never stand in for it.
   * Null for an installation from before this whose scan wrote entries: it counts as scanned while each of its
   * accounts waits for a scan of its own (see coverAccounts in the background), until a complete scan replaces it.
   */
  scanned: ScannedAccount[] | null;
  /** The start date of the last complete scan, the user's choice of how far back the contacts go. Null for none. */
  scanFrom: number | null;
  /**
   * The record of scans was not written by a scan of this version (taken over from an earlier one, or from an imported
   * file), so nobody knows whether a start date limited it. Until the next complete scan.
   */
  scanFromUnknown: boolean;
  /**
   * The accounts of which the last watch could not read every Sent folder: whom the user wrote to is not known there.
   * Stored, so that it is known also right after the background page was closed.
   */
  sentUnread: ReadonlySet<string>;
  /** The monitored and the Sent folders the last check of them could not read, with when they were last read: the Overview names them. */
  unreadFolders: readonly UnreadFolder[];
  /**
   * Thunderbird was seen to grant one of the permissions to send mail (personal communications, personally
   * identifying information). Where it has data collection permissions, both are needed after this: one missing
   * means the user withdrew it, and nothing is sent.
   */
  mailConsentSeen: boolean;
  /**
   * Per account, when a watch that read every Sent folder of it started. The next watch reads from there (minus the
   * window for late arrivals), so that a time in which the folders could not be read is caught up, however long.
   */
  readonly sentWatched: Map<string, number>;
  /**
   * When the settings of forwarded mail last changed (the forwarding mailboxes, their labels, the choice for mail
   * without its original sender). The warning about forwarded mail sent without its original sender counts only mail
   * decided after it: a change is the user's answer to it. Null before any change.
   */
  forwardingChangedAt: number | null;
  /**
   * The accounts that were announced when they joined the mail AI services get: an account that waited for the scan of
   * its own sent mail and became protected while a service was switched on. Each is announced once.
   */
  joinedAi: string[];
  /** The accounts of joinedAi whose notice the Overview still shows: until the user dismisses it. */
  joinedNotice: string[];
  /**
   * Per account, when its screening folder was chosen: in its menu, by "Create folder" or by an import that set it. The
   * sweep releases only mail that arrived after it, so that messages that were in the folder before stay where they are.
   * An account whose folder was chosen before this was kept has no time: it counts as 0. Read it as
   * `state.meta.screeningSince[accountId] ?? 0`.
   */
  screeningSince: Record<string, number>;
  /**
   * Per folder the user added to the monitored folders, by its key (see folderKey), when it was added: in the Incoming
   * pane, again after it was removed, or by an import that adds it. Mail that was in the folder before is not its new
   * mail. A folder added before this was kept has no time: it counts as 0. Read it as
   * `state.meta.monitoredSince[folderKey(folder)] ?? 0`.
   */
  monitoredSince: Record<string, number>;
  /**
   * The accounts whose mail could go to AI services from some moment on: protected while the installation counted as
   * scanned, or protected by the user without the scan. An account that waited for its scan and becomes protected
   * without being in it joins the mail AI services get for the first time and is announced (see joinedAi); one in it
   * sent before, for example one that waits again because a new Sent folder came.
   */
  couldSend: string[];
  /**
   * The accounts there were at some check, so that one that comes before the first complete scan is known as added
   * later (see Settings.newAccountsAi). Null until the first check: whatever there is then was there before.
   */
  knownAccounts: readonly string[] | null;
  /** Set when a white list entry was added. Cleared by the screening sweep. */
  whiteAdded = false;

  publicDomains: Set<string> = new Set();
  forwardingMailboxes: Set<string> = new Set();
  /** The registrable domains the user named as the receiving server's own (see serverDomainsOf in core/authResults.ts). */
  serverDomains: Set<string> = new Set();
  /** The Sent copies that an earlier version kept waiting, and whose recipients' mail waits with them until they are decided. */
  readonly pendingSent: PendingSentCopies;
  /** The senders whose mail passed in a real decision of the log. */
  readonly passed = new PassedIndex();
  /**
   * The senders whose mail passed as a direct message the account's server verified, with its text read (see
   * LogEntry.verifiedPass): only such a pass counts as the first one when senders whose mail passed are trusted.
   */
  readonly trustPasses = new PassedIndex();
  /** How many messages were sent for scoring in the last hour, kept under its own key, apart from the log. */
  readonly ceiling = new ScoringCeiling();
  /** The tries and waits of messages that are not decided yet, kept under their own key, see MessageTries. */
  readonly tries = new MessageTries();
  /** The replies moved away before the message they answer was found, kept under their own key, see MovedReplies. */
  readonly movedReplies = new MovedReplies();
  /** The requests whose message is not logged yet, kept under their own key, see PendingDispatches. */
  private readonly pending = new PendingDispatches();
  /** Forwarded mail without its original sender that went to AI services, by the log. */
  private readonly unresolved = new UnresolvedForwardIndex();

  private readonly processed: Record<ProcessedKind, ProcessedSet>;
  private logMeta: LogMeta;
  private lastLogChunk: LogEntry[];
  /**
   * Every log chunk that may be in storage: those found when the state loaded, also outside the range of the log meta
   * (left by a Clear or a trim whose removal failed), and every chunk written since. A key leaves it only once its
   * removal succeeded, so that Clear removes everything that is really there.
   */
  private readonly logKeys: Set<string>;
  /** The Clear that runs: an append waits for it, so that nothing is written into a chunk it is removing. */
  private clearing: Promise<void> | null = null;
  /** The appends of the log, one after the other (see append). */
  private appending: Promise<void> = Promise.resolve();
  /**
   * Decisions whose write failed, with the messages they record as processed, oldest first: in memory, written again
   * by writeUnwritten. A restart forgets them, and their messages are then decided again.
   */
  private readonly unwritten: { entry: LogEntry; processed: ProcessedRecord }[] = [];
  /** The unwritten decisions a writeUnwritten is writing, so that one running at the same time does not write them twice. */
  private readonly rewriting = new Set<{ entry: LogEntry; processed: ProcessedRecord }>();
  private entriesSave: Promise<void> | null = null;
  /** The commit that replaces the services, while it is stored. Never rejects. */
  private replacing: Promise<void> | null = null;
  /** Set by a reset: this state is gone, and nothing it still holds is written any more. */
  private retired = false;

  private constructor(
    private readonly store: KeyValueStore,
    private readonly bundledPublicDomains: readonly string[],
    parts: {
      settings: Settings;
      entries: EntryMap;
      accessPoints: AccessPoint[];
      meta: Meta;
      processedIn: ProcessedSet;
      processedSent: ProcessedSet;
      logMeta: LogMeta;
      lastLogChunk: LogEntry[];
      logEntries: LogEntry[];
      logKeys: string[];
      sentWatched: unknown;
      passed: unknown;
      trustPasses: unknown;
      pendingSent: unknown;
    },
  ) {
    this.settings = parts.settings;
    this.entries = parts.entries;
    this.accessPoints = parts.accessPoints;
    this.lastTick = parts.meta.lastTick;
    this.hostId = parts.meta.hostId;
    this.scanned = parts.meta.scanned;
    this.scanFrom = parts.meta.scanFrom;
    this.scanFromUnknown = parts.meta.scanFromUnknown;
    this.sentUnread = new Set(parts.meta.sentUnread);
    this.unreadFolders = parts.meta.unreadFolders ?? [];
    this.mailConsentSeen = parts.meta.mailConsentSeen;
    this.forwardingChangedAt = parts.meta.forwardingChangedAt;
    this.joinedAi = parts.meta.joinedAi;
    this.joinedNotice = parts.meta.joinedNotice;
    this.screeningSince = parts.meta.screeningSince;
    this.monitoredSince = parts.meta.monitoredSince;
    this.couldSend = parts.meta.couldSend;
    this.knownAccounts = parts.meta.knownAccounts ?? null;
    this.processed ={ in: parts.processedIn, sent: parts.processedSent };
    this.logMeta = parts.logMeta;
    this.lastLogChunk = parts.lastLogChunk;
    this.logKeys = new Set(parts.logKeys);
    this.sentWatched = sentWatchedFrom(parts.sentWatched);
    this.pendingSent = new PendingSentCopies({ set: (items) => this.put(items), remove: (keys) => this.drop(keys) }, KEY_PENDING_SENT, parts.pendingSent);
    // The senders whose mail passed are kept under their own key; an installation from before is built from the log.
    if (!this.passed.restore(parts.passed)) {
      for (const entry of parts.logEntries) {
        this.passed.add(entry);
      }
    }
    if (!this.trustPasses.restore(parts.trustPasses)) {
      for (const entry of parts.logEntries.filter(verifiedPass)) {
        this.trustPasses.add(entry);
      }
    }
    for (const entry of parts.logEntries) {
      this.unresolved.add(entry);
    }
    this.refreshDerived();
  }

  /**
   * Builds the state from everything in storage. Missing keys get defaults, which
   * are stored. Data that fails validation throws a ValidationError and nothing is
   * written: nothing is repaired automatically.
   */
  static async load(
    raw: Record<string, unknown>,
    store: KeyValueStore,
    bundledPublicDomains: readonly string[],
    now: number,
  ): Promise<AppState> {
    const fresh: Record<string, unknown> = {};

    let settings: Settings;
    if (raw[KEY_SETTINGS] === undefined) {
      settings = defaultSettings(now);
      fresh[KEY_SETTINGS] = settings;
    } else {
      settings = validateSettings(raw[KEY_SETTINGS]);
      if (settings.forwardLabels.join("\n") === EARLIER_FORWARD_LABELS.join("\n")) {
        // The labels an earlier version had by default, unchanged: the labels of more languages join them.
        settings = { ...settings, forwardLabels: [...DEFAULT_FORWARD_LABELS] };
        fresh[KEY_SETTINGS] = settings;
      }
    }

    const entries = entriesFromArray(raw[KEY_ENTRIES] === undefined ? [] : validateEntries(raw[KEY_ENTRIES]));
    const accessPoints = raw[KEY_ACCESS_POINTS] === undefined ? [] : validateAccessPoints(raw[KEY_ACCESS_POINTS]);
    // Once after the update: an exact id somebody chooses later stays.
    const modelsConverted = isRecord(raw[KEY_META]) && raw[KEY_META].modelsConverted === true;
    if (!modelsConverted) {
      for (const point of accessPoints) {
        const model = withoutOldDefault(point);
        if (model !== point.model) {
          point.model = model;
          // The settings page reads what is stored.
          fresh[KEY_ACCESS_POINTS] = accessPoints;
        }
        const effort = effortBefore(point);
        if (effort !== undefined) {
          point.effort = effort;
          fresh[KEY_ACCESS_POINTS] = accessPoints;
        }
      }
    }

    let meta: Meta;
    // Stored before the scan was remembered: a scan that wrote entries is taken as complete (null, see scanned), so
    // that an update does not ask for the scan again.
    const migratedScan = holdsScanEntries(entries) ? null : [];
    if (raw[KEY_META] === undefined) {
      meta = {
        lastTick: null,
        hostId: `urn:uuid:${crypto.randomUUID()}`,
        scanned: migratedScan,
        scanFrom: null,
        scanFromUnknown: false,
        sentUnread: [],
        mailConsentSeen: false,
        forwardingChangedAt: null,
        joinedAi: [],
        joinedNotice: [],
        screeningSince: {},
        monitoredSince: {},
        couldSend: [],
        modelsConverted: true,
      };
      fresh[KEY_META] = meta;
    } else {
      const record = asRecord(raw[KEY_META], KEY_META);
      const lastTick = asTimeOrNull(record.lastTick, "meta.lastTick");
      const mailConsentSeen = record.mailConsentSeen === undefined ? false : record.mailConsentSeen;
      if (typeof mailConsentSeen !== "boolean") {
        throw new ValidationError("meta.mailConsentSeen: expected a boolean");
      }
      const scanned = record.scanned === undefined ? migratedScan : validateScanned(record.scanned);
      const scanFrom = asTimeOrNull(record.scanFrom ?? null, "meta.scanFrom");
      const forwardingChangedAt = asTimeOrNull(record.forwardingChangedAt ?? null, "meta.forwardingChangedAt");
      meta = {
        lastTick,
        hostId: asString(record.hostId, "meta.hostId"),
        scanned,
        scanFrom,
        scanFromUnknown: record.scanFromUnknown === true,
        sentUnread: accountIdList(record.sentUnread),
        mailConsentSeen,
        forwardingChangedAt,
        joinedAi: accountIdList(record.joinedAi),
        joinedNotice: accountIdList(record.joinedNotice),
        screeningSince: accountTimes(record.screeningSince),
        monitoredSince: accountTimes(record.monitoredSince),
        couldSend: record.couldSend === undefined ? couldSendBefore(scanned, settings, accountIdList(record.joinedAi)) : accountIdList(record.couldSend),
        modelsConverted: true,
        unreadFolders: unreadFoldersFrom(record.unreadFolders),
        ...(record.knownAccounts === undefined ? {} : { knownAccounts: accountIdList(record.knownAccounts) }),
      };
      // Taken once from what is stored now and kept: the switches change, and with them what it would be taken as.
      if (record.scanned === undefined || record.couldSend === undefined || !modelsConverted) {
        fresh[KEY_META] = meta;
      }
    }

    const buckets: Record<ProcessedKind, Record<string, string[]>> = { in: {}, sent: {} };
    for (const [key, value] of Object.entries(raw)) {
      const kind = key.startsWith(PREFIX_PROCESSED_IN)
        ? "in"
        : key.startsWith(PREFIX_PROCESSED_SENT)
          ? "sent"
          : null;
      if (kind !== null) {
        const day = key.slice((kind === "in" ? PREFIX_PROCESSED_IN : PREFIX_PROCESSED_SENT).length);
        buckets[kind][day] = asArray(value, key, asString);
      }
    }

    // Every chunk the pages read is checked, not only the newest one that is appended to.
    const logMeta = raw[KEY_LOG_META] === undefined ? EMPTY_LOG_META : validateLogMeta(raw[KEY_LOG_META]);
    let lastLogChunk: LogEntry[] = [];
    const logEntries: LogEntry[] = [];
    for (let index = logMeta.first; index <= logMeta.last; index += 1) {
      const key = logChunkKey(index);
      if (raw[key] !== undefined) {
        const chunk = asArray(raw[key], key, validateLogEntry);
        logEntries.push(...chunk);
        if (index === logMeta.last) {
          lastLogChunk = chunk;
        }
      }
    }

    // Every log chunk in storage, also one outside the range of the meta that a failed removal left behind.
    const logKeys = Object.keys(raw).filter((key) => key.startsWith(PREFIX_LOG));

    if (Object.keys(fresh).length > 0) {
      await store.set(fresh);
    }
    const state = new AppState(store, bundledPublicDomains, {
      settings,
      entries,
      accessPoints,
      meta,
      processedIn: new ProcessedSet(buckets.in),
      processedSent: new ProcessedSet(buckets.sent),
      logMeta,
      lastLogChunk,
      logEntries,
      logKeys,
      sentWatched: raw[KEY_SENT_WATCHED],
      passed: raw[KEY_PASSED],
      trustPasses: raw[KEY_TRUST_PASSES],
      pendingSent: raw[KEY_PENDING_SENT],
    });
    if (!PassedIndex.valid(raw[KEY_PASSED])) {
      // Built from the log: stored, so that clearing the log keeps it.
      await store.set({ [KEY_PASSED]: state.passed.stored() });
    }
    if (!PassedIndex.valid(raw[KEY_TRUST_PASSES])) {
      await store.set({ [KEY_TRUST_PASSES]: state.trustPasses.stored() });
    }
    // The messages sent for scoring in the last hour: the ceiling holds across an unload of the background, whatever
    // happens to the log.
    state.ceiling.load(raw[KEY_SCORING_LEDGER], now);
    // The tries and waits of messages that are not decided yet: each check goes on where the one before it stopped,
    // also when the background page was unloaded in between.
    state.tries.load(raw[KEY_TRIES], now);
    state.movedReplies.load(raw[KEY_MOVED_REPLIES], now);
    // What a version before 2026-12-01 learned about the server of each account: the server is read in each message
    // itself now (see receivingServer in core/authResults.ts), so the record goes. One that cannot be removed now
    // is tried again at the next start.
    if (raw[KEY_AUTHSERV] !== undefined) {
      await store.remove([KEY_AUTHSERV]).catch(() => undefined);
    }
    // Chunks outside the range of the log are no part of it: what a Clear or a trim could not remove goes now. One
    // that cannot be removed now stays known, and the next Clear removes it.
    await state.dropLogKeys(state.unusedLogKeys()).catch(() => undefined);
    // Requests whose message was never logged: the background stopped after they went, or right before. The Log says
    // where the mail may have gone. When that cannot be stored now, they stay for the next start.
    const interrupted = PendingDispatches.read(raw[KEY_PENDING_DISPATCHES]);
    if (interrupted.length > 0) {
      await state.logInterrupted(interrupted).catch(() => state.pending.set(interrupted));
    } else if (raw[KEY_PENDING_DISPATCHES] !== undefined && (!Array.isArray(raw[KEY_PENDING_DISPATCHES]) || raw[KEY_PENDING_DISPATCHES].length > 0)) {
      await store.remove([KEY_PENDING_DISPATCHES]).catch(() => undefined);
    }
    return state;
  }

  /** Logs dispatches that were interrupted as not confirmed, and forgets them, in one write. */
  private async logInterrupted(dispatches: readonly PendingDispatch[]): Promise<void> {
    let meta = this.logMeta;
    let chunk = this.lastLogChunk;
    const writes: Record<string, unknown> = { [KEY_PENDING_DISPATCHES]: [] };
    const removed: string[] = [];
    for (const entry of unconfirmedEntries(dispatches)) {
      const write = appendLog(meta, chunk, entry);
      meta = write.meta;
      chunk = write.chunk;
      writes[logChunkKey(write.chunkIndex)] = write.chunk;
      removed.push(...write.removeChunks.map(logChunkKey));
    }
    writes[KEY_LOG_META] = meta;
    for (const key of Object.keys(writes).filter((name) => name.startsWith(PREFIX_LOG))) {
      this.logKeys.add(key);
    }
    await this.put(writes);
    this.logMeta = meta;
    this.lastLogChunk = chunk;
    await this.dropLogKeys(removed.filter((key) => writes[key] === undefined)).catch(() => undefined);
  }

  /**
   * Notes a request before it carries the mail of a message (see PendingDispatches) and, with `count`, the message in
   * the hourly ledger, in one write. Rejects when that cannot be stored: the request is not to go then. A request to a
   * service whose earlier request with this mail is noted already (the resend after a renewed sign-in) keeps that note.
   * Resolves to `release`, which takes the note and the count back when the request does not go after all, so that
   * nothing says it was sent; the earlier note of a request that went stays. Rejects with ScoringPaused, and takes
   * nothing, when the message would be one more than a ceiling allows: asked here, with nothing awaited before its
   * place is taken, because other messages are decided at the same time.
   */
  async reserveDispatch(dispatch: PendingDispatch, count: boolean, now: number): Promise<() => Promise<void>> {
    const pause = count ? this.ceiling.pause(now) : null;
    if (pause !== null) {
      throw new ScoringPaused(pause);
    }
    const earlier = this.pending.has(dispatch);
    const items = earlier ? this.pending.all() : this.pending.with(dispatch);
    const added = earlier ? undefined : items.at(-1);
    this.pending.set(items);
    const writes: Record<string, unknown> = { [KEY_PENDING_DISPATCHES]: items };
    if (count) {
      writes[KEY_SCORING_LEDGER] = this.ceiling.note(now);
    }
    if (!earlier || count) {
      try {
        await this.put(writes);
      } catch (error) {
        // Not stored, so not sent: the note and the count go again.
        this.pending.set(this.pending.all().filter((item) => item !== added));
        if (count) {
          this.ceiling.giveBack(now);
        }
        throw error;
      }
    }
    return async () => {
      const back: Record<string, unknown> = count ? { [KEY_SCORING_LEDGER]: this.ceiling.giveBack(now) } : {};
      const left = this.pending.all().filter((item) => item !== added);
      if (added === undefined || left.length === this.pending.all().length) {
        // A count that cannot be stored as given back stays in storage until the next message is counted: that errs on
        // the side of sending less.
        await (count ? this.put(back).catch(() => undefined) : undefined);
        return;
      }
      this.pending.set(left);
      // When that cannot be stored, the note is kept in memory too, so that the entry of the message settles it.
      await this.put({ ...back, [KEY_PENDING_DISPATCHES]: left }).catch(() => this.pending.set([...this.pending.all(), added]));
    };
  }

  /** Forgets the dispatches of a copy whose handling ended without an entry in the log: no request of it went. */
  async settleDispatches(copy: string, test: boolean): Promise<void> {
    const settled = this.settle(copy, test);
    if (settled !== null) {
      await this.put({ [KEY_PENDING_DISPATCHES]: settled.left }).catch((error: unknown) => {
        settled.undo();
        throw error;
      });
    }
  }

  /** The keys of every chunk of the log, oldest first. */
  private logRangeKeys(): string[] {
    const keys: string[] = [];
    for (let index = this.logMeta.first; index <= this.logMeta.last; index += 1) {
      keys.push(logChunkKey(index));
    }
    return keys;
  }

  /** Chunks in storage that the log does not use. */
  private unusedLogKeys(): string[] {
    const used = new Set(this.logRangeKeys());
    return [...this.logKeys].filter((key) => !used.has(key));
  }

  /** Removes log chunks from storage; they leave logKeys only once that succeeded. */
  private async dropLogKeys(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) {
      return;
    }
    await this.drop([...keys]);
    for (const key of keys) {
      this.logKeys.delete(key);
    }
  }

  /**
   * Ends this state for a reset: from now on every write of it does nothing, so that work still running with it (a
   * scan, a test, a token refresh) cannot bring back what the reset deletes.
   */
  retire(): void {
    this.retired = true;
  }

  private async put(items: Record<string, unknown>): Promise<void> {
    if (!this.retired) {
      await this.store.set(items);
    }
  }

  private async drop(keys: string[]): Promise<void> {
    if (!this.retired) {
      await this.store.remove(keys);
    }
  }

  /** Recomputes the sets derived from settings. Call after settings change. */
  refreshDerived(): void {
    this.publicDomains = buildPublicDomains(
      this.bundledPublicDomains,
      this.settings.publicDomainsAdded,
      this.settings.publicDomainsRemoved,
    );
    this.forwardingMailboxes = new Set(this.settings.forwardingMailboxes);
    this.serverDomains = serverDomainsOf(this.settings.serverDomains);
  }

  /** Scope of entries created by learning, by AI and by shortcuts. */
  newEntryScope(accountId: string): string {
    return this.settings.newEntryScope === "shared" ? "all" : accountId;
  }

  async saveSettings(): Promise<void> {
    this.refreshDerived();
    await this.put({ [KEY_SETTINGS]: this.settings });
  }

  /** Adds an entry in memory. Call saveEntries to store it. */
  addEntry(entry: NewEntry, now: number): AddResult {
    const result = addEntry(this.entries, entry, now);
    if (entry.list === "white" && (result === "added" || result === "moved")) {
      this.whiteAdded = true;
    }
    return result;
  }

  removeEntry(key: string): boolean {
    return removeEntry(this.entries, key);
  }

  /**
   * Puts an entry back exactly as it was, with its source and date, in place of
   * whatever holds its key now. For Undo. Call saveEntries to store it.
   */
  restoreEntry(entry: Entry): void {
    this.entries.set(keyOf(entry), { ...entry });
    if (entry.list === "white") {
      this.whiteAdded = true;
    }
  }

  /** What the keys hold now, for saveEntriesOrPutBack. */
  entriesAt(keys: Iterable<string>): Map<string, Entry | undefined> {
    return new Map([...keys].map((key) => [key, this.entries.get(key)]));
  }

  /**
   * Stores both lists after a change of keys that held `before` until then, with `extra` in the same write when given.
   * When the write fails, each of those keys gets back what it held, unless it changed again meanwhile, and the error
   * is passed on: the change did not happen, so that what follows from it (mail moved by a new entry, a consumed
   * Undo) does not either, and it can be tried again.
   */
  async saveEntriesOrPutBack(before: ReadonlyMap<string, Entry | undefined>, extra?: Record<string, unknown>): Promise<void> {
    const after = this.entriesAt(before.keys());
    try {
      await (extra === undefined ? this.saveEntries() : this.put({ ...extra, [KEY_ENTRIES]: [...this.entries.values()] }));
    } catch (error) {
      this.putBack(before, after);
      throw error;
    }
  }

  /** Gives each key what it held `before` a change, unless it changed again since it held `after`. */
  private putBack(before: ReadonlyMap<string, Entry | undefined>, after: ReadonlyMap<string, Entry | undefined>): void {
    for (const [key, entry] of before) {
      if (this.entries.get(key) !== after.get(key)) {
        continue;
      }
      if (entry === undefined) {
        this.entries.delete(key);
      } else {
        this.entries.set(key, entry);
      }
    }
  }

  /** Stores both lists. Calls made in the same turn share one write. */
  saveEntries(): Promise<void> {
    if (this.entriesSave === null) {
      this.entriesSave = Promise.resolve().then(() => {
        this.entriesSave = null;
        return this.put({ [KEY_ENTRIES]: [...this.entries.values()] });
      });
    }
    return this.entriesSave;
  }

  /**
   * Stores the services; `extra` joins the same write (the destinations a Save agreed to). While a commit that replaces
   * them is stored this waits for it, and then stores the ones in force: never the replaced ones over the new ones.
   */
  async saveAccessPoints(extra: Record<string, unknown> = {}): Promise<void> {
    // Without a wait the write is issued at once, so that a commit called right after it comes after it.
    while (this.replacing !== null) {
      await this.replacing;
    }
    await this.put({ ...extra, [KEY_ACCESS_POINTS]: this.accessPoints });
  }

  /**
   * Stores `points` as the services, staged: the caller takes them as the live ones only once this succeeded. Rejects
   * with ServicesReplaced, and stores nothing, when a commit that was being stored replaced the services they were made from.
   */
  async saveStagedAccessPoints(points: readonly AccessPoint[], extra: Record<string, unknown> = {}): Promise<void> {
    const from = this.accessPoints;
    while (this.replacing !== null) {
      await this.replacing;
      if (this.accessPoints !== from) {
        throw new ServicesReplaced();
      }
    }
    await this.put({ ...extra, [KEY_ACCESS_POINTS]: points });
  }

  async setLastTick(time: number): Promise<void> {
    this.lastTick = time;
    await this.saveMeta();
  }

  /** Remembers that a watch which started at `time` read every Sent folder of these accounts, see sentWatched. One write. */
  async recordSentWatch(accountIds: readonly string[], time: number): Promise<void> {
    if (accountIds.length === 0) {
      return;
    }
    for (const accountId of accountIds) {
      this.sentWatched.set(accountId, time);
    }
    await this.put({ [KEY_SENT_WATCHED]: Object.fromEntries(this.sentWatched) });
  }

  /** Remembers which accounts have a Sent folder the last watch could not read, see sentUnread. Written only when that changed. */
  async setSentUnread(accountIds: readonly string[]): Promise<void> {
    const before = this.sentUnread;
    this.sentUnread = new Set(accountIds);
    if (before.size !== this.sentUnread.size || accountIds.some((accountId) => !before.has(accountId))) {
      await this.saveMeta();
    }
  }

  /** Remembers which folders of a list a check could not read, see unreadFolders. Written only when that changed. */
  async setUnreadFolders(list: UnreadFolder["list"], failed: readonly FolderRef[], lastRead: (folder: FolderRef) => number | null): Promise<void> {
    const next = unreadAfter(this.unreadFolders, list, failed, lastRead);
    if (JSON.stringify(next) !== JSON.stringify(this.unreadFolders)) {
      this.unreadFolders = next;
      await this.saveMeta();
    }
  }

  /**
   * Remembers a scan of the sent mail that ran to its end, see scanned: what it read joins the record. `anew`: every
   * folder of it gave its mail now. Otherwise one is only known from an earlier scan, whose start date then still holds:
   * the record does not become complete by a folder that gave nothing.
   */
  async recordScan(read: readonly ScannedAccount[], from: number | null, anew = true): Promise<void> {
    this.scanned = withCoverage(this.scanned ?? [], read);
    if (anew || from !== null) {
      this.scanFrom = from;
      this.scanFromUnknown = false;
    }
    await this.saveMeta();
  }

  /**
   * Writes the settings, both lists, the services and the record of what scans read in one storage write, and only
   * then takes them as the live state: a write that fails leaves the old state whole. `extra` joins the same write.
   * `next` is made from the state as it is when this is called; a change made while the write runs (an account kept
   * away from AI services, protection switched off, a sender trusted by hand) is kept: what the commit changed is
   * applied to the settings of that moment, the entries changed meanwhile stay as they are then, and so do the
   * services when the commit keeps them (a merge); what changed so is written again. What stores the services while
   * they are replaced waits for the commit (see saveAccessPoints).
   */
  commit(next: CommitNext, now: number, extra: Record<string, unknown> = {}): Promise<void> {
    // A merge keeps the services: `next` holds the very same ones.
    const keepsPoints = next.accessPoints.length === this.accessPoints.length && next.accessPoints.every((point, index) => point === this.accessPoints[index]);
    const committed = this.writeCommit(next, now, extra, keepsPoints);
    if (!keepsPoints) {
      const replacing: Promise<void> = committed
        .catch(() => undefined)
        .then(() => {
          if (this.replacing === replacing) {
            this.replacing = null;
          }
        });
      this.replacing = replacing;
    }
    return committed;
  }

  private async writeCommit(next: CommitNext, now: number, extra: Record<string, unknown>, keepsPoints: boolean): Promise<void> {
    // Without a new record of scans (a merge), the record and its dates stay as they are.
    const scanned = next.scanned === undefined ? this.scanned : withCoverage([], next.scanned);
    const scanFrom = next.scanned === undefined || (scanned !== null && scanned.length > 0) ? this.scanFrom : null;
    const scanFromUnknown = next.scanned === undefined ? this.scanFromUnknown : (scanned ?? []).length > 0;
    const forwardingChangedAt = forwardingOf(next.settings) === forwardingOf(this.settings) ? this.forwardingChangedAt : now;
    // A screening folder the commit sets (an import) counts from now; one an account keeps keeps its time. So does a
    // folder it adds to the monitored folders.
    const screeningSince = screeningSinceAfter(this.screeningSince, this.settings, next.settings, now);
    const monitoredSince = monitoredSinceAfter(this.monitoredSince, this.settings, next.settings, now);
    const base = structuredClone(this.settings);
    // Entries are replaced, never changed in place: a key that holds another entry after the write was changed meanwhile.
    const baseEntries = new Map(this.entries);
    const basePoints = [...this.accessPoints];
    await this.put({
      ...extra,
      [KEY_SETTINGS]: next.settings,
      [KEY_ENTRIES]: [...next.entries.values()],
      [KEY_ACCESS_POINTS]: next.accessPoints,
      [KEY_META]: this.metaWith({ scanned, scanFrom, scanFromUnknown, forwardingChangedAt, screeningSince, monitoredSince }),
    });
    this.forwardingChangedAt = forwardingChangedAt;
    const changedMeanwhile = JSON.stringify(this.settings) !== JSON.stringify(base);
    const settings = changedMeanwhile ? rebaseSettings(this.settings, base, next.settings) : next.settings;
    // A screening folder chosen meanwhile, which the rebase keeps, counts from now too, and so does a monitored folder.
    this.screeningSince = changedMeanwhile ? screeningSinceAfter(screeningSince, next.settings, settings, now) : screeningSince;
    this.monitoredSince = changedMeanwhile ? monitoredSinceAfter(monitoredSince, next.settings, settings, now) : monitoredSince;
    const sinceMeanwhile = JSON.stringify([this.screeningSince, this.monitoredSince]) !== JSON.stringify([screeningSince, monitoredSince]);
    let entriesMeanwhile = false;
    for (const key of new Set([...baseEntries.keys(), ...this.entries.keys()])) {
      const entry = this.entries.get(key);
      if (entry !== baseEntries.get(key)) {
        entriesMeanwhile = true;
        if (entry === undefined) {
          next.entries.delete(key);
        } else {
          next.entries.set(key, entry);
        }
      }
    }
    // A service added or removed meanwhile (removing one stops its mail) stays so, unless the commit replaced the services.
    const pointsMeanwhile = keepsPoints && (this.accessPoints.length !== basePoints.length || this.accessPoints.some((point, index) => point !== basePoints[index]));
    this.settings = settings;
    this.entries = next.entries;
    this.accessPoints = pointsMeanwhile ? this.accessPoints : next.accessPoints;
    this.scanned = scanned;
    this.scanFrom = scanFrom;
    this.scanFromUnknown = scanFromUnknown;
    this.whiteAdded = true;
    this.refreshDerived();
    if (changedMeanwhile) {
      // What was written meanwhile holds the earlier settings with the change: the settings in force replace it.
      await this.saveSettings();
    }
    if (sinceMeanwhile) {
      await this.saveMeta();
    }
    if (entriesMeanwhile) {
      await this.saveEntries();
    }
    if (pointsMeanwhile) {
      await this.saveAccessPoints();
    }
  }

  /** Replaces the record of what scans read. Empty forgets every scan (an earlier installation without an account to scan). */
  async setScanned(scanned: readonly ScannedAccount[]): Promise<void> {
    this.scanned = withCoverage([], scanned);
    this.scanFromUnknown = scanned.length > 0;
    if (scanned.length === 0) {
      this.scanFrom = null;
    }
    await this.saveMeta();
  }

  /** Remembers whether Thunderbird was seen to grant the permission to send mail, see mailConsentSeen. */
  async setMailConsentSeen(seen: boolean): Promise<void> {
    if (this.mailConsentSeen !== seen) {
      this.mailConsentSeen = seen;
      await this.saveMeta();
    }
  }

  /**
   * Stores the settings, and with them in the same write what their change from `before` started: the time the
   * settings of forwarded mail changed (see forwardingChangedAt), the time a screening folder was chosen (see
   * screeningSince) and the time a folder was added to the monitored folders (see monitoredSince). They are taken at
   * once, like the settings the caller put in force already, so that the sweep never sees a new screening folder, nor a
   * check a new monitored folder, without its time.
   */
  async saveSettingsChanged(before: Settings, now: number): Promise<void> {
    this.refreshDerived();
    const forwardingChanged = forwardingOf(before) !== forwardingOf(this.settings);
    const screeningSince = screeningSinceAfter(this.screeningSince, before, this.settings, now);
    const monitoredSince = monitoredSinceAfter(this.monitoredSince, before, this.settings, now);
    const sinceChanged = JSON.stringify([screeningSince, monitoredSince]) !== JSON.stringify([this.screeningSince, this.monitoredSince]);
    this.screeningSince = screeningSince;
    this.monitoredSince = monitoredSince;
    if (forwardingChanged) {
      this.forwardingChangedAt = now;
    }
    await this.put(forwardingChanged || sinceChanged ? { [KEY_SETTINGS]: this.settings, [KEY_META]: this.metaWith() } : { [KEY_SETTINGS]: this.settings });
  }

  /**
   * Per forwarding mailbox, the forwarded messages of the last days whose original sender was not found and that went
   * to AI services, decided after the settings of forwarded mail last changed.
   */
  unresolvedForwards(now: number): UnresolvedForwards[] {
    return this.unresolved.since(Math.max(now - UNRESOLVED_FORWARD_DAYS * 24 * 60 * 60 * 1000, this.forwardingChangedAt ?? 0));
  }

  /** The record of `meta` as it is now, with `changes`. */
  private metaWith(changes: Partial<Meta> = {}): Meta {
    return {
      lastTick: this.lastTick,
      hostId: this.hostId,
      scanned: this.scanned,
      scanFrom: this.scanFrom,
      scanFromUnknown: this.scanFromUnknown,
      sentUnread: [...this.sentUnread],
      mailConsentSeen: this.mailConsentSeen,
      forwardingChangedAt: this.forwardingChangedAt,
      joinedAi: this.joinedAi,
      joinedNotice: this.joinedNotice,
      screeningSince: this.screeningSince,
      monitoredSince: this.monitoredSince,
      couldSend: this.couldSend,
      modelsConverted: true,
      ...(this.unreadFolders.length === 0 ? {} : { unreadFolders: this.unreadFolders }),
      ...(this.knownAccounts === null ? {} : { knownAccounts: this.knownAccounts }),
      ...changes,
    };
  }

  /** The meta as it is now, to read: for example `state.meta.screeningSince[accountId] ?? 0`. */
  get meta(): Readonly<Meta> {
    return this.metaWith();
  }

  private async saveMeta(): Promise<void> {
    await this.put({ [KEY_META]: this.metaWith() });
  }

  /**
   * Remembers that these accounts joined the mail AI services get, and shows their notice on the Overview. Returns
   * those that were not announced before, in their order: each account is announced once.
   */
  async announceJoined(accountIds: readonly string[]): Promise<string[]> {
    const fresh = [...new Set(accountIds)].filter((accountId) => !this.joinedAi.includes(accountId));
    if (fresh.length > 0) {
      this.joinedAi = [...this.joinedAi, ...fresh];
      this.joinedNotice = [...this.joinedNotice, ...fresh];
      await this.saveMeta();
    }
    return fresh;
  }

  /** Remembers these accounts, see knownAccounts. Stored only when one of them is new. */
  async noteAccounts(accountIds: readonly string[]): Promise<void> {
    const known = this.knownAccounts ?? [];
    if (this.knownAccounts === null || accountIds.some((accountId) => !known.includes(accountId))) {
      this.knownAccounts = [...new Set([...known, ...accountIds])];
      await this.saveMeta();
    }
  }

  /** Remembers that these accounts could send from now on, see couldSend. Stored only when one of them is new. */
  async recordCouldSend(accountIds: readonly string[]): Promise<void> {
    const fresh = [...new Set(accountIds)].filter((accountId) => !this.couldSend.includes(accountId));
    if (fresh.length > 0) {
      this.couldSend = [...this.couldSend, ...fresh];
      await this.saveMeta();
    }
  }

  /** The notice of accounts that joined is dismissed. They are still never announced again. */
  async clearJoinedNotice(): Promise<void> {
    if (this.joinedNotice.length > 0) {
      this.joinedNotice = [];
      await this.saveMeta();
    }
  }

  /** Whether a message was handled: recorded as processed, or decided by a decision whose write failed (see log). */
  isProcessed(kind: ProcessedKind, id: string): boolean {
    return this.processed[kind].has(id) || this.unwritten.some((item) => item.processed.kind === kind && item.processed.ids.includes(id));
  }

  /** The ids of Received lines recorded for an identity (see receivedId), also by a decision whose write failed. */
  receivedIds(kind: ProcessedKind, id: string): string[] {
    const unwritten = this.unwritten.filter((item) => item.processed.kind === kind).flatMap((item) => item.processed.ids);
    return [...this.processed[kind].receivedIds(id), ...unwritten.filter((other) => isReceivedId(other, id))];
  }

  /** Whether records of the identity used before the size was part of it are still held, see legacyProcessedId. */
  holdsLegacyProcessed(kind: ProcessedKind): boolean {
    return this.processed[kind].holdsLegacy();
  }

  /** Records a processed message in memory and adds the part that changed to the writes. False when it was recorded already. */
  private recordProcessed(writes: Record<string, unknown>, kind: ProcessedKind, id: string, now: number): boolean {
    const part = this.processed[kind].add(id, now);
    if (part !== null) {
      writes[(kind === "in" ? PREFIX_PROCESSED_IN : PREFIX_PROCESSED_SENT) + part.key] = part.ids;
    }
    return part !== null;
  }

  /** Records several ids with one write, which also drops what was counted for them (see MessageTries). */
  async markProcessedMany(kind: ProcessedKind, ids: readonly string[], now: number): Promise<void> {
    const writes: Record<string, unknown> = {};
    for (const id of ids) {
      this.recordProcessed(writes, kind, id, now);
    }
    const tries = this.triesWithout(kind, ids, now);
    if (tries !== null) {
      writes[KEY_TRIES] = tries;
    }
    if (Object.keys(writes).length > 0) {
      await this.put(writes).catch((error: unknown) => {
        if (tries !== null) {
          this.tries.unsaved();
        }
        throw error;
      });
    }
  }

  /**
   * Forgets what was counted for messages that are handled now, and gives the record of tries to store with them when
   * it changed, also by a count made while they were decided; null when there is nothing to store.
   */
  private triesWithout(kind: ProcessedKind, ids: readonly string[], now: number): ReturnType<MessageTries["changes"]> {
    for (const id of ids) {
      this.tries.forget(id, kind === "in" ? INCOMING_TRIES : SENT_TRIES);
    }
    return this.tries.changes(now);
  }

  /**
   * Stores the tries and waits counted since the last write, for messages whose decision waits for the next check:
   * a background page that is unloaded before that check then goes on counting where this one stopped. Nothing is
   * written when nothing changed. When the write fails, the next one carries the record, and the error is passed on.
   */
  async saveTries(now: number): Promise<void> {
    const tries = this.tries.changes(now);
    if (tries === null) {
      return;
    }
    await this.put({ [KEY_TRIES]: tries }).catch((error: unknown) => {
      this.tries.unsaved();
      throw error;
    });
  }

  /** Notes a reply that was moved away before the message it answers was found. */
  async noteMovedReply(reply: MovedReply): Promise<void> {
    await this.put({ [KEY_MOVED_REPLIES]: this.movedReplies.add(reply) });
  }

  /** Forgets the moved replies that came back or are no longer looked for, by their identity. */
  async forgetMovedReplies(copies: readonly string[]): Promise<void> {
    if (copies.length > 0) {
      await this.put({ [KEY_MOVED_REPLIES]: this.movedReplies.remove(copies) });
    }
  }

  /** Removes the records older than 30 days; memory forgets them only once they are removed, so a failure is tried again. */
  async pruneProcessed(now: number): Promise<void> {
    const keys = [
      ...this.processed.in.expired(now).map((day) => PREFIX_PROCESSED_IN + day),
      ...this.processed.sent.expired(now).map((day) => PREFIX_PROCESSED_SENT + day),
    ];
    if (keys.length > 0) {
      await this.drop(keys);
    }
    this.processed.in.prune(now);
    this.processed.sent.prune(now);
  }

  /**
   * Appends a log entry. When the entry is the decision about an incoming or sent message, the message is recorded as
   * processed in the same write. A decision whose write fails is kept in memory: its message counts as processed, so
   * that it is not decided again and nothing of it is sent or moved twice, and the next check writes it
   * (writeUnwritten). The error is passed on.
   */
  async log(entry: LogEntry, processed?: ProcessedRecord): Promise<void> {
    if (isDeferred(entry)) {
      // The decision was not made: the message is left for the next check.
      return;
    }
    try {
      await this.append(entry, processed);
    } catch (error) {
      if (processed !== undefined) {
        this.unwritten.push({ entry, processed });
      }
      throw error;
    }
  }

  /**
   * Writes the decisions whose write failed (see log), oldest first, each as one write with what it brings along: only
   * a write, so that nothing of their messages is sent or moved again. One that fails again stays for the next check,
   * and so do those after it; the error is passed on.
   */
  async writeUnwritten(): Promise<void> {
    for (const item of [...this.unwritten]) {
      if (!this.unwritten.includes(item) || this.rewriting.has(item)) {
        continue; // written, or being written, by a call that runs at the same time
      }
      this.rewriting.add(item);
      try {
        await this.append(item.entry, item.processed);
        this.unwritten.splice(this.unwritten.indexOf(item), 1);
      } finally {
        this.rewriting.delete(item);
      }
    }
  }

  /** Appends one entry after the appends before it, so that each one's write is staged and taken back alone. */
  private append(entry: LogEntry, processed?: ProcessedRecord): Promise<void> {
    const run = this.appending.then(() => this.appendNow(entry, processed));
    this.appending = run.catch(() => undefined);
    return run;
  }

  /**
   * Stages everything an entry brings along (the log chunk and its meta, the index of passed senders, the white list
   * entry of a sender whose mail passed, the processed records, the settled notes of its requests and the record of
   * tries without what was counted for its message) and stores it in one write. When that write fails, all of it is
   * taken back in memory, so that nothing holds what storage does not; only the record of tries stays as it is, for the
   * next write to carry: the message counts as handled, and nothing more is counted for it.
   */
  private async appendNow(entry: LogEntry, processed?: ProcessedRecord): Promise<void> {
    // An append waits for a Clear that runs, and goes to the log as the Clear leaves it.
    while (this.clearing !== null) {
      await this.clearing.catch(() => undefined);
    }
    // A sender whose mail passed, which the user trusts such senders for, goes on the white list with its decision,
    // in the same write. Read first: an entry whose sender was listed meanwhile is logged as one that passed, and so is
    // one written after the user switched trusting off, observation mode on or protection off, also when this is a
    // write tried again after it failed.
    if (entry.reason === REASONS.aiBelowTrusted && !this.trustsPassedNow(entry.accountId)) {
      entry.reason = REASONS.aiBelow;
    }
    const trust = trustOnPass(entry, this);
    const held = trust === null ? null : this.entriesAt([keyOf(trust)]);
    const passed = this.passed.added(entry);
    const verified = verifiedPass(entry) ? this.trustPasses.added(entry) : null;
    const logBefore = { meta: this.logMeta, chunk: this.lastLogChunk };
    const write = appendLog(this.logMeta, this.lastLogChunk, entry);
    this.logMeta = write.meta;
    this.lastLogChunk = write.chunk;
    this.logKeys.add(logChunkKey(write.chunkIndex));
    const writes: Record<string, unknown> = { [logChunkKey(write.chunkIndex)]: write.chunk, [KEY_LOG_META]: write.meta };
    if (passed !== null) {
      // In the same write as the decision: the index outlives the log, which keeps only its last 5000 decisions.
      writes[KEY_PASSED] = this.passed.stored();
    }
    if (verified !== null) {
      writes[KEY_TRUST_PASSES] = this.trustPasses.stored();
    }
    if (trust !== null) {
      this.addEntry(trust, entry.time);
      writes[KEY_ENTRIES] = [...this.entries.values()];
    }
    const added = held === null ? null : this.entriesAt(held.keys());
    /** The ids this write records: those not recorded already. */
    const recorded: string[] = [];
    for (const id of processed?.ids ?? []) {
      if (processed !== undefined && this.recordProcessed(writes, processed.kind, id, processed.now)) {
        recorded.push(id);
      }
    }
    // The requests of this copy are on the record now: in the same write, they are settled.
    const settled = entry.copy === undefined ? null : this.settle(entry.copy, entry.test);
    if (settled !== null) {
      writes[KEY_PENDING_DISPATCHES] = settled.left;
    }
    // What was counted for the message while it waited goes with its decision, in the same write.
    const tries = this.triesWithout(processed?.kind ?? "in", processed?.ids ?? [], processed?.now ?? entry.time);
    if (tries !== null) {
      writes[KEY_TRIES] = tries;
    }
    try {
      await this.put(writes);
    } catch (error) {
      if (tries !== null) {
        this.tries.unsaved();
      }
      settled?.undo();
      if (processed !== undefined) {
        for (const id of recorded) {
          this.processed[processed.kind].forget(id, processed.now);
        }
      }
      passed?.();
      verified?.();
      // A Clear that ran meanwhile left the log as it wants it.
      if (this.logMeta === write.meta && this.lastLogChunk === write.chunk) {
        this.logMeta = logBefore.meta;
        this.lastLogChunk = logBefore.chunk;
      }
      // The entry goes with its decision, unless it changed again meanwhile.
      if (held !== null && added !== null) {
        this.putBack(held, added);
      }
      throw error;
    }
    this.unresolved.add(entry);
    // The entry is stored: chunks beyond the limit that cannot be removed now stay known, and the next Clear or start
    // removes them.
    await this.dropLogKeys(write.removeChunks.map(logChunkKey)).catch(() => undefined);
  }

  /**
   * Whether the switches as they are now let a decision that passed put its sender on the white list: trusting such
   * senders is on, observation mode is off, and protection is on, also for the account.
   */
  private trustsPassedNow(accountId: string): boolean {
    const { settings } = this;
    return settings.trustPassedSenders && !settings.observation && settings.protection && accountProtected(settings, accountId);
  }

  /** Forgets the requests of a copy in memory; `undo` notes them again when the write that settles them fails. Null when there are none. */
  private settle(copy: string, test: boolean): { left: PendingDispatch[]; undo: () => void } | null {
    const before = this.pending.all();
    const left = this.pending.without(copy, test);
    if (left === null) {
      return null;
    }
    this.pending.set(left);
    const gone = before.filter((item) => !left.includes(item));
    return { left, undo: () => this.pending.set([...gone, ...this.pending.all()]) };
  }

  /**
   * Empties the log: every chunk in storage goes, also one an earlier Clear or trim could not remove, and with them the
   * last command, which names what it blocked or trusted and the messages it moved. Clears run one after the other,
   * and appends wait for them. Until the chunks are removed nothing changes, so that a Clear that fails leaves the log
   * as it was, in memory and in storage, and can be pressed again. `passed`: the senders whose mail passed are
   * forgotten too, in the write of the emptied log, so that a later AI verdict can list them.
   */
  async clearLog(options: { passed?: boolean } = {}): Promise<void> {
    const before = this.clearing;
    const forgetPassed = options.passed === true;
    const run = (async (): Promise<void> => {
      await before?.catch(() => undefined);
      const chunks = [...new Set([...this.logKeys, ...this.logRangeKeys()])];
      await this.drop([...chunks, KEY_LAST_COMMAND]);
      for (const key of chunks) {
        this.logKeys.delete(key);
      }
      // Chunk numbers keep growing, so a page that still shows old chunks never mixes them with new ones.
      this.logMeta = { first: this.logMeta.last + 1, last: this.logMeta.last + 1 };
      this.lastLogChunk = [];
      this.unresolved.clear();
      // Unless the user forgets them, the senders whose mail passed stay known: an AI verdict on their later mail still
      // lists nobody. Forgotten only once that is stored, so that a write that fails keeps them, in memory too.
      await this.put(
        forgetPassed
          ? { [KEY_LOG_META]: this.logMeta, [KEY_PASSED]: { addresses: [], domains: [] }, [KEY_TRUST_PASSES]: { addresses: [], domains: [] } }
          : { [KEY_LOG_META]: this.logMeta },
      );
      if (forgetPassed) {
        this.passed.clear();
        this.trustPasses.clear();
      }
    })();
    this.clearing = run;
    try {
      await run;
    } finally {
      if (this.clearing === run) {
        this.clearing = null;
      }
    }
  }
}

/** A real decision that passed, which counts as the first pass for trusting its sender (see LogEntry.verifiedPass). */
function verifiedPass(entry: LogEntry): boolean {
  return entry.verifiedPass === true && entry.outcome === "passed" && !entry.test && entry.forged !== true && entry.observed !== true;
}
