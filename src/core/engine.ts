// Orchestration of learning, the incoming pipeline, sweeps, scans and commands.
// Everything here works against ports, so it runs unchanged under test.

import { addressLike, normalizeAddress, parseSender } from "./address";
import { AccessPointError, callsAllSpam, capRefused, capsFor, clearFailure, onAllSpamHold, onToolHold, requestOf, SAMPLE_HOLDS, sameRequest } from "./chain";
import { COMMANDS } from "./commandNames";
import type { CommandName } from "./commandNames";
import { applyCommand, commandEffect, commandTarget, isOwnCopy, undoneEntries } from "./commands";
import type { CommandMessage, CommandPlan, UndoneEntry } from "./commands";
import { attemptsDetail, awaitsOriginal, barredDetail, barredReason, blockingEntry, decideMessage, entryDetail, errorText, gaveUp, isDeferred, leftFolder, listedByVerdict, MessageReader, replyOf, scorePayload, textLeftOut, unreadableDetail, waitsForService } from "./decision";
import { DIAGNOSTICS } from "./diagnostics";
import type { DecisionDeps } from "./decision";
import { accountAsksAi, accountProtected, accountProtectedSince, resolveMonitoredFolders, resolveProtectedFolders, resolveSentFolders, uniqueFolders } from "./folders";
import { coAuthorsOf, forwardKeptAway, fromOfSeveral } from "./forward";
import { authoredByUser, learnRecipientsOf, recipientsOf, SENT_HEADERS_MS, sentCopyByUser, syncIdentities } from "./learning";
import { entryKey, keyOf, matchRead, matchSender, sameEntry, senderEntries, writtenAt } from "./lists";
import { LOG_MESSAGE_ID_LIMIT, logEntry } from "./log";
import { REASON_SENT_UNREADABLE, REASON_UNDECIDED, REASONS } from "./reasons";
import { applyLogAction, expectsMove } from "./logAction";
import type { LogAction, LogChange } from "./logAction";
import { MoveCancelled, moveMessages } from "./move";
import { NOT_SPAM_SAMPLE_PAYLOAD, SAMPLE_PAYLOAD } from "./payload";
import type { AiPort, MailPort } from "./ports";
import { folderKey, FolderNotFound, sameFolder, SendCancelled } from "./ports";
import { legacyProcessedId, Listing, PROCESSED_KEEP_DAYS, processedId, processedIds, receivedId, sameHeaders } from "./processed";
import { Slots } from "./queue";
import { forwardResolution, joinedDispatches, reserveThenCheck, SENT_TRIES, SOON_MS, UNREADABLE_TRIES } from "./recent";
import type { Dispatch, MovedReply, Place, ServiceWait } from "./recent";
import { isSpam } from "./score";
import type { AppState, ProcessedKind } from "./state";
import type { AccessPoint, Entry, FolderRef, ListName, LogEntry, MessageInfo, OutputCap, Scope, Sender, Settings, Target } from "./types";

/** Queries reach back this far before the previous tick, to catch late arrivals. */
export const WINDOW_MS = 48 * 60 * 60 * 1000;
/**
 * The tick looks at mail dated at most this far ahead of the local clock: a sender's clock that runs fast. Mail dated
 * further ahead is handled when it arrives, and does not come back with every tick.
 */
const FUTURE_MS = 24 * 60 * 60 * 1000;
/**
 * Mail dated far ahead of its arrival that arrived longer ago than this is never handled by the tick when its date
 * comes: its record in the processed set, kept for 30 days from when it was handled, may be gone already.
 */
const RECENT_MS = (PROCESSED_KEEP_DAYS - 2) * 24 * 60 * 60 * 1000;
/**
 * At startup and with the first tick of every day, the tick also looks at this many of the newest messages of each
 * monitored folder, in the folder's own order, which is the order of arrival: mail dated far in the past or in the
 * future that arrived without a new mail event is found there, whatever date its sender wrote.
 */
export const NEWEST_COUNT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
const MOVE_BATCH = 100;
/** How often a scan stores the entries it learned, besides at the end of each folder and at its end. */
const SCAN_SAVE_MS = 5000;
const RECIPIENT_CACHE_LIMIT = 5000;
/** How many messages are decided at once: most of the time goes by in waiting for an AI service. */
const DECISIONS_AT_ONCE = 4;
/** Of so many messages it is kept that they are the handled ones (see Engine.another): the oldest go first. */
const COMPARED_LIMIT = 2000;
/** A check for a moment comes so much after it: a timer can end a little early. */
const TIMER_SLACK_MS = 250;
/** And how many of blocked senders beside them: no service is asked about those, so they do not wait for one either. */
const BLOCKED_AT_ONCE = 4;
/** How long new mail waits for the watch of the Sent folders, which goes on beside it. */
const WATCH_WAIT_MS = 1000;
/** How many watches a sent message whose recipients cannot be read holds back the time its account was read to. */
const SENT_UNREADABLE_WATCHES = 3;
interface EngineDeps {
  state: AppState;
  mail: MailPort;
  ai: AiPort;
  /** True while the user's agreement covers the route a request of this service takes. Asked last before a request goes. */
  routeApproved: (point: AccessPoint) => boolean;
  now: () => number;
  /** Asks the other add-ons of the owner about the addresses of a message before it goes to a service, see DecisionDeps. */
  exclusion: DecisionDeps["exclusion"];
  /** Told by a check which of the messages it is about to go through it may decide, before the first one, see `decided`. */
  deciding?: (messageIds: readonly number[]) => void;
  /**
   * Told as soon as an incoming message is decided, or waits longer than for the next check, and whether it was moved:
   * add-ons that wait for the decision (see tb/lock.ts) can go on.
   */
  decided?: (messageId: number, moved: boolean) => void;
  /** Told instead when the next check is to decide the message: the others go on waiting. */
  postponed?: (messageId: number) => void;
  /** Asks for a check so many milliseconds from now, for a message whose decision was put off. */
  soon?: (ms: number) => void;
  /** Waits so many milliseconds. */
  pause?: (ms: number) => Promise<void>;
  /** How many messages are decided at once, DECISIONS_AT_ONCE unless given; not more of blocked senders either. */
  atOnce?: number;
  /** Told of those of `deciding` that the check did not decide. One can wait for the next check since an earlier one. */
  left?: (messageId: number) => void;
  /** What `another` found out while Thunderbird runs, kept over an unload of the background page, and not over a start. */
  compared?: { load(): Promise<string[]>; save(keys: string[]): Promise<void> };
  /** Non-fatal problems, for the console. */
  warn?: (message: string, error?: unknown) => void;
}

/** Account and folder facts looked up once per job. */
interface Context {
  own: Set<string>;
  accountName(accountId: string): string;
  junk(accountId: string): FolderRef | null;
  inbox(accountId: string): FolderRef | null;
  isJunk(folder: FolderRef | null): boolean;
  inboxes: FolderRef[];
  sentDefaults: FolderRef[];
  junkFolders: FolderRef[];
}

interface ScanOptions {
  /** Start of the range, inclusive, epoch milliseconds. Null for no start. */
  from: number | null;
  /** End of the range, exclusive, epoch milliseconds. Null for no end. */
  to: number | null;
  /** Read only these Sent folders. Without it every one. */
  folders?: readonly FolderRef[];
}

/**
 * True when a scan stops at an end date that has passed, so that mail sent after it is not read. An end date later
 * than now reads everything, like no end date.
 */
export function stopsBeforeNow(options: ScanOptions, now: number): boolean {
  return options.to !== null && options.to <= now;
}

export interface ScanProgress {
  running: boolean;
  cancelled: boolean;
  folderIndex: number;
  folderCount: number;
  folder: FolderRef | null;
  scanned: number;
  added: number;
  /** Messages read that the user did not write (see Engine.writtenByUser), so that nobody was learned from them. */
  skipped: number;
  errors: string[];
  /** The folders that `errors` are about: a scan read them not at all or not to their end, or could not store what they gave. */
  failed: FolderRef[];
  /**
   * How many messages the scan will read, when that is known: the Sent folders say how
   * many messages they hold, and the scan has no date limit. Null otherwise.
   */
  total: number | null;
  /** The scan stops at an end date that has passed, so mail sent after it is not read and the scan does not finish setup step 1. */
  untilEndDate: boolean;
}

/** One message a command moved: where it came from and where it went. */
interface CommandMove {
  accountId: string;
  /**
   * Message-ID header. The message is found again by it, since its number changes when it is moved. Empty for a
   * message without one: it is then found by its copy in `to` (see copiesIn).
   */
  messageId: string;
  /**
   * The exact copy that was moved: a hash of its Message-ID, author, date and size (see processedId). Undo moves back
   * only a copy that has it, because the sender writes the Message-ID. Missing in commands stored before it was kept.
   */
  copy?: string;
  /** Its other identity, when loading it changed its size, see LogEntry.also. */
  also?: string;
  from: FolderRef;
  to: FolderRef;
  /** The read state the message had before the command changed it. Missing when the command left it as it was. */
  readBefore?: boolean;
}

/** Everything needed to take a command back: the lists exactly as they were, and the messages to where they were. */
export interface CommandUndo {
  /** Keys of entries to remove. */
  remove: string[];
  /** Entries to put back exactly as they were. */
  restore: Entry[];
  /**
   * The entries the command left at those keys; a key it emptied has none. Undo changes a key only while it still
   * holds what the command wrote there. Missing in commands stored before it was kept.
   */
  written?: Entry[];
  moves: CommandMove[];
}

export interface CommandOutcome {
  plan: CommandPlan;
  moved: number;
  /** The messages that were moved, by the ids they had before. What a command says it moved is read from here, not from the plan. */
  movedIds: number[];
  failures: string[];
  undo: CommandUndo;
}

export interface CommandUndoOutcome {
  /** Messages moved back. */
  moved: number;
  /** Messages that were no longer where the command had put them. */
  notFound: number;
  /** Messages of which more than one copy matches there: none of them was moved. */
  ambiguous: number;
  failures: string[];
  /** Where each message that was moved back is again: the Spam folder, the Inbox, or another folder. */
  back: { place: "junk" | "inbox" | "folder"; folder: FolderRef }[];
  /** What is true again on the lists: the entries that were taken back, see undoneEntries. */
  entries: UndoneEntry[];
  /** The values of entries that were changed since the command: the newer decision, left as it is. */
  kept: string[];
}

export interface TestScoreSummary {
  scored: number;
  failed: number;
}

/** A test that got answers: the score of the sample spam email, and of the sample that is not spam. */
export type AccessPointTestResult = { ok: true; score: number; notSpam: number } | { ok: false; error: string };

/** The sender a command would act on, for the toolbar popup. */
export interface SenderInfo {
  /** Effective sender. Empty when it could not be determined. */
  address: string;
  /** Forwarding mailbox of a wrapped forward, otherwise empty. */
  via: string;
  /**
   * The sender is one of the user's own addresses: Block only moves the message to Junk, and leaves the user's own copy
   * (see isOwnCopy) alone; Trust ignores it.
   */
  own: boolean;
  /** What the domain commands would add: the domain, or with Smart on the address of a sender at a public provider. */
  domainTarget: Target | null;
  /** The list entry that decides this sender now. Null when the sender is on neither list. */
  deciding: Entry | null;
  /**
   * The account, the Message-ID and the identity of the exact copy (see processedId), for finding its decision in
   * the log: a log entry that has an identity is the decision only when it is this one. The Message-ID may be empty.
   */
  accountId: string;
  messageId: string;
  copy: string;
  /** That identity and those it can have been logged under, see processedIds. */
  copies: string[];
  /**
   * Commands that would change nothing: the sender is already decided that way, and
   * the message is where the command would put it.
   */
  unchanged: CommandName[];
  /**
   * What each command would do, for the tooltips of the buttons: the entry it puts on its list, the entries of the
   * other list it removes because they would still decide the sender, and whether it moves the message.
   */
  effects: Partial<Record<CommandName, CommandPreview>>;
}

export interface CommandPreview {
  target: Target;
  change: "added" | "moved" | "none";
  lifted: Target[];
  moves: boolean;
  /** The entry of the other list that decides the sender now and that the command would leave where it is. Null when there is none. */
  kept: { value: string; list: ListName } | null;
  /**
   * A block command on a message whose From the account's server failed while its sender is on no white list: it only
   * moves the message, and the rest of this preview is what "Block anyway" would do.
   */
  forged?: boolean;
}

/**
 * What became of the message of a log action.
 * - none: the action moves nothing (the decision had moved nothing either).
 * - not-found: the message is no longer where the decision left it.
 * - ambiguous: more than one copy there matches, so none was moved.
 * - no-folder: the account has no Junk folder, or no Inbox.
 */
export type MoveResult = "none" | "moved" | "not-found" | "ambiguous" | "no-folder" | "failed";

/** Everything needed to take a log action back. */
export interface LogActionUndo {
  accountId: string;
  /** The Message-ID of the entry; empty without a usable one, and the message is then found by its copy (see copiesIn). */
  messageId: string;
  /** The exact copy the action moved, see CommandMove.copy. Missing when it moved nothing. */
  copy?: string;
  /** Another identity of it, see LogEntry.also. */
  also?: string;
  /** Keys of entries to remove. */
  remove: string[];
  /** Entries to put back exactly as they were. */
  restore: Entry[];
  /** The entries the action left at those keys, see CommandUndo.written. */
  written?: Entry[];
  /**
   * Where the message came from and where the action put it, and the read state it had when the
   * action changed that. Null when it was not moved.
   */
  move: { from: FolderRef; to: FolderRef; readBefore?: boolean } | null;
}

export interface LogActionOutcome {
  list: ListName;
  /** What changed on the lists, see LogChange. */
  change: LogChange;
  /** The entry that was added, moved or removed, or for "none" the entry that already decided. */
  target: Target;
  scope: Scope;
  /** For "remove": the white entry that decides the sender from then on. */
  behind: Target | null;
  move: MoveResult;
  /** Why the move failed, for "failed". */
  failure: string;
  undo: LogActionUndo;
}

/**
 * The time at the end of a Received header ("from ... by ...; Tue, 21 Nov 2026
 * 12:00:00 +0100 (CET)") in epoch milliseconds, or 0 when there is none.
 */
export function receivedTime(value: string): number {
  const separator = value.lastIndexOf(";");
  if (separator === -1) {
    return 0;
  }
  const time = Date.parse(value.slice(separator + 1).replace(/\([^()]*\)/g, " ").trim());
  return Number.isFinite(time) ? time : 0;
}

/**
 * Mail dates have whole seconds, so a moment is compared by its second. Without this,
 * a message that arrived in the second protection was switched on would be skipped.
 */
function wholeSecond(time: number): number {
  return Math.floor(time / 1000) * 1000;
}

/** What the keys of a change held before it, read from its undo: a key it filled was empty, and the others held what is to be restored. */
function heldBefore(undo: { remove: readonly string[]; restore: readonly Entry[] }): Map<string, Entry | undefined> {
  const before = new Map<string, Entry | undefined>(undo.remove.map((key) => [key, undefined]));
  for (const entry of undo.restore) {
    before.set(keyOf(entry), { ...entry });
  }
  return before;
}


/** True while the screening sweep may release mail of an account: protection is on, also for the account. */
function sweepsNow(settings: Settings, accountId: string): boolean {
  return settings.protection && accountProtected(settings, accountId);
}

/**
 * When the folder of an account became its screening folder, as the state keeps it per account
 * (`meta.screeningSince`), or 0 when that is not known. Read leniently: a state without the record knows no time.
 */
export function screeningSince(state: AppState, accountId: string): number {
  return state.meta.screeningSince[accountId] ?? 0;
}

/**
 * When a folder became one of the monitored folders (added on the Incoming mail pane, added again after a removal, or
 * by an import), or 0 when that is not known: an Inbox, which is monitored from the start, or a folder added before the
 * time was kept. Mail that arrived in it before then is never handled. The only place that reads the time: the state
 * keeps it per folder, by its key (folderKey), in `monitoredSince`. Read leniently: a state without it knows no time.
 */
export function monitoredSince(state: AppState, folder: FolderRef): number {
  return state.meta.monitoredSince[folderKey(folder)] ?? 0;
}

/**
 * The moment from which mail of a monitored folder is handled: the latest second of three, when protection was last
 * switched on, when the folder's account was switched on again by hand, and when the folder became a monitored folder.
 * Mail that arrived before it is never touched. `fallback` stands in for a protection that was never switched on.
 */
function handledSince(state: AppState, folder: FolderRef, fallback: number): number {
  return Math.max(
    wholeSecond(state.settings.protectionOnAt ?? fallback),
    wholeSecond(accountProtectedSince(state.settings, folder.accountId)),
    wholeSecond(monitoredSince(state, folder)),
  );
}

/**
 * The moment from which mail of a screening folder may be released: the second the folder became the screening folder
 * of its account. Mail that was there before was never put there by Block Spam. Null while protection is off, also for
 * the account alone.
 */
function releasedSince(state: AppState, folder: FolderRef): number | null {
  return sweepsNow(state.settings, folder.accountId) ? wholeSecond(screeningSince(state, folder.accountId)) : null;
}

/**
 * Whether a message the receiving server says arrived at `arrival` (not 0) is left alone and recorded, so that it is
 * not read again: it arrived before `protectedSince` (see handledSince), or it arrived longer than RECENT_MS before
 * `started` while it was dated more than a day after its arrival, or at all when it was found among the newest
 * messages (`byArrival`): its record in the processed set may be gone already. The periodic check and the new mail
 * event ask the same, so that a sender's clock that runs fast never lets older mail in on either path.
 */
function arrivedOutside(arrival: number, date: number, protectedSince: number, started: number, byArrival: boolean): boolean {
  return arrival < protectedSince || (arrival < started - RECENT_MS && (byArrival || date > arrival + FUTURE_MS));
}

/** When a message arrived: by its newest Received header, else by its Date. */
function arrivedAt(message: MessageInfo, headers: Record<string, string[]> | null): number {
  const received = headers?.["received"]?.[0];
  const time = received === undefined ? 0 : receivedTime(received);
  return time !== 0 ? time : message.date;
}

/** The message lies in this folder itself, in its account: not one a virtual folder or a unified view shows there. */
function lies(message: MessageInfo, folder: FolderRef): boolean {
  return message.accountId === folder.accountId && sameFolder(message.folder, folder);
}

/** A message as `another` remembers it while Thunderbird runs: its number there, and an identity. */
function comparedKey(message: MessageInfo, id: string): string {
  return `${message.id} ${id}`;
}

/** What the messages of one author share: they are decided one after another. */
function authorKey(message: MessageInfo): string {
  return message.author.trim().toLowerCase();
}

/** The fields of a log entry that identify the exact copy it is about. */
function copyOf(message: MessageInfo, id: string, also?: string): Pick<LogEntry, "copy" | "also" | "folder"> {
  return { copy: id, ...(also === undefined ? {} : { also }), ...(message.folder === null ? {} : { folder: { ...message.folder } }) };
}

/** The identities a record keeps of its copy, the one it was listed with first. None when it was stored before they were kept. */
function copiesOf({ copy, also }: { copy?: string; also?: string }): string[] {
  return [copy, also].filter((id) => id !== undefined);
}

/** What a check knows of a message before it decides it. */
interface Seen {
  /** Its identity as it was listed then (see processedId). */
  id: string;
  /** Every identity it is recorded under once it is handled, see Engine.arrival. */
  ids: string[];
  /** Those ids with its newest Received line, recorded beside them, see receivedId. None before its headers are read. */
  lines: string[];
  /** It was handled already. */
  done: boolean;
  /** One with its identity was handled, and it is another message all the same, see Engine.another. */
  again?: true;
}

/** What moving the copy of a log entry did: where it came from, whether its read state changed, and which copy it was. */
interface LoggedMove {
  move: MoveResult;
  failure: string;
  from: FolderRef | null;
  changed: boolean;
  copy: string;
}

/**
 * Where the mail of a message went, for its log entry: the names for the Log, the ids so that two services of one name
 * stay apart, and the ids of those whose request got no answer (a network error, a timeout), whose delivery is not
 * confirmed.
 */
function sentFields(sent: readonly Dispatch[]): Pick<LogEntry, "sentTo" | "sentToIds" | "unanswered"> {
  if (sent.length === 0) {
    return {};
  }
  const unanswered = sent.filter((item) => !item.answered).map((item) => item.id);
  return { sentTo: sent.map((item) => item.name), sentToIds: sent.map((item) => item.id), ...(unanswered.length === 0 ? {} : { unanswered }) };
}

/** Options of a test of selected messages. */
interface ScoreSelectedOptions {
  /** The messages the user confirmed to be sent, by id: no other one is. All of them when missing. */
  eligible?: ReadonlySet<number>;
  /** True once the test is to stop (a reset began): nothing more is read or sent. */
  stopped?: () => boolean;
  /**
   * Of these services as they are now, those the user confirmed the test for, still as the question named them (the
   * same type, route, model and fields of the request), in the order it named them: the mail goes to no other one, and
   * to these in this order. All of them, in their order, when missing.
   */
  services?: (points: readonly AccessPoint[]) => AccessPoint[];
}

/** Why a test gave no verdict, when its account and the choice for forwards let it go. */
function testReason(result: Awaited<ReturnType<typeof scorePayload>>): string {
  if (result.barred !== null) {
    return barredReason(result.barred);
  }
  if (result.cancelled && result.verdict === null) {
    return REASON_UNDECIDED; // something changed before a request went, a service switched off for example
  }
  if (result.withheld !== null) {
    return result.withheld === "encrypted" ? REASONS.encrypted : REASONS.unreadable;
  }
  if (result.cutOff) {
    return REASONS.aiCutOff; // an answer was cut off, and no other service got the message
  }
  return result.available ? REASONS.aiFailed : REASONS.noAi;
}

/**
 * The log entry of a decision that was not made after its mail went to a service: it records where the mail went
 * and decides nothing. The message stays open, so that the next check decides it by the state then.
 */
function undecided(message: MessageInfo, entry: LogEntry, sent: readonly Dispatch[]): LogEntry {
  const { time, account, sender, via } = entry;
  return logEntry(message, time, account, { sender, via, outcome: "no-verdict", reason: REASON_UNDECIDED, ...sentFields(sent) });
}

export class Engine {
  private sweeping = false;
  private sweepAgain = false;
  /** Releases already logged while observing, so that a sweep does not log them again. In memory only. */
  private readonly observedReleases = new Set<string>();
  /** A sweep found releases while observing: the first tick after observation ends sweeps again. In memory only. */
  private releasesWait = false;
  /** Parsed recipient header values, to spare one parser call per repeated recipient. */
  private readonly parsedRecipients = new Map<string, string[]>();

  /** How often the decision of a message was put off since the page started, by identity, see SOON_MS. */
  private readonly putOff = new Map<string, number>();
  /** When the check comes that decides the first message whose wait for exclusions is over, see MessageTries.waits. */
  private waitsEnd = 0;
  /** And when the one comes for the first message that waits for a service, see MessageTries.nextService. */
  private serviceCheck = 0;
  private readonly pause: (ms: number) => Promise<void>;
  /** The places of the messages that are decided at once, those of every folder and job together. */
  private readonly slots: Slots;
  /** The places beside them for mail of blocked senders. */
  private readonly blockedSlots: Slots;
  /** What the checks hand over to the places at a time: the rest of their pages waits here, so that new mail never waits behind it. */
  private readonly checked: Slots;
  /** The messages in the hands of a job, by identity, with Thunderbird's id: a check and new mail can meet at one. */
  private readonly inHand = new Map<string, number>();
  /** The messages known to be the handled ones, by Thunderbird's id and their identity (see `another`). Null until it is loaded. */
  private compared: Set<string> | null = null;
  private comparedChanged = false;
  /** The watch of the Sent folders that runs: new mail of other accounts joins it. */
  private watch: Promise<void> | null = null;

  constructor(private readonly deps: EngineDeps) {
    const atOnce = deps.atOnce ?? DECISIONS_AT_ONCE;
    this.slots = new Slots(atOnce);
    this.blockedSlots = new Slots(Math.min(atOnce, BLOCKED_AT_ONCE));
    this.checked = new Slots(atOnce);
    this.pause = deps.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private warn(message: string, error?: unknown): void {
    this.deps.warn?.(message, error);
  }

  private async context(): Promise<Context> {
    const { mail } = this.deps;
    const [accounts, identities, junkFolders, inboxes, sentDefaults] = await Promise.all([
      mail.accounts(),
      mail.identities(),
      mail.specialFolders("junk"),
      mail.specialFolders("inbox"),
      mail.specialFolders("sent"),
    ]);
    const names = new Map(accounts.map((account) => [account.id, account.name]));
    const own = new Set<string>();
    for (const identity of identities) {
      const address = normalizeAddress(identity.email);
      if (address !== null) {
        own.add(address);
      }
    }
    const first = (folders: FolderRef[], accountId: string): FolderRef | null =>
      folders.find((folder) => folder.accountId === accountId) ?? null;
    return {
      own,
      accountName: (accountId) => names.get(accountId) ?? accountId,
      junk: (accountId) => first(junkFolders, accountId),
      inbox: (accountId) => first(inboxes, accountId),
      isJunk: (folder) => junkFolders.some((junk) => sameFolder(junk, folder)),
      inboxes,
      sentDefaults,
      junkFolders,
    };
  }

  /**
   * Whether new mail of this folder is handled now: protection is on, and the folder is a monitored folder of a
   * protected account, as the settings are now.
   */
  private monitors(context: Pick<Context, "inboxes">, folder: FolderRef): boolean {
    const { settings } = this.deps.state;
    return settings.protection && resolveProtectedFolders(context.inboxes, settings).some((candidate) => sameFolder(candidate, folder));
  }

  /** Whether a job decides this message right now. */
  decides(messageId: number): boolean {
    return [...this.inHand.values()].includes(messageId);
  }

  /**
   * Hands every message to `handle`, a few at once (see Slots), those of one author one after another: the verdict on the
   * first can decide the next. Mail of a sender on the black list needs none of the places, since nothing is asked for
   * it. New mail (`fresh`) goes before what a check found. Rejects with the first failure once all are done.
   */
  private async spread(messages: readonly MessageInfo[], fresh: boolean, handle: (message: MessageInfo) => Promise<void>): Promise<void> {
    const blocked = messages.filter((message) => this.blocks(message) !== null);
    const rest = messages.filter((message) => !blocked.includes(message));
    const place = (message: MessageInfo): Promise<void> =>
      this.slots.run(authorKey(message), () => handle(message), { first: fresh, instead: () => (this.blocks(message) === null ? null : this.blockedSlots) });
    const runs = await Promise.allSettled([
      ...blocked.map(place),
      ...rest.map((message) => (fresh ? place(message) : this.checked.run(authorKey(message), () => place(message)))),
    ]);
    const failed = runs.find((run) => run.status === "rejected");
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  /**
   * The black list entry for the author as Thunderbird lists the message: the decision itself asks more. None for a
   * forwarding mailbox, whose own entry decides nothing.
   */
  private blocks(message: MessageInfo): Entry | null {
    const sender = parseSender(message.author);
    const match = sender === null || this.deps.state.forwardingMailboxes.has(sender.address) ? null : matchSender(this.deps.state.entries, sender, message.accountId);
    return match?.list === "black" ? match : null;
  }

  /** Whether a message may be tried now: one that could not be read waits (see UNREADABLE_WAITS_MS), and so does one for its service (see ServiceWait), unless the user blocked its sender by hand. */
  private due(id: string, message: MessageInfo): boolean {
    const { state, now } = this.deps;
    return (state.tries.unreadableDue(id, now()) && state.tries.serviceDue(id, now())) || this.blocks(message)?.source === "manual";
  }

  /** Whether a job has the message in hand, also one that took it before loading it changed its size. */
  private held(id: string, message: MessageInfo): boolean {
    return this.inHand.has(id) || this.decides(message.id);
  }

  /** Takes a message in hand, runs `decide` and lets it go. Nothing when another job holds it, or decided it meanwhile. */
  private async take({ id, again }: Seen, message: MessageInfo, decide: () => Promise<void>): Promise<void> {
    if (this.held(id, message) || (again !== true && this.deps.state.isProcessed("in", id))) {
      return;
    }
    this.inHand.set(id, message.id);
    try {
      await decide();
    } finally {
      this.inHand.delete(id);
    }
  }

  /** Whether the last watch could read every Sent folder of the account, so that the people the user wrote to are known. */
  readsSent(accountId: string): boolean {
    return !this.deps.state.sentUnread.has(accountId);
  }

  /**
   * Whether new mail of this folder may be handled, asked before the other work of a check. An account that waits for
   * the scan of its sent mail counts too: the check looks first whether it still has to wait.
   */
  async mayHandle(folder: FolderRef): Promise<boolean> {
    const { state, mail } = this.deps;
    const inboxes = await mail.specialFolders("inbox");
    const accountSwitches = state.settings.accountSwitches.map((item) => (item.scan === "waiting" ? { ...item, on: true } : item));
    return state.settings.protection && resolveProtectedFolders(inboxes, { ...state.settings, accountSwitches }).some((candidate) => sameFolder(candidate, folder));
  }

  /**
   * The ids of new messages of such a folder that will be decided, as handleNewMail asks before it reads one. When a
   * message arrived is told only by its headers: one that is left alone for that is among them. `announced`: Thunderbird
   * tells of them as new mail, see `another`.
   */
  async willDecide(messages: readonly MessageInfo[], announced = true): Promise<number[]> {
    const { state, now } = this.deps;
    const ids: number[] = [];
    for (const message of messages) {
      const seen = await this.seen("in", message);
      if (state.tries.unreadableDue(seen.id, now()) && (!seen.done || (announced && (await this.another(message, seen))))) {
        ids.push(message.id);
      }
    }
    return ids;
  }

  private decisionDeps(context: Context, sent: Dispatch[]): DecisionDeps {
    return {
      state: this.deps.state,
      mail: this.deps.mail,
      ai: this.notingAi(sent),
      routeApproved: this.deps.routeApproved,
      now: this.deps.now,
      pause: this.pause,
      accountName: context.accountName,
      junkFolder: (accountId) => context.junk(accountId),
      sentUnread: (accountId) => this.watch !== null || this.deps.state.sentUnread.has(accountId),
      exclusion: this.deps.exclusion,
      own: context.own,
      specialFolders: { sent: context.sentDefaults, inbox: context.inboxes, junk: context.junkFolders },
    };
  }

  /**
   * The AI layer for the mail of one message, which notes in `sent` every service the mail goes to, by id and with
   * its name then: one whose request left after every check, also when it failed afterwards, and whether it answered.
   * The sample a probe sends carries no guard and is not mail.
   */
  private notingAi(sent: Dispatch[]): AiPort {
    const note = (point: AccessPoint, answered: boolean): void => {
      const known = sent.find((item) => item.id === point.id);
      if (known === undefined) {
        sent.push({ id: point.id, name: point.name, answered });
      } else {
        known.answered ||= answered;
      }
    };
    return {
      score: async (point, prompt, payload, guard) => {
        if (guard === undefined) {
          return this.deps.ai.score(point, prompt, payload);
        }
        const score = await this.deps.ai.score(point, prompt, payload, {
          beforeSend: (checks) => guard.beforeSend(checks),
          sending: () => {
            note(point, false);
            guard.sending?.();
          },
          calledOff: async () => guard.calledOff?.(),
          answered: () => {
            note(point, true);
            guard.answered?.();
          },
          names: (model) => guard.names?.(model),
        });
        // A score is an answer.
        note(point, true);
        return score;
      },
    };
  }

  /**
   * The idempotent job behind startup and the 5 minute alarm: identities, the Sent
   * folder watch, incoming mail while protection is on, and the screening sweep.
   *
   * With sweep, the screening folders are checked even when no white list entry was
   * added since the last sweep. The request for a sweep lives in memory only, so one
   * that was due when Thunderbird closed would otherwise wait for the next addition.
   */
  async tick(options: { sweep?: boolean } = {}): Promise<void> {
    const { state, now } = this.deps;
    const started = now();
    if (options.sweep === true || (this.releasesWait && !state.settings.observation)) {
      state.whiteAdded = true;
    }
    await this.writeUnwritten();
    const context = await this.context();

    if (syncIdentities(state.entries, context.own, state.publicDomains, started) > 0) {
      state.whiteAdded = true;
      await state.saveEntries();
    }
    await this.watchSentFolders(context);
    if (state.settings.protection) {
      // Once a day, and at startup: reading the newest messages costs a read of each whole folder, which on a large
      // Inbox is too much to do at every check.
      const newest = options.sweep === true || state.lastTick === null || Math.floor(started / DAY_MS) !== Math.floor(state.lastTick / DAY_MS);
      await this.handleMonitoredFolders(context, started, newest);
    } else {
      await this.noteUnread("monitored", [], () => null);
    }
    this.checkForService();
    // After the mail, which is not to wait for it.
    await this.restoreReplies(context);
    await this.sweepIfNeeded(context);
    await state.setLastTick(started);
    await state.pruneProcessed(started);
  }

  /** Keeps which folders of a list this check could not read, so that the Overview can say so. Not stored, the next check says it again. */
  private async noteUnread(list: "monitored" | "sent", failed: readonly FolderRef[], lastRead: (folder: FolderRef) => number | null): Promise<void> {
    await this.deps.state.setUnreadFolders(list, failed, lastRead).catch((error: unknown) => this.warn("The folders that could not be read could not be stored", error));
  }

  /**
   * Writes the decisions whose write failed before, as writes only: their messages were handled, and nothing of them is
   * sent or moved again. One that cannot be stored now waits for the next check.
   */
  private async writeUnwritten(): Promise<void> {
    await this.deps.state.writeUnwritten().catch((error: unknown) => this.warn("Decisions whose write failed could not be stored yet", error));
  }

  /**
   * Learns from sent messages dated after the last watch that read every Sent folder of their account, minus 48 hours
   * for mail that reaches a Sent folder late (before such a watch: the previous tick). An account of which a folder
   * cannot be read keeps its moment, so that the next watch catches up, also beyond 48 hours. Its mail does not wait:
   * what moves meanwhile can come back (AppState.sentUnread). A folder that no longer exists holds nothing to learn.
   */
  private watchSentFolders(context: Context): Promise<void> {
    this.watch ??= this.readSentFolders(context).finally(() => {
      this.watch = null;
    });
    return this.watch;
  }

  private async readSentFolders(context: Context): Promise<void> {
    const { state, mail, now } = this.deps;
    const started = now();
    const installedAt = state.settings.installedAt;
    const folders = resolveSentFolders(context.sentDefaults, state.settings);
    const unread = new Set<string>();
    const unreadFolders: FolderRef[] = [];
    /** Accounts with a sent message whose recipients could not be read: their mail from unknown senders waits. */
    const held = new Set<string>();
    /** The moment each account was read from, plus the window: what the account keeps when it was not read in full. */
    const base = (accountId: string): number => Math.min(state.sentWatched.get(accountId) ?? state.lastTick ?? installedAt, started);
    /** Still one of the Sent folders, as the settings are now: a folder taken off the list while it is read teaches no more. */
    const watched = (folder: FolderRef): boolean => resolveSentFolders(context.sentDefaults, state.settings).some((item) => sameFolder(item, folder));
    const readFolder = async (folder: FolderRef): Promise<void> => {
      if (!watched(folder)) {
        return;
      }
      // A moment ahead of the clock (the clock was set back) counts as now.
      const since = Math.max(installedAt, base(folder.accountId) - WINDOW_MS);
      try {
        let reading = true;
        for await (const page of mail.messagesSince(folder, since)) {
          const fresh: string[] = [];
          const unreadable: { message: MessageInfo; id: string }[] = [];
          let changed = 0;
          for (const message of page) {
            reading = watched(folder);
            if (!reading) {
              break;
            }
            const seen = await this.seen("sent", message);
            if (seen.done) {
              continue;
            }
            const learned = await this.learnMessage(message, context.own, "sent");
            changed += learned.changed;
            // One the user did not write is recorded: it teaches nothing, now or later.
            if (learned.unreadable === null) {
              fresh.push(seen.id);
              continue;
            }
            // Its recipients could not be read, so someone the user wrote to may not be on the white list: the message
            // is read again by the next watch, and the account's mail from unknown senders waits meanwhile. The third
            // watch that cannot read it records it as unreadable, says so in the Log, and the wait ends. The watches are
            // counted in the stored record of tries (see MessageTries), so that they add up across unloads of the
            // background page; recording the message drops its count.
            if (state.tries.last(seen.id, "sent", SENT_UNREADABLE_WATCHES, now())) {
              unreadable.push({ message, id: seen.id });
              continue;
            }
            held.add(folder.accountId);
          }
          if (changed > 0) {
            state.whiteAdded = true;
            await state.saveEntries();
          }
          await state.markProcessedMany("sent", fresh, now());
          for (const { message, id } of unreadable) {
            await state.log(this.sentUnreadableEntry(context, message, id), { kind: "sent", ids: [id], now: now() });
          }
          // A count that could not be stored only means one more watch after an unload.
          await state.saveTries(now()).catch((error: unknown) => this.warn("The tries of a sent message could not be stored", error));
          if (!reading || !watched(folder)) {
            break;
          }
        }
      } catch (error) {
        if (!(error instanceof FolderNotFound)) {
          unread.add(folder.accountId);
          unreadFolders.push(folder);
        }
        this.warn(`Sent folder ${folder.path} could not be read`, error);
      }
    };
    // The accounts side by side: each has a server of its own, and new mail waits for this.
    await Promise.all(
      [...new Set(folders.map((folder) => folder.accountId))].map(async (accountId) => {
        for (const folder of folders.filter((item) => item.accountId === accountId)) {
          await readFolder(folder);
        }
      }),
    );
    // Before the moments below move: when the Sent folders of the account were last all read.
    await this.noteUnread("sent", unreadFolders, (folder) => state.sentWatched.get(folder.accountId) ?? state.lastTick);
    // Not stored, it still holds until the page is closed, and every check watches again before it needs it.
    await state.setSentUnread([...unread, ...held]).catch((error: unknown) => this.warn("The accounts whose sent mail could not be read could not be stored", error));
    const accounts = [...new Set(folders.map((folder) => folder.accountId))];
    const read = accounts.filter((accountId) => !unread.has(accountId) && !held.has(accountId));
    // An account not read in full keeps the moment it was read from, so that the next watch reads the same mail again;
    // before its first full watch that moment, the previous tick, is kept for it, since the next tick moves on.
    const behind = accounts.filter((accountId) => (unread.has(accountId) || held.has(accountId)) && !state.sentWatched.has(accountId));
    // A moment that cannot be stored only makes the next watch after a restart read further back.
    await state.recordSentWatch(read, started).catch((error: unknown) => this.warn("The time of the Sent watch could not be stored", error));
    for (const accountId of behind) {
      await state.recordSentWatch([accountId], base(accountId)).catch((error: unknown) => this.warn("The time of the Sent watch could not be stored", error));
    }
    await this.recheckPendingSent(context).catch((error: unknown) => this.warn("The sent messages that waited for the server could not be checked again", error));
  }

  /** The Log's line about a sent message whose recipients could not be read: nobody was learned from it. */
  private sentUnreadableEntry(context: Context, message: MessageInfo, id: string): LogEntry {
    const author = parseSender(message.author) ?? parseSender(addressLike(message.author) ?? "");
    return logEntry(message, this.deps.now(), context.accountName(message.accountId), {
      sender: author?.address ?? "",
      outcome: "error",
      reason: REASON_SENT_UNREADABLE,
      ...copyOf(message, id),
    });
  }

  /**
   * Whether a message was handled already, by its identity or by the one versions before the size was part of it
   * recorded: such records stay valid until they expire, so that an update never handles a message twice.
   */
  private async seen(kind: ProcessedKind, message: MessageInfo): Promise<Seen> {
    const { state } = this.deps;
    const id = await processedId(message);
    if (state.isProcessed(kind, id) || (await processedIds(message)).some((other) => state.isProcessed(kind, other))) {
      return { id, ids: [id], lines: [], done: true };
    }
    return { id, ids: [id], lines: [], done: state.holdsLegacyProcessed(kind) && state.isProcessed(kind, await legacyProcessedId(message)) };
  }

  /**
   * Whether a message whose identity is recorded is another message than the one recorded: the sender writes the
   * Message-ID, the author and the date, and can give a second message the size of the first. Its newest Received line
   * tells, which the receiving server wrote: a message that was moved and comes back keeps it. Asked only for new mail
   * (announced, or marked as new when a check finds it), when a listing holds two messages that can share the identity,
   * and for one that waits for its decision: its headers are read for it, once while Thunderbird runs. A record without
   * such a line counts for every message with its identity.
   */
  private async another(message: MessageInfo, seen: Seen): Promise<boolean> {
    const { state, mail } = this.deps;
    const recorded = (await processedIds(message)).map((id) => ({ id, lines: state.receivedIds("in", id) })).filter(({ lines }) => lines.length > 0);
    if (recorded.length === 0 || (await this.comparedNow()).has(comparedKey(message, seen.id))) {
      return false;
    }
    const received = await mail.headers(message.id).then((headers) => headers["received"]?.[0], () => undefined);
    if (received === undefined) {
      return false;
    }
    for (const { id, lines } of recorded) {
      if (lines.includes(await receivedId(id, received))) {
        await this.noteCompared(message, seen.ids);
        return false;
      }
    }
    seen.again = true;
    return true;
  }

  private async comparedNow(): Promise<Set<string>> {
    if (this.compared === null) {
      const stored = (await this.deps.compared?.load().catch(() => [])) ?? [];
      this.compared ??= new Set(stored); // Another message may have loaded it meanwhile.
    }
    return this.compared;
  }

  private async noteCompared(message: MessageInfo, ids: readonly string[]): Promise<void> {
    const compared = await this.comparedNow();
    ids.forEach((id) => compared.add(comparedKey(message, id)));
    this.comparedChanged = true;
  }

  /** Not stored, it only costs another read. */
  private async saveCompared(): Promise<void> {
    if (this.comparedChanged && this.compared !== null) {
      this.comparedChanged = false;
      this.compared = new Set([...this.compared].slice(-COMPARED_LIMIT));
      await this.deps.compared?.save([...this.compared]).catch((error: unknown) => this.warn("What was compared could not be kept", error));
    }
  }

  /** The addresses of a header value by Thunderbird's parser. The same values appear again and again in a Sent folder. */
  private async parsedAddresses(raw: string): Promise<string[]> {
    let parsed = this.parsedRecipients.get(raw);
    if (parsed === undefined) {
      parsed = await this.deps.mail.parseAddresses(raw);
      if (this.parsedRecipients.size >= RECIPIENT_CACHE_LIMIT) {
        this.parsedRecipients.clear();
      }
      this.parsedRecipients.set(raw, parsed);
    }
    return parsed;
  }

  /**
   * Whether the user wrote a message of a Sent folder (see sentByUser in core/learning.ts): every author in its From is
   * one of the user's addresses or at a domain of the user's own, and a copy that a receiving server delivered counts
   * only when the server that received it verified it as one of the user's addresses. A server rule or an address with
   * a tag can file mail of someone else there, and its recipients are not the user's contacts. Every author of its
   * From header decides, not Thunderbird's author of the message, which keeps only the first one; an automatic reply
   * or a return receipt was not written by the user. Its headers are read once. The error when Thunderbird's parser
   * fails or the headers cannot be read: who wrote it is not known then.
   * How the headers are read depends on who asks (`how`):
   * - "scan": not at all. Thunderbird's author of the copy decides alone (see authoredByUser), as it holds it for every
   *   copy: on an IMAP account whose Sent folder it does not keep offline the headers of each copy come from the server,
   *   one at a time, and a scan of tens of thousands of messages would take days.
   * - "watch": within SENT_HEADERS_MS. When Thunderbird does not give them in that time, or cannot read them, the author
   *   decides alone, as for the scan, so that a message the user sent always teaches its recipients.
   * - "strict": within SENT_HEADERS_MS too, and a copy whose headers cannot be read is not known (a copy that an earlier
   *   version kept waiting, see recheckPendingSent).
   */
  private async writtenByUser(message: MessageInfo, own: ReadonlySet<string>, how: "scan" | "watch" | "strict"): Promise<boolean | { error: unknown }> {
    const { state, mail } = this.deps;
    const parse = (raw: string): Promise<string[]> => this.parsedAddresses(raw);
    try {
      if (how === "scan") {
        return await authoredByUser(state, own, message.author, parse);
      }
      let unreadHeaders = false;
      const headers = async (): Promise<Record<string, string[]>> => {
        try {
          return await mail.headers(message.id, SENT_HEADERS_MS);
        } catch (error) {
          unreadHeaders = true;
          throw error;
        }
      };
      try {
        return await sentCopyByUser(state, own, message.author, headers, parse);
      } catch (error) {
        if (how !== "watch" || !unreadHeaders) {
          throw error;
        }
        this.warn("The headers of a sent message did not come in time, so its author decides alone", error);
        return await authoredByUser(state, own, message.author, parse);
      }
    } catch (error) {
      this.warn("The authors or the headers of a sent message could not be read", error);
      return { error };
    }
  }

  /**
   * Learns the To, Cc and Bcc recipients of one message of a Sent folder, only when the user wrote it, see
   * writtenByUser; `skipped` says that it did not. Returns the number of changed entries, and the first failure of the
   * address parser (an exception, not a value that holds no address), or null.
   */
  private async learnMessage(
    message: MessageInfo,
    own: ReadonlySet<string>,
    source: "sent" | "scan",
  ): Promise<{ changed: number; unreadable: { error: unknown } | null; skipped: boolean }> {
    const written = await this.writtenByUser(message, own, source === "scan" ? "scan" : "watch");
    if (written !== true) {
      return { changed: 0, unreadable: written === false ? null : written, skipped: written === false };
    }
    return { ...(await this.learnRecipientsOf(message, own, source)), skipped: false };
  }

  /**
   * Decides the Sent copies that a version before 2026-12-01 kept waiting for the server of their account (see
   * PendingSentCopies): a copy that the header of the server that received it verifies teaches its recipients, any
   * other one teaches nothing, and one that is no longer in a Sent folder of its account is forgotten. A copy whose
   * authors or headers cannot be read now waits for the next watch.
   */
  private async recheckPendingSent(context: Context): Promise<void> {
    const { state, now } = this.deps;
    const due = state.pendingSent.all();
    if (due.length === 0) {
      return;
    }
    const sent = resolveSentFolders(context.sentDefaults, state.settings);
    const decided: string[] = [];
    let changed = 0;
    for (const item of due) {
      /** The copy was decided: it taught its recipients, or teaches nobody. */
      let settled = false;
      try {
        // A copy without a usable Message-ID is found by its identity, in the folder it was kept in and the Sent folders
        // of its account.
        const places = [item.folder, ...sent.filter((folder) => folder.accountId === item.accountId)];
        const found = await this.matchingCopies(item.accountId, item.messageId, [item.copy], (folder) => sent.some((candidate) => sameFolder(candidate, folder)), 1, places);
        const message = found === "ambiguous" ? undefined : (found.find((copy) => sameFolder(copy.folder, item.folder)) ?? found[0]);
        const written = message === undefined ? false : await this.writtenByUser(message, context.own, "strict");
        if (written === true && message !== undefined) {
          const learned = await this.learnRecipientsOf(message, context.own, "sent");
          changed += learned.changed;
          // A recipient that could not be read may be the one the copy holds mail for: the copy is tried again.
          settled = learned.unreadable === null;
        } else {
          settled = typeof written === "boolean";
        }
      } catch (error) {
        this.warn("A sent message that waited for the server of its account could not be checked again", error);
      }
      // A copy that cannot be decided (its authors, its headers or its recipients cannot be read) is tried at as many
      // watches as a new sent message is, counted in the stored record of tries: then it is forgotten, so that it
      // neither costs a read at every watch nor holds the mail of its recipients for good.
      if (settled || state.tries.last(item.copy, "sent", SENT_UNREADABLE_WATCHES, now())) {
        decided.push(item.copy);
      }
    }
    if (changed > 0) {
      state.whiteAdded = true;
      await state.saveEntries();
    }
    await state.pendingSent.remove(decided);
    for (const id of decided) {
      state.tries.forget(id, SENT_TRIES);
    }
    await state.saveTries(now()).catch((error: unknown) => this.warn("The tries of a sent message could not be stored", error));
  }

  /** Learns the To, Cc and Bcc recipients of a message the user sent, see learnMessage. */
  private async learnRecipientsOf(
    message: Pick<MessageInfo, "accountId" | "recipients" | "ccList" | "bccList">,
    own: ReadonlySet<string>,
    source: "sent" | "scan",
  ): Promise<{ changed: number; unreadable: { error: unknown } | null }> {
    const { state, now } = this.deps;
    const { addresses, unreadable } = await recipientsOf(message, (raw) =>
      this.parsedAddresses(raw).catch((error: unknown) => {
        this.warn("A recipient could not be parsed", error);
        throw error;
      }),
    );
    return { changed: learnRecipientsOf(state, own, message.accountId, source, now(), addresses).changed, unreadable };
  }

  /** Live send: teaches the recipients immediately. The user just sent the message, so who wrote it is not asked. */
  async learnFromSend(accountId: string, rawRecipients: readonly string[]): Promise<void> {
    const { state } = this.deps;
    const context = await this.context();
    if ((await this.learnRecipientsOf({ accountId, recipients: [...rawRecipients], ccList: [], bccList: [] }, context.own, "sent")).changed > 0) {
      state.whiteAdded = true;
      await state.saveEntries();
      await this.sweepScreening(context);
    }
  }

  /**
   * Handles monitored folders: every message dated from the window start on that was not processed yet and, whatever
   * their date, those whose decision was put off, those Thunderbird marks as new and, with newest, the newest messages
   * of each folder.
   */
  private async handleMonitoredFolders(context: Context, started: number, newest: boolean): Promise<void> {
    const { state, mail } = this.deps;
    const sinceAll = Math.max(wholeSecond(state.settings.protectionOnAt ?? started), (state.lastTick ?? started) - WINDOW_MS);
    /** The messages this check decided, by identity: each is decided once in a check at most. */
    const tried = new Set<string>();
    /** The folders this check could not read. One that is gone is not among them: it is named as missing (see findProblems). */
    const failed: FolderRef[] = [];
    const each = async (read: (folder: FolderRef, since: number, protectedSince: number) => Promise<void>, together: boolean): Promise<void> => {
      const one = async (folder: FolderRef): Promise<void> => {
        // A folder that stopped being monitored while the folders before it were handled is not read.
        if (!this.monitors(context, folder)) {
          return;
        }
        // An account that was switched on again by hand, or a folder that became a monitored folder later: mail that
        // arrived there before that moment is never touched.
        const protectedSince = handledSince(state, folder, started);
        try {
          await read(folder, Math.max(sinceAll, protectedSince), protectedSince);
        } catch (error) {
          if (!(error instanceof FolderNotFound)) {
            failed.push(folder);
          }
          this.warn(`Folder ${folder.path} could not be read`, error);
        }
      };
      const folders = resolveProtectedFolders(context.inboxes, state.settings);
      if (together && this.deps.atOnce !== 1) {
        await Promise.all(folders.map(one));
        return;
      }
      for (const folder of folders) {
        await one(folder);
      }
    };
    // The folders side by side, as when Thunderbird starts and each holds new mail: one slow account holds up no other.
    const dated = each(async (folder, since, protectedSince) => {
      const listing = new Listing();
      for await (const page of mail.messagesSince(folder, since, started + FUTURE_MS)) {
        if (!(await this.handlePage(context, folder, page, protectedSince, started, false, since, tried, listing))) {
          return;
        }
      }
      const marked = (await this.markedNew(folder)).filter((message) => message.date < since || message.date > started + FUTURE_MS);
      if (marked.length > 0) {
        await this.handlePage(context, folder, marked, protectedSince, started, true, since, tried, listing);
      }
    }, true);
    await Promise.all([dated, this.handleWaiting(context, started, sinceAll, tried)]);
    // The check before this one read it, unless it was not a folder to check then.
    const lastRead = (folder: FolderRef): number | null => (state.lastTick !== null && state.lastTick >= handledSince(state, folder, started) ? state.lastTick : null);
    if (!newest) {
      await this.noteUnread("monitored", failed, lastRead);
      return;
    }
    // Once the dated mail of every account is handled: each of these reads a whole Inbox.
    await each(async (folder, since, protectedSince) => {
      const last: MessageInfo[] = [];
      for await (const page of mail.allMessages(folder)) {
        if (!this.monitors(context, folder)) {
          return;
        }
        last.push(...page);
        last.splice(0, Math.max(0, last.length - NEWEST_COUNT));
      }
      await this.handlePage(context, folder, last, protectedSince, started, true, since, tried, new Listing());
    }, false);
    await this.noteUnread("monitored", failed, lastRead);
  }

  /**
   * The messages of a folder that Thunderbird marks as new, the last NEWEST_COUNT of them: mail that arrived without a
   * new mail event and whose Date a check does not ask for.
   */
  private async markedNew(folder: FolderRef): Promise<MessageInfo[]> {
    const last: MessageInfo[] = [];
    for await (const page of this.deps.mail.newMessages(folder)) {
      last.push(...page.filter((message) => lies(message, folder)));
      last.splice(0, Math.max(0, last.length - NEWEST_COUNT));
    }
    return last;
  }

  /**
   * Handles the messages whose decision was put off and whose Date the check does not ask for (see Place): a sender can
   * write any date, and spam would stay in the Inbox until the newest messages are looked at. Each is found by what was
   * kept about it; no folder is read for it.
   */
  private async handleWaiting(context: Context, started: number, sinceAll: number, tried: Set<string>): Promise<void> {
    const { state, now } = this.deps;
    const folders = resolveProtectedFolders(context.inboxes, state.settings);
    const since = (folder: FolderRef): number => Math.max(sinceAll, handledSince(state, folder, started));
    const found = new Map<string, { folder: FolderRef; byArrival: boolean; messages: MessageInfo[] }>();
    for (const [id, place] of state.tries.places()) {
      const own = folders.filter((folder) => folder.accountId === place.folder.accountId);
      if (own.length === 0 || (own.every((folder) => place.date >= since(folder)) && place.date <= started + FUTURE_MS)) {
        continue; // Its account is not protected now, or the check finds it by its date.
      }
      const message = await this.waitingMessage(id, place, own).catch((error: unknown) => {
        this.warn(`A message that waits in ${place.folder.path} could not be looked for`, error);
        return undefined;
      });
      if (message === undefined) {
        continue;
      }
      const folder = own.find((candidate) => sameFolder(candidate, message?.folder ?? null));
      // Gone from the monitored folders, decided under another identity, or from before protection was switched on again.
      if (message === null || folder === undefined || place.since < handledSince(state, folder, started) || (await this.decided(message))) {
        const sent = place.service?.sent ?? [];
        if (sent.length > 0 && (message === null || !(await this.decided(message)))) {
          // Its mail went to a service, and no decision will say so any more.
          const about = message ?? { accountId: place.folder.accountId, subject: "", headerMessageId: "" };
          await state.log(logEntry(about, now(), context.accountName(about.accountId), { outcome: "no-verdict", reason: REASON_UNDECIDED, copy: id, ...sentFields(sent) }));
        }
        state.tries.found(id);
        continue;
      }
      const key = `${folderKey(folder)} ${place.byArrival}`;
      const group = found.get(key) ?? { folder, byArrival: place.byArrival, messages: [] };
      group.messages.push(message);
      found.set(key, group);
    }
    await Promise.all(
      [...found.values()].map(({ folder, byArrival, messages }) =>
        this.handlePage(context, folder, messages, handledSince(state, folder, started), started, byArrival, since(folder), tried, new Listing(), true).catch((error: unknown) =>
          this.warn(`The messages that wait in ${folder.path} could not be handled`, error),
        ),
      ),
    );
    await state.saveTries(now()).catch((error: unknown) => this.warn("The tries of a message could not be stored", error));
  }

  /** Whether a message that waits for its decision was decided meanwhile. */
  private async decided(message: MessageInfo): Promise<boolean> {
    const seen = await this.seen("in", message);
    return seen.done && !(await this.another(message, seen));
  }

  /**
   * A message whose decision was put off, as Thunderbird lists it now: by its number, and when that is another message's
   * (after a move or a start of Thunderbird) by its exact Date, in the folder it was in and then in the other monitored
   * ones of its account. Always compared by its identity. Null when it is in none of them; undefined when it was not
   * searched for because its next try is not due.
   */
  private async waitingMessage(id: string, place: Place, folders: readonly FolderRef[]): Promise<MessageInfo | null | undefined> {
    const { state, mail, now } = this.deps;
    const is = async (message: MessageInfo): Promise<boolean> => (await processedIds(message)).some((other) => other === id || place.also.includes(other));
    const known = await mail.current(place.messageId).catch(() => null);
    if (known !== null && (await is(known))) {
      return known;
    }
    if (!state.tries.unreadableDue(id, now())) {
      return undefined;
    }
    const second = wholeSecond(place.date);
    for (const folder of [...folders].sort((a, b) => Number(sameFolder(b, place.folder)) - Number(sameFolder(a, place.folder)))) {
      try {
        for await (const page of mail.messagesSince(folder, second, second + 999)) {
          for (const message of page) {
            if (lies(message, folder) && (await is(message))) {
              return message;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof FolderNotFound)) {
          throw error; // It may be there: the next check looks again.
        }
      }
    }
    return null;
  }

  /**
   * Keeps where a message is whose decision was put off, so that the next check finds it whatever its Date (see Place),
   * and stores it with what was counted for it: the next check goes on from it, also after an unload of the background
   * page. What cannot be stored only means one more try then.
   */
  private async keepWaiting(message: MessageInfo, ids: readonly string[], byArrival: boolean, service?: ServiceWait): Promise<void> {
    const { state, now } = this.deps;
    if (message.folder !== null) {
      state.tries.wait(ids, { folder: { ...message.folder }, date: message.date, messageId: message.id, since: now(), byArrival, ...(service === undefined ? {} : { service }) });
    }
    await state.saveTries(now()).catch((error: unknown) => this.warn("The tries of a message could not be stored", error));
  }

  /** Spam would lie in the Inbox until the next periodic check: the first tries of a message follow within seconds. */
  private trySoon(id: string): void {
    const times = this.putOff.get(id) ?? 0;
    const wait = SOON_MS[times];
    if (wait !== undefined) {
      this.putOff.set(id, times + 1);
      this.deps.soon?.(wait);
    }
  }

  /**
   * Asks for a check at the end of the first pause that messages wait for. Also at the end of every check: the page may
   * have been unloaded since they began to wait, and the checks between leave them alone.
   */
  private checkForService(): void {
    const { state, now } = this.deps;
    const end = state.tries.nextService(now());
    if (end !== null && state.settings.protection && (this.serviceCheck <= now() || end < this.serviceCheck)) {
      this.serviceCheck = end;
      this.deps.soon?.(end - now() + TIMER_SLACK_MS);
    }
  }

  /**
   * Puts a message off whose headers cannot be read now, when only they can tell whether it arrived recently enough to
   * be handled: it is tried again as one whose text cannot be read. At its last try it is left where it is, and the Log
   * says so.
   */
  private async waitForHeaders(context: Context, message: MessageInfo, { id, ids }: Seen, headers: Promise<unknown>): Promise<void> {
    const { state, now } = this.deps;
    if (!state.tries.last(id, "unreadable", UNREADABLE_TRIES, now())) {
      await this.keepWaiting(message, ids, true);
      this.trySoon(id);
      return;
    }
    this.putOff.delete(id);
    const failure = await headers.then(() => null, (error: unknown) => ({ error }));
    const author = parseSender(message.author)?.address ?? "";
    const forwarded = state.forwardingMailboxes.has(author);
    await state
      .log(
        logEntry(message, now(), context.accountName(message.accountId), {
          sender: forwarded ? "" : author,
          via: forwarded ? author : "",
          outcome: "no-verdict",
          action: "none",
          reason: REASONS.arrivalUnread,
          detail: unreadableDetail(failure),
          observed: state.settings.observation,
          ...copyOf(message, id),
        }),
        { kind: "in", ids, now: now() },
      )
      .catch((error: unknown) => this.warn("A message that could not be read could not be logged", error));
  }

  /**
   * Handles the messages of one page of a monitored folder that were not processed yet. The Date is the sender's:
   * when the newest Received header says that a message arrived before protection was switched on or the folder became
   * a monitored folder (`protectedSince`, see handledSince), or that it was dated far ahead of its arrival and arrived
   * so long ago that its record may have expired, it is left alone and recorded, so that it is not read again. Found
   * among the newest messages, a message counts only when the server says when it arrived, and only when that was in
   * the last 28 days; the others are recorded too, unless their headers cannot be read yet (see waitForHeaders). A
   * message the check decided already (`tried`) is not decided again, unless it is another one with the same identity
   * (see `another`), which is asked for one marked as new, and for two in `listing`, what was listed of the folder so
   * far. `waiting`: they are messages whose decision was
   * put off. False when the folder is not to be read on.
   */
  private async handlePage(
    context: Context,
    folder: FolderRef,
    listed: readonly MessageInfo[],
    protectedSince: number,
    started: number,
    byArrival: boolean,
    windowSince: number,
    tried: Set<string>,
    listing: Listing,
    waiting = false,
  ): Promise<boolean> {
    const { state, now } = this.deps;
    // Those that were handled already and are read only to see that they are the same ones (see `another`) come last.
    const handled: MessageInfo[] = [];
    for (const message of listed.filter((item) => item.fresh === true)) {
      if ((await this.seen("in", message)).done) {
        handled.push(message);
      }
    }
    const page = [...listed.filter((message) => !handled.includes(message)), ...listing.add(listed), ...handled];
    const old: string[] = [];
    // Mail can be found by a check before Thunderbird tells of it, as when it starts. Only by the Date, so that mail
    // from before protection, which is left alone, is not touched.
    const recent = page.filter((message) => waiting || message.date >= Math.max(protectedSince, started - DAY_MS));
    const open = new Set(this.deps.deciding === undefined || recent.length === 0 ? [] : (await this.willDecide(recent, false)).filter((id) => !this.decides(id)));
    this.deps.deciding?.([...open]);
    try {
      await this.spread(page, false, async (message) => {
        // Switched off, or the folder no longer monitored, while its mail was being handled: the rest is left alone.
        if (!this.monitors(context, folder)) {
          return;
        }
        const seen = await this.seen("in", message);
        // One whose decision was not made waits for the next check, also when the newest messages or another
        // monitored folder hold it again: each try of it counts for one check. One that could not be read waits until
        // its next try is due (see UNREADABLE_WAITS_MS), and is not read before.
        if (!this.due(seen.id, message)) {
          return;
        }
        if ((seen.done || tried.has(seen.id)) && !((message.fresh === true || listing.shares(message) || state.tries.placeOf(seen.id) !== undefined) && (await this.another(message, seen)))) {
          return;
        }
        if (this.held(seen.id, message)) {
          open.delete(message.id); // The job that decides it takes its lock off.
          return;
        }
        await this.take(seen, message, async () => {
          const { time: arrival, headers, unread } = await this.arrival(message, seen);
          // One that a check or the new mail event took for new mail already stays new mail.
          const byOrder = byArrival && state.tries.placeOf(seen.id)?.byArrival !== false;
          if (byOrder && arrival === 0) {
            // Nothing tells when it arrived: the date window decides about it. Only a message the window will never
            // see is recorded, so that it is not read again; one inside the window may have been left for the next
            // check (a decision that was not made) and must stay open.
            if (message.date < windowSince || message.date > started + FUTURE_MS) {
              tried.add(seen.id);
              if (unread) {
                await this.waitForHeaders(context, message, seen, headers);
              } else {
                old.push(...seen.ids, ...seen.lines);
              }
            }
            return;
          }
          if (arrival !== 0 && arrivedOutside(arrival, message.date, protectedSince, started, byOrder)) {
            old.push(...seen.ids, ...seen.lines);
            await this.noteCompared(message, seen.ids);
            return;
          }
          seen.ids.forEach((id) => tried.add(id));
          open.delete(message.id);
          await this.handleIncoming(context, message, seen, headers);
        });
      });
      // The next page is read only while the folder is still monitored.
      return this.monitors(context, folder);
    } finally {
      const monitored = this.monitors(context, folder);
      open.forEach((id) => (monitored ? this.deps.left?.(id) : this.deps.decided?.(id, false))); // Left alone after all.
      await state.markProcessedMany("in", old, now());
      await this.saveCompared();
    }
  }

  /**
   * Fast path for messages.onNewMailReceived. Uses the same handler as the tick, and like the tick it reads the Sent
   * folders first, so that a reply to mail the user sent from a phone or webmail comes from someone on the white list
   * once Thunderbird holds that mail in a Sent folder. They are read from the last watch that read them (see
   * watchSentFolders), so that each new message costs only what was sent since, also while the periodic check is off.
   * Mail that arrived before protection was switched on, as a whole or again by hand for its account, or before the
   * folder became a monitored folder (the latest second of these), is never handled. When it arrived is told as in the
   * periodic check (see arrivedOutside): by the newest Received header, which the receiving server writes, and only
   * without one by the Date, which the sender writes; the headers read for it serve the decision too. A message left
   * alone because of its arrival is recorded, as the periodic check records it.
   */
  async handleNewMail(folder: FolderRef, pages: AsyncIterable<MessageInfo[]>): Promise<void> {
    const { state, now } = this.deps;
    if (!state.settings.protection) {
      return;
    }
    await this.writeUnwritten();
    const context = await this.context();
    // A folder of an account whose protection is switched off is not among them.
    if (!this.monitors(context, folder)) {
      return;
    }
    const watch = this.watchSentFolders(context);
    watch.catch(() => undefined); // Met below, also when the mail fails first.
    // What the user wrote on the phone is known after it, but new mail waits for it only so long: what goes to Spam
    // meanwhile comes back when its sender turns out to be someone the user wrote to (see DecisionDeps.sentUnread).
    const watched = Promise.race([watch, new Promise<void>((resolve) => setTimeout(resolve, WATCH_WAIT_MS))]);
    const started = now();
    // The latest of the moments: protection as a whole, this account when it was switched on again by hand, and this
    // folder when it became a monitored folder.
    const protectionOnAt = handledSince(state, folder, 0);
    /** The messages this check decided, by identity: each is decided once in a check at most. */
    const tried = new Set<string>();
    const old: string[] = [];
    try {
      for await (const page of pages) {
        const handle = async (message: MessageInfo): Promise<void> => {
          // Switched off, or the folder no longer monitored: the rest is left alone.
          if (!this.monitors(context, folder)) {
            return;
          }
          const seen = await this.seen("in", message);
          if (!this.due(seen.id, message) || ((seen.done || tried.has(seen.id)) && !(await this.another(message, seen)))) {
            return;
          }
          await this.take(seen, message, async () => {
            const { time: arrival, headers, unread } = await this.arrival(message, seen);
            if (arrival === 0) {
              // Nothing tells when it arrived: the Date does, as the date window of the periodic check takes it, unless
              // the headers, which tell it, can be read later.
              if (message.date !== 0 && message.date < protectionOnAt) {
                this.deps.decided?.(message.id, false);
                if (unread) {
                  await this.waitForHeaders(context, message, seen, headers);
                }
                return;
              }
            } else if (arrivedOutside(arrival, message.date, protectionOnAt, started, false)) {
              old.push(...seen.ids, ...seen.lines);
              await this.noteCompared(message, seen.ids);
              this.deps.decided?.(message.id, false);
              return;
            }
            seen.ids.forEach((id) => tried.add(id));
            await this.handleIncoming(context, message, seen, headers);
          });
        };
        // Whom the user blocked by hand, no Sent folder frees.
        const byHand = page.filter((message) => this.blocks(message)?.source === "manual");
        await this.spread(byHand, true, handle);
        await watched;
        await this.spread(
          page.filter((message) => !byHand.includes(message)),
          true,
          handle,
        );
        if (!this.monitors(context, folder)) {
          return;
        }
      }
    } finally {
      await state.markProcessedMany("in", old, now());
      await this.saveCompared();
    }
    // After the new mail, which is not to wait for it.
    await watch;
    await this.restoreReplies(context);
  }

  /**
   * Brings back the replies that a decision moved to Spam or a screening folder before the message they answer was found
   * (owner decision of 2027-01-01, see MovedReplies), once it turns up: one the user sent from another device is found
   * only when Thunderbird has loaded its Sent folder. Nothing while protection is off or in observation mode.
   */
  private async restoreReplies(context: Context): Promise<void> {
    const { state, now } = this.deps;
    const settled: string[] = [];
    for (const reply of state.movedReplies.due(now())) {
      if (!this.restoresNow(reply.accountId)) {
        continue;
      }
      const last = state.movedReplies.last(reply, now());
      const done = await this.restoreReply(context, reply).catch((error: unknown) => {
        this.warn("A reply that was moved away could not be looked at again", error);
        return false;
      });
      if (done || last) {
        settled.push(reply.copy);
      }
    }
    // Not stored, a reply that came back is only looked for once more after a restart, and no longer found in Spam.
    await state.forgetMovedReplies(settled).catch((error: unknown) => this.warn("The record of moved replies could not be stored", error));
  }

  private restoresNow(accountId: string): boolean {
    const { settings } = this.deps.state;
    return settings.protection && !settings.observation && accountProtected(settings, accountId);
  }

  /**
   * Looks at one moved reply again. It comes back when the decision would leave it alone by now: its sender is on the
   * white list (also as a recipient of the message just found) and the server did not fail it, or the user keeps
   * replies away from AI services and it answers a message of the user's own or of a sender on the white list. The black
   * list entry that the verdict on it made goes then, and no other one. True when nothing is left to do for it.
   */
  private async restoreReply(context: Context, reply: MovedReply): Promise<boolean> {
    const { state, mail, now } = this.deps;
    const { accountId } = reply;
    const inbox = context.inbox(accountId);
    if (inbox === null) {
      return true;
    }
    const screening = state.settings.screeningFolders.filter((folder) => folder.accountId === accountId);
    const away = (folder: FolderRef): boolean => context.isJunk(folder) || screening.some((item) => sameFolder(item, folder));
    const found = await this.matchingCopies(accountId, reply.messageId, copiesOf(reply), away, 1, [context.junk(accountId), ...screening]);
    const message = found === "ambiguous" ? undefined : found[0];
    if (message === undefined) {
      return false; // the user moved it, or Thunderbird does not show it in its new folder yet
    }
    const reader = new MessageReader(mail, message, () => state.serverDomains);
    const specialFolders = { sent: context.sentDefaults, inbox: context.inboxes, junk: context.junkFolders };
    const answers = await replyOf({ state, mail, now, own: context.own, specialFolders }, message, reader.headers(), true);
    const effective = await reader.effectiveSender(state, false, context.own);
    const { sender } = effective;
    /** The entry the verdict on this reply made, while nothing changed it. */
    const made = (): Entry | null => {
      const entry = reply.blocked === undefined ? undefined : state.entries.get(reply.blocked.key);
      return entry?.list === "black" && entry.source === "ai" && entry.addedAt === reply.blocked?.addedAt ? entry : null;
    };
    /** The entry that decides the sender without that one. */
    const deciding = (): Entry | null => {
      if (sender === null) {
        return null;
      }
      const own = made();
      const entries = senderEntries(state.entries, sender, accountId);
      if (own !== null) {
        entries.delete(keyOf(own));
      }
      return matchSender(entries, sender, accountId);
    };
    if (deciding()?.list === "black") {
      // Blocked by the user, or by the verdict on another message: it stays where it is.
      return deciding()?.source !== "ai";
    }
    const kept = state.settings.neverSendReplies && (answers === "own" || answers === "trusted");
    const white = deciding();
    if (!kept && (white === null || effective.recovered === true || (await reader.failedVerification(effective, true)) !== null)) {
      return false;
    }
    const taken = made();
    const held = state.entriesAt(taken === null ? [] : [keyOf(taken)]);
    if (taken !== null) {
      state.removeEntry(keyOf(taken));
      await state.saveEntriesOrPutBack(held);
    }
    try {
      // Mail that Block Spam marked read when it moved it is unread again.
      await moveMessages(mail, [message], inbox, reply.markedRead ? false : null, () => this.restoresNow(accountId) && deciding()?.list !== "black");
    } catch (error) {
      if (taken !== null && !state.entries.has(keyOf(taken))) {
        // The message is still in Spam, and the next look needs the entry to take it back.
        state.restoreEntry(taken);
        await state.saveEntries();
      }
      if (error instanceof MoveCancelled) {
        return false;
      }
      throw error;
    }
    await state.log(
      logEntry(message, now(), context.accountName(accountId), {
        sender: sender?.address ?? "",
        via: effective.forwarder ?? "",
        outcome: "released",
        action: "inbox",
        reason: answers === "own" || answers === "trusted" ? REASONS.replyFound : REASONS.whitelisted,
        detail: white === null ? "" : entryDetail(white),
        ...copyOf(message, reply.copy, reply.also),
      }),
    );
    return true;
  }

  /**
   * When a message arrived, by its newest Received header (0 when that cannot be told, `unread` when that is because its
   * headers could not be read), and the headers read for it, which its decision takes so that it does not read them
   * again. Reading them loads the message, and Thunderbird then lists it with the size it counted, whatever the server
   * named before: its identity by that size joins `seen.ids`, so that no later check takes it for another message.
   */
  private async arrival(message: MessageInfo, seen: Seen): Promise<{ time: number; headers: Promise<Record<string, string[]>>; unread: boolean }> {
    const { mail } = this.deps;
    const headers = mail.headers(message.id);
    try {
      const received = (await headers)["received"]?.[0];
      const loaded = await this.loadedId(message);
      if (loaded !== undefined) {
        seen.ids.push(loaded);
      }
      seen.lines = received === undefined ? [] : await Promise.all(seen.ids.map((id) => receivedId(id, received)));
      return { time: received === undefined ? 0 : receivedTime(received), headers, unread: false };
    } catch {
      return { time: 0, headers, unread: true };
    }
  }

  /** The identity of a message by the size Thunderbird counted once it had loaded it, when it was listed with another one. */
  private async loadedId(message: MessageInfo): Promise<string | undefined> {
    const loaded = await this.deps.mail.current(message.id).catch(() => message);
    return loaded.size !== message.size && sameHeaders(loaded, message) ? processedId(loaded) : undefined;
  }

  /**
   * `seen`: its identities, as the check found right before that it was not handled yet. `headers`: the headers read
   * already to tell when it arrived.
   */
  private async handleIncoming(context: Context, message: MessageInfo, { id, ids, lines }: Seen, headers: Promise<Record<string, string[]>>): Promise<void> {
    const { state, now } = this.deps;
    /** What is recorded once it is handled. */
    const handled = [...ids, ...lines];
    /** Every service the mail goes to while the message is decided. */
    const asked: Dispatch[] = [];
    let entry: LogEntry;
    const waited = state.tries.placeOf(id)?.service;
    try {
      entry = await decideMessage(this.decisionDeps(context, asked), message, headers, ids.slice(1));
    } catch (error) {
      // Every failure leaves mail where it is. The message is not retried.
      entry = logEntry(message, now(), context.accountName(message.accountId), {
        reason: REASONS.failed,
        detail: errorText(error),
        observed: state.settings.observation,
      });
    }
    const sent = joinedDispatches(waited?.sent ?? [], asked);
    // The others wait on for a decision that the next check is to make. A later one can be a day away.
    const open = isDeferred(entry) && !listedByVerdict(entry, state.entries);
    const left = leftFolder(entry);
    if (open && left === undefined && message.folder !== null && this.monitors(context, message.folder) && state.tries.nextDecides(id, now())) {
      this.deps.postponed?.(message.id);
    } else {
      this.deps.decided?.(message.id, !isDeferred(entry) && entry.action !== "none" && entry.observed !== true);
    }
    if (isDeferred(entry)) {
      if (open && left === "elsewhere") {
        // Somebody filed it while it was decided: it counts as handled, so that no later check takes it for new mail.
        this.putOff.delete(id);
        if (sent.length > 0) {
          await state.log({ ...undecided(message, entry, sent), ...copyOf(message, id, ids[1]) }, { kind: "in", ids: handled, now: now() });
        } else {
          await state.markProcessedMany("in", handled, now());
          await state.settleDispatches(id, false).catch((error: unknown) => this.warn("The note of a request could not be removed", error));
        }
        return;
      }
      const until = waitsForService(entry);
      if (open && until !== undefined) {
        // No row in the Log for it: the one of the decision names where its mail went at every try.
        await this.keepWaiting(message, ids, false, { since: waited?.since ?? now(), until, sent });
        await state.settleDispatches(id, false).catch((error: unknown) => this.warn("The note of a request could not be removed", error));
        this.checkForService();
        return;
      }
      if (open) {
        await this.keepWaiting(message, ids, false);
        // The decision was not made (something changed meanwhile): the message is not recorded as processed, so that
        // the next check decides it by the state then. Checked before the copy is added, since a new object is no
        // longer the deferred one. Mail that went to a service before that stays on the record: an entry says where
        // it went, and decides nothing.
        if (asked.length > 0) {
          await state.log({ ...undecided(message, entry, asked), ...copyOf(message, id, ids[1]) });
        } else {
          // A request reserved and then called off went nowhere: its note goes. One that stays is shown as not
          // confirmed after a restart, which is no worse than the truth.
          await state.settleDispatches(id, false).catch((error: unknown) => this.warn("The note of a request could not be removed", error));
        }
        const end = state.tries.waitEnds(id);
        if (end !== null) {
          // The next check comes as soon as the exclusions are read. This one is for when they never are.
          if (this.waitsEnd <= now()) {
            this.waitsEnd = end;
            this.deps.soon?.(end - now());
          }
          return;
        }
        this.trySoon(id);
        return;
      }
      // The verdict had put the sender on the black list before the move was called off: that is logged as the
      // decision it is, with the message left where it is, so that the Log names the entry and Trust takes it back.
      entry = { ...entry, action: "none" };
    }
    // Asked before the copy below is made, which is no longer the entry of the decision.
    const blocking = blockingEntry(entry, state.entries);
    // A message that the entry of such a verdict moved, as the next reply of the same person: it comes back with it.
    const blockedBy = blocking === null || entry.outcome !== "blocked" ? undefined : state.movedReplies.blockedBy(keyOf(blocking), blocking.addedAt);
    if (awaitsOriginal(entry) || blockedBy !== undefined) {
      const blocked = blockedBy ?? (blocking === null ? undefined : { key: keyOf(blocking), addedAt: blocking.addedAt });
      // One that cannot be stored is still looked for until the background page is unloaded.
      await state
        .noteMovedReply({
          accountId: message.accountId,
          messageId: message.headerMessageId,
          copy: id,
          ...(ids[1] === undefined ? {} : { also: ids[1] }),
          time: now(),
          markedRead: entry.markedRead === true,
          ...(blocked === undefined ? {} : { blocked }),
        })
        .catch((error: unknown) => this.warn("A reply that was moved away could not be noted", error));
    }
    this.putOff.delete(id);
    // Where the mail went, as noted while it was sent. The exact copy, so that the log's actions and "Show message"
    // act on this message and on no other.
    entry = { ...entry, ...sentFields(sent), ...copyOf(message, id, ids[1]) };
    if (lines.length > 0) {
      await this.noteCompared(message, ids);
    }
    // One write: the decision is logged and the message recorded as processed together.
    await state.log(entry, { kind: "in", ids: handled, now: now() });
  }

  /** Runs the screening sweep when a white list entry was added since the last one, in `context` when given. */
  async sweepIfNeeded(context?: Context): Promise<void> {
    if (this.deps.state.whiteAdded) {
      await this.sweepScreening(context ?? (await this.context()));
    }
  }

  /**
   * Moves messages from whitelisted senders out of screening folders, to the Inbox
   * of their account. Nothing while protection is off: the reason to sweep stays, so that the first check after
   * protection is switched on sweeps.
   */
  private async sweepScreening(context: Context): Promise<void> {
    if (!this.deps.state.settings.protection) {
      return;
    }
    if (this.sweeping) {
      this.sweepAgain = true;
      return;
    }
    this.sweeping = true;
    try {
      do {
        this.sweepAgain = false;
        this.releasesWait = false;
        this.deps.state.whiteAdded = false;
        await this.sweepOnce(context);
      } while (this.sweepAgain);
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOnce(context: Context): Promise<void> {
    const { state, mail, now } = this.deps;
    /** Still the screening folder of its account: a change of that setting while the sweep runs drops what it collected there. */
    const configured = (folder: FolderRef): boolean => state.settings.screeningFolders.some((item) => sameFolder(item, folder));
    for (const folder of [...state.settings.screeningFolders]) {
      const inbox = context.inbox(folder.accountId);
      if (inbox === null || sameFolder(inbox, folder) || !configured(folder)) {
        continue;
      }
      if (!state.settings.protection) {
        // Protection was switched off while the sweep ran: the first check after it is on again sweeps.
        state.whiteAdded = true;
        return;
      }
      if (!sweepsNow(state.settings, folder.accountId)) {
        continue; // The account is switched off: it is swept when it is protected again (see the background).
      }
      const release: { message: MessageInfo; sender: Sender; coAuthors: readonly Sender[]; arrived: number; entry: LogEntry }[] = [];
      /** Another author of the message is on a list: whom it is from is unclear. The user's own addresses are no such author, as for new mail. */
      const otherAuthorListed = (item: { message: MessageInfo; coAuthors: readonly Sender[] }): boolean =>
        item.coAuthors.some((author) => matchSender(state.entries, author, item.message.accountId) !== null);
      /**
       * It arrived after the folder became the screening folder, and protection is on, as the state is now: mail that
       * was in the folder before was never put there by Block Spam.
       */
      const arrivedSince = (item: { arrived: number }): boolean => {
        const since = releasedSince(state, folder);
        return since !== null && item.arrived >= since;
      };
      /**
       * Released as the white list trusts new mail: the sender is on the white list, no other author is on a list, and
       * the message arrived since it may be released.
       */
      const releases = (item: { message: MessageInfo; sender: Sender; coAuthors: readonly Sender[]; arrived: number }): boolean =>
        arrivedSince(item) && matchSender(state.entries, item.sender, item.message.accountId)?.list === "white" && !otherAuthorListed(item);
      try {
        for await (const page of mail.allMessages(folder)) {
          for (const message of page) {
            if (!lies(message, folder)) {
              continue; // a virtual folder or a unified view shows a message of another folder: it is not this one's to release
            }
            // One reader, so that the headers are read once for the sender, its arrival and its verification.
            const reader = new MessageReader(mail, message, () => state.serverDomains, undefined, (raw) => this.parsedAddresses(raw));
            const effective = await reader.effectiveSender(state, false, context.own);
            if (effective.sender === null) {
              continue;
            }
            // A sender recovered from a From without a plain address is never decided by the white list (see matchRead).
            const match = matchRead(state.entries, effective.sender, message.accountId, effective.recovered === true);
            const candidate = { message, sender: effective.sender, coAuthors: coAuthorsOf(effective).filter((author) => context.own?.has(author.address) !== true) };
            // A From of several authors is spam by its shape (see fromOfSeveral): the white list releases none.
            if (match === null || match.list !== "white" || otherAuthorListed(candidate) || fromOfSeveral(effective, context.own ?? null)) {
              continue;
            }
            const arrived = arrivedAt(message, await reader.headers().catch(() => null));
            if (!arrivedSince({ arrived })) {
              continue;
            }
            if ((await reader.failedVerification(effective, true)) !== null) {
              continue; // the receiving server says the sender failed verification: the white list does not release it
            }
            release.push({
              ...candidate,
              arrived,
              entry: logEntry(message, now(), context.accountName(message.accountId), {
                sender: effective.sender.address,
                via: effective.forwarder ?? "",
                outcome: "released",
                action: "inbox",
                reason: REASONS.whitelisted,
                detail: entryDetail(match),
                ...copyOf(message, await processedId(message)),
              }),
            });
          }
        }
      } catch (error) {
        this.warn(`Screening folder ${folder.path} could not be read`, error);
      }
      for (let start = 0; start < release.length; start += MOVE_BATCH) {
        let slice = release.slice(start, start + MOVE_BATCH);
        if (!state.settings.observation && configured(folder) && slice.some(releases)) {
          // Only the copies still in the folder itself are moved: one moved elsewhere meanwhile stays where it is now.
          const present = await this.messagesIn(folder);
          slice = slice.filter((item) => present.has(item.message.id));
        }
        // Checked again right before the move, with nothing awaited in between: protection is still on, also for the
        // account (see releasedSince), the folder is still the account's screening folder, and a block made in the
        // meantime, of the sender or of another author, wins.
        if (!state.settings.protection) {
          state.whiteAdded = true;
          return;
        }
        if (!configured(folder)) {
          break;
        }
        const batch = slice.filter(releases);
        if (state.settings.observation) {
          // Observation moves nothing: the sweep logs the releases it would make, each once.
          this.releasesWait ||= batch.length > 0;
          for (const item of batch) {
            const copy = item.entry.copy ?? "";
            if (!this.observedReleases.has(copy)) {
              // Remembered once it is stored: a release whose entry could not be stored is logged by a later sweep.
              await state.log({ ...item.entry, observed: true });
              this.observedReleases.add(copy);
            }
          }
          continue;
        }
        if (batch.length === 0) {
          continue;
        }
        let failure = "";
        try {
          await mail.move(
            batch.map((item) => item.message.id),
            inbox,
          );
        } catch (error) {
          failure = errorText(error);
        }
        for (const item of batch) {
          if (failure !== "") {
            item.entry.action = "none";
            item.entry.reason = REASONS.moveFailed;
            item.entry.detail = `${item.entry.detail}; ${failure}`;
          }
          await state.log(item.entry);
        }
      }
    }
  }

  /**
   * The ids of the messages that lie in a folder now, in its account (see lies). None when it cannot be read to its end,
   * so that nothing is moved from it.
   */
  private async messagesIn(folder: FolderRef): Promise<Set<number>> {
    const ids = new Set<number>();
    try {
      for await (const page of this.deps.mail.allMessages(folder)) {
        for (const message of page) {
          if (lies(message, folder)) {
            ids.add(message.id);
          }
        }
      }
    } catch (error) {
      this.warn(`Screening folder ${folder.path} could not be read`, error);
      return new Set();
    }
    return ids;
  }

  /**
   * Scan of the configured Sent folders, started by the user, or of `options.folders` alone, for an account or a Sent
   * folder no scan read yet. Ignores the processed set, so running it again is harmless. Entries learned before a
   * cancel are kept.
   */
  async scan(
    options: ScanOptions,
    onProgress: (progress: ScanProgress) => void,
    isCancelled: () => boolean,
  ): Promise<ScanProgress> {
    const { state, mail } = this.deps;
    const context = await this.context();
    const folders = options.folders ?? resolveSentFolders(context.sentDefaults, state.settings);
    const progress: ScanProgress = {
      running: true,
      cancelled: false,
      folderIndex: 0,
      folderCount: folders.length,
      folder: null,
      scanned: 0,
      added: 0,
      skipped: 0,
      errors: [],
      failed: [],
      total: null,
      untilEndDate: stopsBeforeNow(options, this.deps.now()),
    };
    onProgress({ ...progress });
    if (options.from === null && options.to === null && folders.length > 0) {
      // Without a date limit every message of the folders is read, so their sizes say how far the scan is.
      const counts = await Promise.all(folders.map((folder) => mail.messageCount(folder).catch(() => null)));
      if (counts.every((count): count is number => count !== null)) {
        progress.total = counts.reduce((sum, count) => sum + count, 0);
        onProgress({ ...progress });
      }
    }

    // Every store writes the whole lists, so the learned entries are stored now and then, not after every page.
    let unsaved = false;
    let savedAt = this.deps.now();
    const save = async (): Promise<void> => {
      if (unsaved) {
        await state.saveEntries();
        unsaved = false;
        savedAt = this.deps.now();
      }
    };
    scanning: for (const [index, folder] of folders.entries()) {
      progress.folderIndex = index + 1;
      progress.folder = folder;
      onProgress({ ...progress });
      try {
        const pages =
          options.from === null && options.to === null
            ? mail.allMessages(folder)
            : mail.messagesSince(folder, options.from ?? 0, options.to ?? undefined);
        // The first message of this folder whose headers or recipients could not be read: the scan is not complete
        // then, so that it can be run again.
        let unreadable = false;
        for await (const page of pages) {
          let changed = 0;
          for (const message of page) {
            if (isCancelled()) {
              break;
            }
            const learned = await this.learnMessage(message, context.own, "scan");
            changed += learned.changed;
            if (learned.skipped) {
              progress.skipped += 1;
            }
            if (learned.unreadable !== null && !unreadable) {
              unreadable = true;
              // Said in the language of the page; the platform's own words go to the console.
              this.warn(`The headers or the addresses of a message in ${folder.path} could not be read`, learned.unreadable.error);
              progress.errors.push(`${folder.path}: ${DIAGNOSTICS.addressesUnreadable}`);
              progress.failed.push(folder);
            }
            progress.scanned += 1;
          }
          if (changed > 0) {
            progress.added += changed;
            unsaved = true;
          }
          if (this.deps.now() - savedAt >= SCAN_SAVE_MS) {
            await save();
          }
          onProgress({ ...progress });
          if (isCancelled()) {
            progress.cancelled = true;
            break scanning;
          }
        }
        await save();
      } catch (error) {
        progress.errors.push(`${folder.path}: ${errorText(error)}`);
        progress.failed.push(folder);
        this.warn(`Sent folder ${folder.path} could not be scanned`, error);
      }
    }

    try {
      // Also after Cancel and errors: what was learned is kept. A scan whose entries could not be stored is not complete.
      await save();
    } catch (error) {
      progress.errors.push(errorText(error));
      progress.failed = [...folders];
      this.warn("The entries the scan learned could not be stored", error);
    }

    // After a scan the screening sweep runs once, at the end.
    if (progress.added > 0) {
      state.whiteAdded = true;
      await this.sweepScreening(context);
    }
    progress.running = false;
    progress.folder = null;
    onProgress({ ...progress });
    return progress;
  }

  /** A shortcut command on the given messages: entries first, then the moves. `anyway`: "Block anyway", see applyCommand. */
  async runCommand(command: CommandName, messages: readonly MessageInfo[], anyway = false): Promise<CommandOutcome> {
    const { state, mail, now } = this.deps;
    const context = await this.context();
    const screening = new Set(state.settings.screeningFolders.map(folderKey));
    const selected: CommandMessage[] = [];
    for (const message of messages) {
      // A sender whose From the server failed is not listed by Block, only by "Block anyway", and the command says so: only Block reads it.
      const effective = await new MessageReader(mail, message, () => state.serverDomains).effectiveSender(state, command.startsWith("block"), context.own);
      const location = context.isJunk(message.folder)
        ? "junk"
        : message.folder !== null && screening.has(folderKey(message.folder))
          ? "screening"
          : "other";
      selected.push({ message, effective, location });
    }

    // The plan holds what the command changed on the lists, read in the same turn as the change: a change made while
    // the entries are stored or the messages moved is never taken for the command's own.
    const plan = applyCommand(state, command, selected, context.own, now(), anyway);
    const outcome: CommandOutcome = { plan, moved: 0, movedIds: [], failures: [], undo: { ...plan.undo, moves: [] } };
    if (plan.entriesChanged) {
      // Entries that cannot be stored are put back, and nothing is moved: the command did not happen.
      await state.saveEntriesOrPutBack(heldBefore(plan.undo));
    }

    // Mail moved to Junk is marked read, when the user wants that.
    const read = plan.list === "black" && state.settings.markJunkRead ? true : null;
    const byAccount = new Map<string, MessageInfo[]>();
    for (const message of plan.moves) {
      if (message.folder === null) {
        continue; // a message opened from a file cannot be moved
      }
      const group = byAccount.get(message.accountId) ?? [];
      group.push(message);
      byAccount.set(message.accountId, group);
    }
    for (const [accountId, group] of byAccount) {
      const target = plan.list === "black" ? context.junk(accountId) : context.inbox(accountId);
      if (target === null) {
        outcome.failures.push(plan.list === "black" ? REASONS.noJunkFolder : "no-inbox-folder");
        continue;
      }
      const moving = group.filter((message) => !sameFolder(message.folder, target));
      for (let start = 0; start < moving.length; start += MOVE_BATCH) {
        const batch = moving.slice(start, start + MOVE_BATCH);
        // Noted before the move: which copy each message is, and where it is now.
        const origins = await Promise.all(
          batch.map(async (message) => ({ id: message.id, messageId: message.headerMessageId, copy: await processedId(message), also: await this.loadedId(message), from: message.folder })),
        );
        try {
          const changed = await moveMessages(mail, batch, target, read);
          outcome.moved += batch.length;
          outcome.movedIds.push(...batch.map((message) => message.id));
          for (const origin of origins) {
            if (origin.from !== null) {
              const readBefore = read !== null && changed.has(origin.id) ? { readBefore: !read } : {};
              outcome.undo.moves.push({ accountId, messageId: origin.messageId, copy: origin.copy, ...(origin.also === undefined ? {} : { also: origin.also }), from: { ...origin.from }, to: target, ...readBefore });
            }
          }
        } catch (error) {
          outcome.failures.push(errorText(error));
        }
      }
    }

    await this.sweepIfNeeded(context);
    return outcome;
  }

  /**
   * Takes back what a command or a log action changed on the lists, key by key, and only where the key still holds
   * what the change wrote there: an entry changed since (by hand, by learning, by another command) is the newer
   * decision and is left as it is. A key that is as it was before already needs nothing. Applied in memory; the
   * caller stores the entries.
   */
  private takeBack(undo: { remove: readonly string[]; restore: readonly Entry[]; written?: readonly Entry[] }): {
    entries: UndoneEntry[];
    kept: string[];
    changed: boolean;
  } {
    const { state } = this.deps;
    const written = undo.written === undefined ? null : new Map(undo.written.map((entry) => [keyOf(entry), entry]));
    // Stored before what was written was kept: a change made by hand writes manual entries, so only those count.
    const holdsWritten = (key: string, current: Entry | undefined): boolean =>
      written === null ? current === undefined || current.source === "manual" : sameEntry(current, written.get(key));
    const remove: string[] = [];
    const restore: Entry[] = [];
    const kept: string[] = [];
    for (const key of undo.remove) {
      const current = state.entries.get(key);
      if (current === undefined) {
        continue;
      }
      if (holdsWritten(key, current)) {
        remove.push(key);
      } else {
        kept.push(current.value);
      }
    }
    for (const entry of undo.restore) {
      const current = state.entries.get(keyOf(entry));
      if (sameEntry(current, entry)) {
        continue;
      }
      if (holdsWritten(keyOf(entry), current)) {
        restore.push(entry);
      } else {
        kept.push(entry.value);
      }
    }
    // Read before the lists change: which entries come back, and which go.
    const entries = undoneEntries({ remove, restore }, state.entries);
    for (const key of remove) {
      state.removeEntry(key);
    }
    for (const entry of restore) {
      state.restoreEntry(entry);
    }
    return { entries, kept, changed: remove.length > 0 || restore.length > 0 };
  }

  /**
   * takeBack, stored. When the entries cannot be stored, the lists in memory are put back as they were and the error
   * is passed on: nothing was taken back, and Undo can be pressed again. A key that changed again while the entries
   * were being stored holds the newer decision and is left as it is.
   */
  private async takeBackStored(undo: { remove: readonly string[]; restore: readonly Entry[]; written?: readonly Entry[] }): Promise<ReturnType<Engine["takeBack"]>> {
    const { state } = this.deps;
    const before = state.entriesAt([...undo.remove, ...undo.restore.map(keyOf)]);
    const lists = this.takeBack(undo);
    if (lists.changed) {
      await state.saveEntriesOrPutBack(before);
    }
    return lists;
  }

  /**
   * Takes a command back: the entries as they were, where nothing changed them since, and every message it moved to
   * where it came from. A message the user has moved on since is left alone, and so is one of which more than one
   * copy matches.
   */
  async undoCommand(undo: CommandUndo): Promise<CommandUndoOutcome> {
    const context = await this.context();
    const lists = await this.takeBackStored(undo);
    const outcome: CommandUndoOutcome = { moved: 0, notFound: 0, ambiguous: 0, failures: [], back: [], entries: lists.entries, kept: lists.kept };
    for (const move of undo.moves) {
      const result = await this.moveLogged(move.accountId, move.messageId, copiesOf(move), (folder) => sameFolder(folder, move.to), move.from, move.readBefore ?? null, [move.to]);
      if (result.move === "moved") {
        outcome.moved += 1;
        outcome.back.push({ place: context.isJunk(move.from) ? "junk" : context.inboxes.some((inbox) => sameFolder(inbox, move.from)) ? "inbox" : "folder", folder: move.from });
      } else if (result.move === "failed") {
        outcome.failures.push(result.failure);
      } else if (result.move === "ambiguous") {
        outcome.ambiguous += 1;
      } else {
        outcome.notFound += 1;
      }
    }
    await this.sweepIfNeeded(context);
    return outcome;
  }

  /** The sender the commands would act on for one message, and what the lists say about it now. */
  async describeSender(message: MessageInfo): Promise<SenderInfo> {
    const { state, mail } = this.deps;
    const context = await this.context();
    const effective = await new MessageReader(mail, message, () => state.serverDomains).effectiveSender(state, true, context.own);
    const sender = effective.sender;
    const where = { accountId: message.accountId, messageId: message.headerMessageId, copy: await processedId(message), copies: await processedIds(message) };
    if (sender === null) {
      return { address: "", via: effective.forwarder ?? "", own: false, domainTarget: null, deciding: null, ...where, unchanged: [], effects: {} };
    }
    // A sender recovered from a From without a plain address: the popup shows what the lists hold for the address the
    // From shows, and that Block changes nothing on them (see applyCommand).
    const recovered = effective.recovered === true;
    const deciding = matchSender(state.entries, sender, message.accountId);
    const inJunk = context.isJunk(message.folder);
    // Block leaves the user's own copy of the user's own message where it is (Sent, Drafts and the like).
    const ownCopy = context.own.has(sender.address) && isOwnCopy(state, message);
    const held = inJunk || (message.folder !== null && state.settings.screeningFolders.some((folder) => sameFolder(folder, message.folder)));
    const scope = state.newEntryScope(message.accountId);
    const unchanged = COMMANDS.filter((command) => {
      const list: ListName = command.startsWith("block") ? "black" : "white";
      // Block moves the message to Junk, trust moves it back from Junk or a screening folder.
      const moves = list === "black" ? !inJunk : held;
      if (moves || deciding?.list !== list) {
        return false;
      }
      if (!command.endsWith("domain")) {
        return true;
      }
      const target = commandTarget(state, command, sender);
      return state.entries.get(entryKey(target.kind, target.value, scope))?.list === list;
    });
    const effects: Partial<Record<CommandName, CommandPreview>> = {};
    for (const command of COMMANDS) {
      // A message whose From the account's server failed: Block moves it and lists nobody, and the popup says so.
      const effect = commandEffect(state, command, sender, message.accountId, effective.failed !== undefined || recovered);
      effects[command] = {
        target: effect.target,
        change: effect.change,
        lifted: effect.lifted.map((entry) => ({ kind: entry.kind, value: entry.value })),
        moves: command.startsWith("block") ? !inJunk && !ownCopy : held,
        kept: effect.kept === null ? null : { value: effect.kept.value, list: effect.kept.list },
        // The server says the message was not sent by its sender: Block only moves it, and "Block anyway" lists the sender.
        ...(effective.forged === true && !recovered && command.startsWith("block") ? { forged: true } : {}),
      };
    }
    return {
      address: sender.address,
      via: effective.forwarder ?? "",
      own: context.own.has(sender.address),
      domainTarget: commandTarget(state, "block-domain", sender),
      deciding,
      ...where,
      unchanged,
      effects,
    };
  }

  /**
   * The copies of a message in an account that a click may act on: with the Message-ID, in a folder the caller
   * accepts and, when the copy is known, with one of its identities (see copiesOf), because the sender
   * writes the Message-ID. They are picked while the pages are read, every page until `enough` are found: any number of
   * other messages can carry the Message-ID, and a copy that matches is never missed behind them. Without a known copy
   * (an entry or a command stored before it was kept) only the Message-ID can be compared, so every message of the
   * account with it is looked at, in any folder, before one is picked: when they differ in author, date or size, which
   * one is meant cannot be told, and the answer is "ambiguous" as soon as the second identity is read. A record without
   * a usable Message-ID but with its copy is looked for in `places` instead, see copiesIn.
   */
  private async matchingCopies(
    accountId: string,
    messageId: string,
    copies: readonly string[],
    accepts: (folder: FolderRef) => boolean,
    enough = Number.POSITIVE_INFINITY,
    places: readonly (FolderRef | null)[] = [],
  ): Promise<MessageInfo[] | "ambiguous"> {
    const matching: MessageInfo[] = [];
    /** Those whose size differs from the record's by a line break (see processedIds): they count when no other matches. */
    const near: MessageInfo[] = [];
    if (messageId === "") {
      return copies.length === 0 ? matching : this.copiesIn(accountId, places, copies, accepts, enough);
    }
    /** The identities of the first message with the Message-ID, for a record that names no copy. */
    let first: string[] | null = null;
    for await (const page of this.deps.mail.findByMessageId(accountId, messageId)) {
      for (const message of page) {
        if (message.folder === null) {
          continue;
        }
        const ids = await processedIds(message);
        if (copies.length === 0) {
          first ??= ids;
          if (!first.includes(ids[0] as string)) {
            return "ambiguous";
          }
        } else if (!ids.some((id) => copies.includes(id))) {
          continue;
        }
        if (!accepts(message.folder)) {
          continue;
        }
        if (copies.length > 0 && !copies.includes(ids[0] as string)) {
          if (near.length < enough) {
            near.push(message);
          }
          continue;
        }
        matching.push(message);
        if (copies.length > 0 && matching.length >= enough) {
          return matching;
        }
      }
    }
    return matching.length > 0 ? matching : near;
  }

  /**
   * The copies with this identity (see processedId) among the messages that lie in these folders of the account, for
   * a record without a usable Message-ID: the message had none, or one too long for the Log to keep, so that it cannot
   * be looked up by it. The folders are where the record left the message, read to their end or until `enough` are
   * found; only a message without a Message-ID or with such a long one can have the identity, so no other is hashed.
   * A folder that is gone holds none.
   */
  private async copiesIn(
    accountId: string,
    places: readonly (FolderRef | null)[],
    copies: readonly string[],
    accepts: (folder: FolderRef) => boolean,
    enough: number,
  ): Promise<MessageInfo[]> {
    const matching: MessageInfo[] = [];
    const near: MessageInfo[] = []; // As in matchingCopies.
    const folders = uniqueFolders(places.filter((folder): folder is FolderRef => folder !== null && folder.accountId === accountId && accepts(folder)));
    for (const folder of folders) {
      try {
        for await (const page of this.deps.mail.allMessages(folder)) {
          for (const message of page) {
            if (!lies(message, folder) || (message.headerMessageId !== "" && message.headerMessageId.length <= LOG_MESSAGE_ID_LIMIT)) {
              continue;
            }
            const ids = await processedIds(message);
            if (!copies.includes(ids[0] as string)) {
              if (ids.some((id) => copies.includes(id)) && near.length < enough) {
                near.push(message);
              }
            } else {
              matching.push(message);
              if (matching.length >= enough) {
                return matching;
              }
            }
          }
        }
      } catch (error) {
        if (!(error instanceof FolderNotFound)) {
          throw error;
        }
      }
    }
    return matching.length > 0 ? matching : near;
  }

  /**
   * Where a decision left its message: the folder it moved it to, else the folder it was decided in. Null when that is
   * not known. Only a record without a usable Message-ID needs it, see copiesIn.
   */
  private placeOf(context: Context, entry: Pick<LogEntry, "accountId" | "action" | "observed" | "folder">): FolderRef | null {
    if (!entry.observed) {
      if (entry.action === "junk") {
        return context.junk(entry.accountId);
      }
      if (entry.action === "inbox") {
        return context.inbox(entry.accountId);
      }
      if (entry.action === "screening") {
        return this.deps.state.settings.screeningFolders.find((folder) => folder.accountId === entry.accountId) ?? null;
      }
    }
    return entry.folder ?? null;
  }

  /**
   * The message of a log entry, for "Show message": the copy with the entry's identity, the one in the folder it was
   * decided in when it is still there. Copies of one message (a label of Gmail, a copy rule) share that identity, so
   * each of them shows the message. An entry logged before the identity was kept is compared by its Message-ID: when
   * the copies found differ in author, date or size, which one is meant is unclear, and none is opened. Null when
   * there is none.
   */
  async findMessage(entry: { accountId: string; messageId: string; copy?: string; also?: string; folder?: FolderRef }): Promise<MessageInfo | "ambiguous" | null> {
    const found = await this.matchingCopies(entry.accountId, entry.messageId, copiesOf(entry), () => true);
    if (found === "ambiguous") {
      return "ambiguous";
    }
    return found.find((message) => sameFolder(message.folder, entry.folder ?? null)) ?? found[0] ?? null;
  }

  /**
   * Moves the one copy of a message that is in one of the expected folders and matches (see matchingCopies), with the
   * read state given, if any. A message the user has filed or deleted since is left alone and reported as not found.
   * When more than one copy matches, or a record that names no copy finds messages of different identities with its
   * Message-ID anywhere in the account, none is moved: which message a click moves must never rest on a guess.
   * `changed` says whether the read state of the copy was changed, `copy` which copy was moved. `places`: where the
   * record left the message, read for its copy when it has no usable Message-ID (see copiesIn).
   */
  private async moveLogged(
    accountId: string,
    messageId: string,
    copies: readonly string[],
    isSource: (folder: FolderRef) => boolean,
    target: FolderRef | null,
    read: boolean | null,
    places: readonly (FolderRef | null)[],
  ): Promise<LoggedMove> {
    const { mail } = this.deps;
    const none = { failure: "", from: null, changed: false, copy: "" };
    if (target === null) {
      return { ...none, move: "no-folder" };
    }
    let sources: MessageInfo[] | "ambiguous" = [];
    try {
      // The second copy that matches makes the move ambiguous: nothing further needs to be read. Only reading to the
      // end shows that one is unique.
      sources = await this.matchingCopies(accountId, messageId, copies, (folder) => isSource(folder) && !sameFolder(folder, target), 2, places);
    } catch (error) {
      return { ...none, move: "failed", failure: errorText(error) };
    }
    if (sources === "ambiguous") {
      // A record of an earlier version, and the account holds other messages with its Message-ID: which one is the
      // message cannot be told, wherever each of them is.
      return { ...none, move: "ambiguous" };
    }
    const [source] = sources;
    if (source === undefined || source.folder === null) {
      return { ...none, move: "not-found" };
    }
    if (sources.length > 1) {
      return { ...none, move: "ambiguous" };
    }
    // Noted before the move: which copy it is, and where it is now.
    const from = { ...source.folder };
    const moving = await processedId(source);
    try {
      const changed = await moveMessages(mail, [source], target, read);
      return { move: "moved", failure: "", from, changed: changed.size > 0, copy: moving };
    } catch (error) {
      return { ...none, move: "failed", failure: errorText(error) };
    }
  }

  /**
   * Undoes a logged decision from the log: the list change first, then the move.
   * Trust moves the message back to the Inbox from Junk or a screening folder, block
   * moves it to Junk from a monitored or a screening folder. When the message is no
   * longer there, the lists still change.
   */
  async runLogAction(entry: LogEntry, action: LogAction): Promise<LogActionOutcome> {
    const { state, now } = this.deps;
    const context = await this.context();
    const plan = applyLogAction(state, entry, action, context.own, now());
    // Read in the same turn as the change, as copies: what to put back, and what the action left at those keys.
    const lists = { remove: [...plan.undo.remove], restore: plan.undo.restore.map((item) => ({ ...item })), written: writtenAt(state.entries, plan.undo) };
    if (plan.change !== "none") {
      // Entries that cannot be stored are put back, and nothing is moved: the action did not happen.
      await state.saveEntriesOrPutBack(heldBefore(lists));
    }

    let moved: LoggedMove = { move: "none", failure: "", from: null, changed: false, copy: "" };
    let target: FolderRef | null = null;
    let read: boolean | null = null;
    if (expectsMove(entry, action)) {
      // Trust takes the copy out of Junk or a screening folder, Block out of a monitored or a screening folder.
      const toInbox = action === "trust" || action === "inbox";
      const screening = new Set(state.settings.screeningFolders.map(folderKey));
      const monitored = toInbox ? null : new Set(resolveMonitoredFolders(context.inboxes, state.settings).map(folderKey));
      target = toInbox ? context.inbox(entry.accountId) : context.junk(entry.accountId);
      // Mail that Block Spam marked read when it moved it to Junk is unread again.
      read = toInbox ? (entry.markedRead === true ? false : null) : state.settings.markJunkRead ? true : null;
      const from = (folder: FolderRef): boolean => screening.has(folderKey(folder)) || (monitored === null ? context.isJunk(folder) : monitored.has(folderKey(folder)));
      moved = await this.moveLogged(entry.accountId, entry.messageId, copiesOf(entry), from, target, read, [this.placeOf(context, entry)]);
    }
    const readBefore = read !== null && moved.changed ? { readBefore: !read } : {};
    const also = copiesOf(entry).find((id) => id !== moved.copy);

    await this.sweepIfNeeded(context);
    return {
      list: plan.list,
      change: plan.change,
      target: plan.target,
      scope: plan.scope,
      behind: plan.behind === null ? null : { kind: plan.behind.kind, value: plan.behind.value },
      move: moved.move,
      failure: moved.failure,
      undo: {
        accountId: entry.accountId,
        messageId: entry.messageId,
        ...(moved.copy === "" ? {} : { copy: moved.copy, ...(also === undefined ? {} : { also }) }),
        ...lists,
        move: moved.move === "moved" && moved.from !== null && target !== null ? { from: moved.from, to: target, ...readBefore } : null,
      },
    };
  }

  /**
   * Takes a log action back: the entries as they were, where nothing changed them since, and the message to where it
   * came from. `kept` names the entries that were changed since and left as they are.
   */
  async undoLogAction(undo: LogActionUndo): Promise<{ move: MoveResult; failure: string; kept: string[] }> {
    const context = await this.context();
    const lists = await this.takeBackStored(undo);
    let moved: { move: MoveResult; failure: string } = { move: "none", failure: "" };
    const move = undo.move;
    if (move !== null) {
      moved = await this.moveLogged(undo.accountId, undo.messageId, copiesOf(undo), (folder) => sameFolder(folder, move.to), move.from, move.readBefore ?? null, [move.to]);
    }
    await this.sweepIfNeeded(context);
    return { move: moved.move, failure: moved.failure, kept: lists.kept };
  }

  /**
   * Scores the given messages regardless of the lists and writes the scores to the
   * log marked as tests. Moves nothing and creates no entries.
   */
  async scoreSelected(messages: readonly MessageInfo[], options: ScoreSelectedOptions = {}): Promise<TestScoreSummary> {
    const { state, mail, now } = this.deps;
    const context = await this.context();
    const summary: TestScoreSummary = { scored: 0, failed: 0 };
    const stopped = options.stopped ?? ((): boolean => false);
    /** Confirmed as one to send, and its account still asks AI services: a change after the question only takes messages away. */
    const allowed = (message: MessageInfo): boolean => (options.eligible?.has(message.id) ?? true) && accountAsksAi(state.settings, message.accountId);
    /** A service the question named, as it was then: a change after the question only takes services away. */
    const confirmed = (point: AccessPoint): boolean => options.services === undefined || options.services([point]).includes(point);
    for (const message of messages) {
      if (stopped()) {
        // A reset began: nothing more of the test is read or sent.
        break;
      }
      const reader = new MessageReader(mail, message, () => state.serverDomains);
      const resolvedWith = forwardResolution(state.settings);
      const effective = await reader.effectiveSender(state, false, context.own);
      // The user asked for the test, so every request may go, and each service that gets the mail is on the record.
      const sent: Dispatch[] = [];
      const copy = await processedId(message);
      const tested = (fields: Pick<LogEntry, "outcome" | "reason" | "detail">): LogEntry =>
        logEntry(message, now(), context.accountName(message.accountId), {
          sender: effective.sender?.address ?? "",
          via: effective.forwarder ?? "",
          test: true,
          ...fields,
          ...copyOf(message, copy),
          ...sentFields(sent),
        });
      if (!allowed(message)) {
        // The user keeps this account away from AI services, also when it asked them only after the question: a test
        // does not send its mail either. Nothing more of it is read, and it counts as not scored.
        summary.failed += 1;
        await state.log(tested({ outcome: "no-verdict", reason: REASONS.aiOffAccount, detail: "" }));
        continue;
      }
      if (effective.source === "unreadable") {
        // As in a decision: whether the sender is one the user keeps away from AI services (a reply, a forward whose
        // original sender is not found, an exclusion) cannot be told, so nothing of the message is sent.
        summary.failed += 1;
        await state.log(tested({ outcome: "no-verdict", reason: REASONS.unreadable, detail: "" }));
        continue;
      }
      /** A forward whose original sender cannot be found, which the user keeps away from AI services: a test keeps it too. */
      const forwardKept = (): boolean => forwardKeptAway(effective, state.settings);
      if (forwardKept()) {
        summary.failed += 1;
        await state.log(tested({ outcome: "no-verdict", reason: REASONS.forwardUnresolved, detail: "" }));
        continue;
      }
      // While the user keeps replies to their own messages away from AI services, a test keeps them too, and replies in a
      // conversation with a trusted sender, and, with "Also keep replies whose original message is not found", those:
      // the lookup of a decision, before anything is read for the text, only to find (nobody is learned, no entry made).
      const looked = state.settings.neverSendReplies;
      const reply = looked ? await replyOf({ state, mail, now, own: context.own, specialFolders: { sent: context.sentDefaults, inbox: context.inboxes, junk: context.junkFolders } }, message, reader.headers()) : "none";
      /** The reply is one the switches keep away from AI services, as they are now. */
      const kept = (): boolean =>
        state.settings.neverSendReplies && (reply === "own" || reply === "trusted" || reply === "unchecked" || (reply === "missing" && state.settings.keepUnfoundReplies));
      if (kept()) {
        const reasons = { own: REASONS.replyToOwn, trusted: REASONS.replyInTrustedThread, unchecked: REASONS.replyUnchecked, missing: REASONS.replyNotFound } as const;
        summary.failed += 1;
        await state.log(tested({ outcome: "no-verdict", reason: reasons[reply as keyof typeof reasons], detail: "" }));
        continue;
      }
      /**
       * Asked again right before every request: the switches keep the reply now, or the switch for replies came on after
       * the lookup was left out, so that whether the message is such a reply is not known.
       */
      const keptAsReply = (): boolean => kept() || (state.settings.neverSendReplies && !looked);
      // Scored with the question a decision would ask: mail in the name of a contact that the server did not confirm.
      const match = effective.sender === null ? null : matchSender(state.entries, effective.sender, message.accountId);
      const unconfirmed = (await reader.trustFailed(effective, match))?.kind === "failed";
      const payload = { ...(await reader.payload(effective)), ...(unconfirmed ? { wanted: true as const } : {}) };
      /**
       * The lists do not count for a test, except for that question; the account, the choice for forwards, the switch for replies to the user's
       * own messages, the service (still switched on, and one the user confirmed as it was then) and a reset do.
       */
      const mayGo = (point: AccessPoint): boolean =>
        !stopped() &&
        allowed(message) &&
        !forwardKept() &&
        !keptAsReply() &&
        forwardResolution(state.settings) === resolvedWith &&
        state.accessPoints.some((item) => item.id === point.id && item.enabled && confirmed(item));
      let result: Awaited<ReturnType<typeof scorePayload>>;
      try {
        // As for a decision: the request as read, reserved, then consent and the grants, then checked again.
        const reserve = (point: AccessPoint): Promise<() => Promise<void>> =>
          state.reserveDispatch({ accountId: message.accountId, account: context.accountName(message.accountId), copy, service: point.id, name: point.name, time: now(), test: true }, false, now());
        // A service the user did not confirm is left out of the chain, so that the others are still asked, in the order
        // the question named them, whatever order the services have now.
        result = await scorePayload({ state, ai: this.notingAi(sent), now, exclusion: this.deps.exclusion }, message.accountId, payload, undefined, (point, checks) => reserveThenCheck(point, checks, mayGo, reserve, state, this.deps.routeApproved, now), options.services);
      } catch (error) {
        // The mail may have gone out before the failure: an entry says where, and the failure goes on as before.
        if (sent.length > 0) {
          await state.log(tested({ outcome: "error", reason: REASONS.failed, detail: errorText(error) }));
        } else {
          await state.settleDispatches(copy, true).catch(() => undefined);
        }
        throw error;
      }
      // Every service the question named was changed or switched off since, while another one is on: something
      // changed, which is not the same as no service being on.
      const leftOut = result.verdict === null && !result.available && state.accessPoints.some((point) => point.enabled);
      const entry = tested({
        outcome: "no-verdict",
        reason: !allowed(message) ? REASONS.aiOffAccount : forwardKept() ? REASONS.forwardUnresolved : leftOut ? REASON_UNDECIDED : testReason(result),
        detail: result.barred === null ? attemptsDetail(result) : barredDetail(result.barred),
      });
      if (result.verdict === null) {
        summary.failed += 1;
      } else {
        summary.scored += 1;
        const spam = isSpam(result.verdict.score, state.settings.cutoff);
        entry.score = result.verdict.score;
        entry.accessPoint = result.verdict.accessPoint;
        if (result.verdict.model !== undefined) {
          entry.model = result.verdict.model;
        }
        entry.outcome = spam ? "spam" : "passed";
        entry.reason = spam ? REASONS.aiAbove : REASONS.aiBelow;
        entry.detail = "";
        Object.assign(entry, textLeftOut(payload), gaveUp(result));
      }
      await state.log(entry);
    }
    return summary;
  }

  /**
   * The Test button, and the test right after Save: scores the built-in sample spam email with one access point, then
   * the built-in sample that is not spam. An OpenAI-compatible chat service is tried with each output cap of
   * capsFor in turn, the next one after an HTTP 400 or 422, and keeps the first one it accepted (`outputCap`) for
   * the requests that carry mail, which never try one; the sample that is not spam goes with that one. A service edited
   * meanwhile keeps none, and its own test learns it. An answer that asks to use a tool holds the service, as it does
   * with real mail, and so does a failure of a sample that does not depend on the message (SAMPLE_HOLDS), except a
   * missing sign-in, whose remedy is to sign in. A test that passes clears what the service showed before, a hold after
   * a failure that the sample got too included, because the service works again; a hold after a tool call stays, also
   * one that another request set while the test ran, only Save of the service clears it. A service that gave both
   * samples the same score above the cutoff calls every email spam: it is held (callsAllSpam), and a hold for that
   * ends only with a test whose sample that is not spam scores at or below the cutoff. A test of a service that was
   * edited while it ran changes nothing of it: its result is about a configuration that is gone.
   */
  async testAccessPoint(point: AccessPoint): Promise<AccessPointTestResult> {
    const { state, ai } = this.deps;
    // The fields of the request, read before anything is awaited: a cap is kept only for the service as it was tested.
    const request = requestOf(point);
    const caps: readonly (OutputCap | undefined)[] = point.type === "openai-chat" ? capsFor(point.effort) : [undefined];
    /** True once the cap the service accepted is set on it: it is stored also when the second sample fails. */
    let capLearned = false;
    try {
      let tried = 0;
      let answer: { score: number; cap: OutputCap | undefined } | null = null;
      while (answer === null) {
        const cap = caps[tried];
        tried += 1;
        try {
          answer = { score: await ai.score(point, state.settings.prompt, SAMPLE_PAYLOAD, undefined, cap), cap };
        } catch (error) {
          // A refused cap is tried with the next form; any other failure, or a refusal of the last one, is the result.
          if (tried >= caps.length || !capRefused(error)) {
            throw error;
          }
        }
      }
      // A service edited while it was tested keeps what it has: the test was of a configuration that is gone.
      if (answer.cap !== undefined && point.outputCap !== answer.cap && sameRequest(point, request)) {
        point.outputCap = answer.cap;
        capLearned = true;
      }
      // A service that calls every email spam would send real mail to Spam: the sample that is not spam tells it, with
      // the form of cap the service just accepted. One request more, never with mail.
      const notSpam = await ai.score(point, state.settings.prompt, NOT_SPAM_SAMPLE_PAYLOAD, undefined, answer.cap);
      const cutoff = state.settings.cutoff;
      let changed = capLearned;
      const current = sameRequest(point, request);
      // Read when the answers are there: a hold after a tool call that another request set meanwhile stays too.
      const held = onToolHold(point);
      // Held because ordinary mail scored as spam, and it still does: such a test does not show that it works again.
      const stillAllSpam = isSpam(notSpam, cutoff) && onAllSpamHold(point);
      if (current && !held && callsAllSpam(answer.score, notSpam, cutoff)) {
        point.needsAttention = true;
        point.hold = "sample";
        point.lastError = DIAGNOSTICS.allSpam;
        point.cooldownUntil = 0;
        changed = true;
      } else if (current && !stillAllSpam && ((point.needsAttention && !held) || point.cooldownUntil !== 0 || (point.lastError !== "" && !held))) {
        clearFailure(point, held);
        point.cooldownUntil = 0;
        changed = true;
      }
      if (changed) {
        await state.saveAccessPoints();
      }
      return { ok: true, score: answer.score, notSpam };
    } catch (error) {
      let changed = capLearned;
      if (error instanceof AccessPointError && error.kind === "tool" && sameRequest(point, request)) {
        // A harmless sample proves nothing about the next message: the service gets no mail until it is edited and
        // saved. A service edited while it was tested was saved since, which is what ends such a hold.
        point.needsAttention = true;
        point.hold = "tool";
        point.lastError = error.message;
        changed = true;
      } else if (
        error instanceof AccessPointError &&
        SAMPLE_HOLDS.has(error.kind) &&
        error.message !== DIAGNOSTICS.notSignedIn &&
        sameRequest(point, request) &&
        !onToolHold(point)
      ) {
        // The sample itself failed in a way that does not depend on the message (a refused key or address, a missing
        // model, an answer without a score or cut off): every message would fail the same way, after it went out.
        // Held until Save or a Test that passes, as when a message and its sample failed so; a tool hold stays as it is.
        // A service without a sign-in needs one already, and signing in is its remedy, so nothing is held for that.
        point.needsAttention = true;
        point.hold = "sample";
        point.lastError = error.message;
        changed = true;
      }
      if (changed) {
        await state.saveAccessPoints();
      }
      if (error instanceof SendCancelled && error.why === "permissions") {
        return { ok: false, error: DIAGNOSTICS.permissionsUnread };
      }
      const message = error instanceof AccessPointError ? error.message : errorText(error);
      return { ok: false, error: message };
    }
  }
}
