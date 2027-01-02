// What currently keeps protection from working as set up, and the state of protection
// that follows from it. The settings page shows one warning with a fix per problem, and
// the popup and the toolbar button count and name them.

import { CUT_OFF_DIAGNOSTICS, firstBack, SETUP_DIAGNOSTICS, SETUP_STATUSES } from "./chain";
import { DIAGNOSTICS, parseDiagnostic } from "./diagnostics";
import { accountProtected, accountWaitsForScan, resolveProtectedFolders } from "./folders";
import type { UnreadFolder } from "./folders";
import { sameFolder } from "./ports";
import { SERVICE_PAUSE_MS } from "./recent";
import type { ScoringLimit } from "./recent";
import { aiHealth } from "./stats";
import type { AccessPoint, FolderRef, LogEntry, Settings } from "./types";

/** What is needed to know about an account. */
export interface AccountFacts {
  id: string;
  /** The Inbox folders of the account. */
  inboxes: FolderRef[];
  hasJunk: boolean;
  /** The paths of the real folders there are. Missing or null when they were not read: then no folder is said to be missing. */
  folders?: readonly { path: string }[] | null;
  /** True when Thunderbird did not give the folders of the account: then `folders` says nothing. */
  foldersUnread?: boolean;
}

/** A folder a setting names that Thunderbird does not have (any more), and the list it is on. */
export interface MissingFolder extends FolderRef {
  list: "monitored" | "sent" | "screening";
}

/** True for a folder of this account that Thunderbird does not have. False while the folders of the account are not known. */
export function folderMissing(account: Pick<AccountFacts, "folders" | "foldersUnread">, folder: FolderRef): boolean {
  return account.foldersUnread !== true && account.folders !== undefined && account.folders !== null && !account.folders.some((item) => item.path === folder.path);
}

/**
 * The folders the settings name that are gone (renamed, moved or deleted in Thunderbird), where that changes what
 * Block Spam does: a monitored folder of a protected account, a Sent folder, and the screening folder of a protected
 * account while mail is to go there.
 */
export function missingFolders(settings: Settings, accounts: readonly AccountFacts[]): MissingFolder[] {
  return accounts.flatMap((account) => {
    const gone = (list: MissingFolder["list"], folders: readonly FolderRef[]): MissingFolder[] =>
      folders.filter((folder) => folder.accountId === account.id && folderMissing(account, folder)).map(({ accountId, path }) => ({ accountId, path, list }));
    const handled = accountProtected(settings, account.id);
    return [
      ...(handled ? gone("monitored", settings.monitoredFoldersAdded) : []),
      ...(handled && settings.noVerdictAction === "screening" ? gone("screening", settings.screeningFolders) : []),
      ...gone("sent", settings.sentFoldersAdded.filter((folder) => !settings.sentFoldersRemoved.some((item) => sameFolder(item, folder)))),
    ];
  });
}

/** Another add-on whose exclusions, made on another computer, cannot be read in an account, see tb/elsewhere.ts. */
export interface UnreadExclusions {
  by: string;
  accountId: string;
}

export type Problem =
  /**
   * No scan of the sent mail has run to its end while something acts on unknown senders: until then, the people the
   * user writes to count as such (`acting`). One cause, whatever acts. It also names the accounts that wait for a scan
   * of their sent mail and are not protected until then (`accountIds`), because they came after the scan.
   */
  | ({ kind: "before-scan"; acting: boolean; accountIds: string[] } & UnknownSenderEffects)
  /** Monitored accounts without a Junk folder, so nothing can be moved there. */
  | { kind: "no-junk"; accountIds: string[] }
  /** Folders a setting names that Thunderbird does not have any more, see missingFolders. */
  | { kind: "folder-missing"; folders: MissingFolder[] }
  /** Folders the last check could not read, so that what is in them was not handled, or not learned from. The next check tries again. */
  | { kind: "folder-unread"; folders: UnreadFolder[] }
  /** Exclusions made on another computer that cannot be read, so that mail of unknown senders goes to no AI service and stays. */
  | { kind: "exclusions-unread"; items: UnreadExclusions[] }
  /** AI services that are switched on and need the user for the same reason: a rejected key, a missing sign-in. */
  | { kind: "attention"; remedy: Remedy; accessPointIds: string[] }
  /** AI services are switched on, none of them would be asked now, and waiting can change that. */
  | { kind: "ai-down" }
  /**
   * The most messages an hour, or in 24 hours (`limit`), were sent for automatic scoring: it is paused until then
   * (epoch milliseconds). A test of selected messages still sends.
   */
  | { kind: "ai-limit"; until: number; limit: ScoringLimit }
  /** Mail without a verdict goes to a screening folder, but these monitored accounts have none. */
  | { kind: "no-screening"; accountIds: string[] }
  /**
   * Forwarded mail whose original sender was not found went to AI services in the last days: `count` messages
   * forwarded by these mailboxes, which may write a label that is not in the table.
   */
  | { kind: "forward-unresolved"; count: number; forwarders: string[] }
  /**
   * Mail goes to AI services on consent given in the add-on before Thunderbird asked for the permissions to send it,
   * and this Thunderbird has those permissions now: they are to be granted there, so that it shows them and they can
   * be withdrawn there. Sending goes on meanwhile.
   */
  | { kind: "consent-carried" };

/**
 * What acts on mail from unknown senders, the senders on neither list.
 * - sent: an AI service is switched on, so their mail is sent to it.
 * - moved: where their mail goes when no service gives a verdict, also with no AI service at all. Null: it stays.
 */
export interface UnknownSenderEffects {
  sent: boolean;
  moved: "junk" | "screening" | null;
}

export function unknownSenderEffects(settings: Pick<Settings, "noVerdictAction">, accessPoints: readonly Pick<AccessPoint, "enabled">[]): UnknownSenderEffects {
  return { sent: accessPoints.some((point) => point.enabled), moved: settings.noVerdictAction === "leave" ? null : settings.noVerdictAction };
}

/** True when something acts on unknown senders: before the sent mail is scanned, that asks "scan first". */
export function actsOnUnknownSenders(effects: UnknownSenderEffects): boolean {
  return effects.sent || effects.moved !== null;
}

/** The kinds of problems, as the codes of their short names. */
export const PROBLEM_KINDS = ["before-scan", "no-junk", "folder-missing", "folder-unread", "exclusions-unread", "attention", "ai-down", "ai-limit", "no-screening", "forward-unresolved", "consent-carried"] as const;

/** How far back the Log is read for forwarded mail whose original sender was not found. */
export const UNRESOLVED_FORWARD_DAYS = 7;

/** Forwarded mail whose original sender was not found and that went to an AI service, as the Log has it: per forwarding mailbox. */
export interface UnresolvedForwards {
  forwarder: string;
  count: number;
}

/**
 * Remembers when forwarded mail without an original sender was sent to an AI service, from the decisions of the
 * Log (tests not counted), so that the warning needs no read of the Log.
 */
export class UnresolvedForwardIndex {
  private times = new Map<string, number[]>();

  add(entry: Pick<LogEntry, "time" | "sender" | "via" | "test" | "sentTo">): void {
    if (entry.test || entry.via === "" || entry.sender !== "" || (entry.sentTo?.length ?? 0) === 0) {
      return;
    }
    const times = this.times.get(entry.via);
    if (times === undefined) {
      this.times.set(entry.via, [entry.time]);
    } else {
      times.push(entry.time);
    }
  }

  clear(): void {
    this.times.clear();
  }

  /** Per forwarding mailbox, how many such messages were decided after `since`. Older ones are forgotten. */
  since(since: number): UnresolvedForwards[] {
    const result: UnresolvedForwards[] = [];
    for (const [forwarder, times] of this.times) {
      const recent = times.filter((time) => time > since);
      if (recent.length === 0) {
        this.times.delete(forwarder);
        continue;
      }
      this.times.set(forwarder, recent);
      result.push({ forwarder, count: recent.length });
    }
    return result;
  }
}

export interface ProblemInput {
  settings: Settings;
  accessPoints: readonly AccessPoint[];
  accounts: readonly AccountFacts[];
  /** True while no scan of the sent mail has run to its end. Contacts learned in other ways never stand in for it. */
  scanNeeded: boolean;
  /** Until when automatic scoring is paused because the most messages an hour or in 24 hours were sent, or null. */
  scoringPausedUntil?: number | null;
  /** Which ceiling paused it, see ScoringCeiling. The one of an hour when missing. */
  scoringLimit?: ScoringLimit | null;
  /** Forwarded mail of the last days whose original sender was not found and that went to AI services, see UnresolvedForwardIndex. */
  unresolvedForwards?: readonly UnresolvedForwards[];
  /** False only for a service whose host this computer is known not to allow. Without it every host counts as allowed. */
  hostGranted?: (point: AccessPoint) => boolean;
  /** The folders the last check could not read, see AppState.unreadFolders. */
  unreadFolders?: readonly UnreadFolder[];
  /** The exclusions made on another computer that the last look could not read. */
  exclusionsUnread?: readonly UnreadExclusions[];
  /**
   * True while mail goes to AI services on consent given before Thunderbird asked for the permissions to send it, and
   * Thunderbird has those permissions now without both granted (see the problem `consent-carried`).
   */
  consentCarried?: boolean;
  now: number;
}

/**
 * A scan that ran to its end without an error has put everyone the sent mail names on
 * the white list, also when that is nobody (a mailbox that has sent nothing yet). The
 * progress of a scan is kept for the session only; the background remembers in storage
 * what scans that ran to their end with no end date read (AppState.scanned).
 */
export function scanIsComplete(scan: { running: boolean; cancelled: boolean; errors: readonly string[] } | null): boolean {
  return scan !== null && !scan.running && !scan.cancelled && scan.errors.length === 0;
}

/**
 * Where setup step 1, the scan of sent mail, stands.
 * - todo: no scan has run to its end, and none ran in this session.
 * - running: a scan is in progress. The step is not done before it ends.
 * - incomplete: the last scan was cancelled or could not read a folder, or no scan has run to its end yet (one
 *   limited by an end date leaves the newest sent mail unread): it should run again.
 * - empty: the scan ran to its end and found no sent mail at all.
 * - done: a scan ran to its end, in this session or before.
 *
 * `completed` is the stored fact that a scan ran to its end with no end date. Contacts learned in other ways (a
 * message sent, the Sent folders watched, a trust by hand) never stand in for it. `learned` says whether somebody
 * but the user is on the white list, which tells an empty mailbox from one whose contacts came some other way.
 */
type ScanStep = "todo" | "running" | "incomplete" | "empty" | "done";

export function scanStep(
  scan: { running: boolean; cancelled: boolean; errors: readonly string[]; scanned: number } | null,
  completed: boolean,
  learned: boolean,
): ScanStep {
  if (scan === null) {
    return completed ? "done" : "todo";
  }
  if (scan.running) {
    return "running";
  }
  if (!scanIsComplete(scan) || !completed) {
    return "incomplete";
  }
  return scan.scanned === 0 && !learned ? "empty" : "done";
}

/**
 * Why a service needs attention, as the code of the sentence that says what to do about it. `tool-call`: its model
 * asked to use a tool, so a plain model is to be connected; `edit`: it failed in a way that does not depend on the
 * message, also with the built-in sample, so its settings are to be checked; `all-spam`: it scored the built-in sample
 * that is not spam above the cutoff, so its model and the prompt are to be checked; `claude`: something the Claude
 * subscription needs on this computer is missing, and the last error names it.
 */
export type Remedy = "sign-in" | "permission" | "consent" | "key-missing" | "key-rejected" | "plan-refused" | "tool-call" | "all-spam" | "edit" | "claude";

/** Whether a ChatGPT plan service holds a sign-in. */
export function signedIn(point: Pick<AccessPoint, "type" | "auth">): boolean {
  return point.type === "chatgpt" && point.auth !== null && point.auth.refreshToken !== "";
}

/**
 * True for a last error that does not depend on the message: the failures of the kind `setup` in core/chain.ts. For
 * the ChatGPT plan an HTTP error counts only with a code the add-on knows (a model the plan does not offer, for
 * example): a code it does not know is kept as the status alone and is taken as a refusal of the plan, whose remedy is
 * the plan's own.
 */
function failsWhateverTheMessage(point: Pick<AccessPoint, "type" | "lastError">): boolean {
  // A service held because its sample was cut off too cuts off every answer: its settings need a look as well.
  if (SETUP_DIAGNOSTICS.includes(point.lastError) || CUT_OFF_DIAGNOSTICS.includes(point.lastError)) {
    return true;
  }
  const diagnostic = parseDiagnostic(point.lastError);
  return (
    diagnostic?.code === "model-refused" ||
    diagnostic?.code === "effort-refused" ||
    (diagnostic?.code === "http" && SETUP_STATUSES.includes(Number(diagnostic.args[0])) && (point.type !== "chatgpt" || diagnostic.detail !== ""))
  );
}

/**
 * What to do about a service that needs attention. `hostGranted` is false only when
 * this computer is known not to allow the host of the service.
 */
export function remedyFor(point: Pick<AccessPoint, "type" | "auth" | "apiKey" | "lastError">, hostGranted: boolean): Remedy {
  if (point.lastError === DIAGNOSTICS.consentWithdrawn) {
    // The user withdrew the permission to send mail in Thunderbird: saving the service asks for it again.
    return "consent";
  }
  if (point.type === "chatgpt" && !signedIn(point)) {
    return "sign-in";
  }
  if (!hostGranted) {
    return "permission";
  }
  if (point.lastError === DIAGNOSTICS.toolCall) {
    return "tool-call";
  }
  if (point.lastError === DIAGNOSTICS.allSpam) {
    return "all-spam";
  }
  if (failsWhateverTheMessage(point)) {
    return "edit";
  }
  if (point.type === "chatgpt") {
    return "plan-refused";
  }
  if (point.type === "claude-code") {
    return "claude";
  }
  // An imported service arrives without its key and is marked until the key is entered.
  // A service that answers 401 to a request without a key says the same.
  return point.apiKey === "" && (point.lastError === "" || parseDiagnostic(point.lastError)?.args[0] === "401") ? "key-missing" : "key-rejected";
}

/**
 * The problems in the order the settings page lists them. One cause is one problem:
 * accounts that lack the same folder are named together, and so are services that
 * need the user for the same reason, because one remedy fits them all.
 */
export function findProblems(input: ProblemInput): Problem[] {
  const { settings, accessPoints, accounts, now } = input;
  const problems: Problem[] = [];
  const effects = unknownSenderEffects(settings, accessPoints);
  const acting = input.scanNeeded && actsOnUnknownSenders(effects);
  const waiting = accounts.filter((account) => accountWaitsForScan(settings, account.id)).map((account) => account.id);
  if (acting || waiting.length > 0) {
    problems.push({ kind: "before-scan", acting, accountIds: waiting, ...effects });
  }
  // An account whose protection is switched off needs neither a Junk folder nor a screening folder.
  const monitored = accounts.filter(
    (account) => resolveProtectedFolders(account.inboxes, settings).some((folder) => folder.accountId === account.id),
  );
  const withoutJunk = monitored.filter((item) => !item.hasJunk).map((account) => account.id);
  if (withoutJunk.length > 0) {
    problems.push({ kind: "no-junk", accountIds: withoutJunk });
  }
  const missing = missingFolders(settings, accounts);
  if (missing.length > 0) {
    problems.push({ kind: "folder-missing", folders: missing });
  }
  // Only folders that are still to be read: one taken off its list since, or one that is gone, is not named here.
  const unread = (input.unreadFolders ?? []).filter((folder) => {
    const account = accounts.find((item) => item.id === folder.accountId);
    return (
      account !== undefined &&
      !folderMissing(account, folder) &&
      (folder.list === "sent"
        ? !settings.sentFoldersRemoved.some((item) => sameFolder(item, folder))
        : settings.protection && resolveProtectedFolders(account.inboxes, settings).some((item) => sameFolder(item, folder)))
    );
  });
  if (unread.length > 0) {
    problems.push({ kind: "folder-unread", folders: unread });
  }
  // Only where it holds mail back: nobody is asked about exclusions while nothing acts on unknown senders.
  const exclusions = (input.exclusionsUnread ?? []).filter((item) => actsOnUnknownSenders(effects) && monitored.some((account) => account.id === item.accountId));
  if (exclusions.length > 0) {
    problems.push({ kind: "exclusions-unread", items: exclusions });
  }
  const byRemedy = new Map<Remedy, string[]>();
  for (const point of accessPoints.filter((item) => item.enabled && item.needsAttention)) {
    const remedy = remedyFor(point, input.hostGranted?.(point) ?? true);
    byRemedy.set(remedy, [...(byRemedy.get(remedy) ?? []), point.id]);
  }
  for (const [remedy, accessPointIds] of byRemedy) {
    problems.push({ kind: "attention", remedy, accessPointIds });
  }
  // Only while a service is switched on: without one, nothing is sent on that consent.
  if (input.consentCarried === true && accessPoints.some((point) => point.enabled)) {
    problems.push({ kind: "consent-carried" });
  }
  // A paused service comes back by itself. It is a problem only when no service is left and mail does not wait for it.
  const back = firstBack(accessPoints, now);
  if (aiHealth(accessPoints, now).working === 0 && back !== null && back - now > SERVICE_PAUSE_MS) {
    problems.push({ kind: "ai-down" });
  }
  const until = input.scoringPausedUntil ?? null;
  if (until !== null && until > now && accessPoints.some((point) => point.enabled)) {
    problems.push({ kind: "ai-limit", until, limit: input.scoringLimit ?? "hour" });
  }
  if (settings.noVerdictAction === "screening") {
    const withoutScreening = monitored.filter((item) => !settings.screeningFolders.some((folder) => folder.accountId === item.id)).map((account) => account.id);
    if (withoutScreening.length > 0) {
      problems.push({ kind: "no-screening", accountIds: withoutScreening });
    }
  }
  // Only while such mail is still sent, and for mailboxes that are still forwarding mailboxes: the choice "never" and
  // the removal of the mailbox each end it.
  const unresolved = settings.forwardUnresolved === "score" ? (input.unresolvedForwards ?? []).filter((item) => item.count > 0 && settings.forwardingMailboxes.includes(item.forwarder)) : [];
  if (unresolved.length > 0) {
    problems.push({ kind: "forward-unresolved", count: unresolved.reduce((sum, item) => sum + item.count, 0), forwarders: unresolved.map((item) => item.forwarder) });
  }
  return problems;
}

/**
 * The state of protection, one at a time, the most important first. Every surface that
 * shows a state (the settings page, the popup, the tooltip of the toolbar button) shows this one.
 * - invalid: stored data failed validation. Protection is off and nothing is written.
 * - no-account: Thunderbird has no mail account, so there is no mail to protect.
 * - problems: protection is on and something keeps it from working as set up.
 * - waiting: protection is off and is switched on when the running scan has finished.
 * - observing: protection is on and only observes.
 */
export type ProtectionState = "invalid" | "no-account" | "problems" | "waiting" | "observing" | "on" | "off";

export const PROTECTION_STATES = ["invalid", "no-account", "problems", "waiting", "observing", "on", "off"] as const;

export function protectionState(facts: {
  /** Stored data failed validation. */
  invalid: boolean;
  /** How many mail accounts Thunderbird has. */
  accounts: number;
  protection: boolean;
  observation: boolean;
  /** How many problems findProblems lists. They count while protection is on. */
  problems: number;
  /** Protection waits for the scan, see ProtectionWish. */
  waiting: boolean;
}): ProtectionState {
  if (facts.invalid) {
    return "invalid";
  }
  if (facts.accounts === 0) {
    return "no-account";
  }
  if (facts.protection) {
    return facts.problems > 0 ? "problems" : facts.observation ? "observing" : "on";
  }
  return facts.waiting ? "waiting" : "off";
}
