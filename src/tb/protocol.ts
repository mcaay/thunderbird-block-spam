// Messages between the settings page, the popup and the background page. The pages
// never write storage: every change is a request to the background.

import type { AccessPointDefinition } from "../ai/presets";
import type { ModelOption } from "../ai/openaiChat";
import type { CommandName } from "../core/commandNames";
import type { SettingsPatch } from "../core/edit";
import type {
  AccessPointTestResult,
  CommandUndo,
  LogActionOutcome,
  LogActionUndo,
  MoveResult,
  ScanProgress,
  SenderInfo,
  TestScoreSummary,
} from "../core/engine";
import type { ExportResult, ImportMode, ImportReport } from "../core/exportImport";
import type { UnreadFolder } from "../core/folders";
import type { LogAction } from "../core/logAction";
import type { UnreadExclusions, UnresolvedForwards } from "../core/problems";
import type { MovingAction, NoVerdictOutcome, ServicesOutcome, WishOutcome } from "../core/protectionWish";
import type { ScoringLimit } from "../core/recent";
import type { Entry, FolderRef, ListName, LogEntry } from "../core/types";

/** What a block or trust command did. The popup shows it, with Undo while it can be taken back. */
export interface CommandRecord {
  id: string;
  time: number;
  /** What was done, one fact per line, in the language of the interface. */
  lines: string[];
  failed: boolean;
  /** True while the command changed something that can be taken back. */
  undoable: boolean;
}

/** A command as the background keeps it until it is undone, dismissed or replaced by the next one. */
export interface StoredCommand extends CommandRecord {
  undo: CommandUndo;
}

export interface Requests {
  getStatus: { request: Record<string, never>; result: Status };
  /** Switches protection now. A wish that waited for the scan is settled by it. */
  setProtection: { request: { on: boolean }; result: null };
  /** Protection of one account. Every account is protected until it is switched off here. */
  setAccountProtection: { request: { accountId: string; on: boolean }; result: null };
  /** Whether AI services are asked about the mail of one account from unknown senders. On until it is switched off here. */
  setAccountAi: { request: { accountId: string; on: boolean }; result: null };
  /**
   * Switches protection on when the scan of the sent mail has finished without an error: the scan that is
   * running, or else a scan of everything that is started here. The wish is stored and survives a restart.
   */
  protectAfterScan: { request: Record<string, never>; result: null };
  /** Calls that wish off, and forgets what the last one came to. */
  clearProtectionWish: { request: Record<string, never>; result: null };
  /**
   * Switches an AI service on when the scan of the sent mail has finished without an error: the scan that is
   * running, or else a scan of everything that is started here. Kept like protection that waits for the scan.
   */
  enableAfterScan: { request: { id: string }; result: null };
  /** With a service: calls its wish off, or forgets what it came to. With null: forgets what the last wish of the services came to. */
  clearServiceWish: { request: { id: string | null }; result: null };
  /**
   * Moves mail without an AI verdict to the Spam folder or to a screening folder when the scan of the sent mail has
   * finished without an error: the scan that is running, or else a scan of everything that is started here. Until
   * then the stored setting stays what it is. Kept like protection that waits for the scan.
   */
  noVerdictAfterScan: { request: { action: MovingAction }; result: null };
  /** Calls that choice off, and forgets what the last one came to. */
  clearNoVerdictWish: { request: Record<string, never>; result: null };
  /** `screeningHeld`: the screening folders chosen by the change that hold messages already, with how many. */
  updateSettings: { request: { patch: SettingsPatch }; result: { invalid: string[]; screeningHeld: { accountId: string; path: string; count: number }[] } };
  /**
   * Without a kind, a value with a name before an "@" is an address and anything else a domain. `undo` is what takes
   * the add back exactly: the key to remove, or the entry as it was before it was moved or marked as made by hand.
   */
  addEntry: {
    request: { list: string; kind?: string; value: string; scope: string };
    result: { value: string; list: ListName; result: string; undo: { remove: string[]; restore: Entry[]; wrote: Entry[] } };
  };
  /** With `wrote` (an Undo): a key is removed only while it holds the entry named there. */
  removeEntries: { request: { keys: string[]; wrote?: Entry[] }; result: { removed: number; changedSince: number } };
  /** Undo of a removal: puts entries back exactly as they were. With `wrote`, only where the key holds what is named there, or nothing when it names nothing for that key. */
  restoreEntries: { request: { entries: Entry[]; wrote?: Entry[] }; result: { restored: number; changedSince: number } };
  /** Undoes the decision of one log entry: trusts or blocks its sender and moves its message. */
  logAction: { request: { entry: LogEntry; action: LogAction }; result: LogActionOutcome };
  undoLogAction: { request: { undo: LogActionUndo }; result: { move: MoveResult; failure: string; kept: string[] } };
  startScan: { request: { from: number | null; to: number | null }; result: null };
  cancelScan: { request: Record<string, never>; result: null };
  createScreeningFolder: { request: { accountId: string }; result: { path: string } };
  /**
   * The editor's Save. `approved`: the destination (see destinationOf) its consent dialog named, or that was agreed to
   * before, which has to be the destination of `definition`; it is stored in the same write as the service.
   * `base`: the stored service the edit started from, required for an existing one: when the service was changed
   * since (another window, an import), nothing is saved. The switch of an existing service stays as it is, see
   * setAccessPointEnabled.
   * `keep`: hosts an open editor obtained and has not saved yet, which are not given back with the hosts nothing needs.
   * `editor`: the editor that saves: what it held for other addresses is not held any more, see holdHosts.
   */
  saveAccessPoint: {
    request: {
      id: string | null;
      definition: AccessPointDefinition;
      apiKey: string | null;
      approved?: string | null;
      base?: Pick<AccessPointDefinition, "type" | "name" | "endpoint" | "model" | "effort"> | null;
      keep?: string[];
      editor?: string;
    };
    result: { id: string };
  };
  /** The enable checkbox of a service: only the switch changes. `keep` as for saveAccessPoint. */
  setAccessPointEnabled: { request: { id: string; enabled: boolean; keep?: string[] }; result: null };
  removeAccessPoint: { request: { id: string; keep?: string[] }; result: { revocationConfirmed: boolean } };
  /**
   * Hosts an editor agreed to and that were not saved with a service: they go back unless a service, another open
   * editor or a running sign-in needs them, and so does the permission to send mail when no service is left.
   */
  giveBackHosts: { request: { origins: string[]; editor?: string }; result: null };
  /** Every host an open editor agreed to in its consent dialog: nothing gives them back while it is open. */
  holdHosts: { request: { editor: string; origins: string[] }; result: null };
  /**
   * The user declined Thunderbird's own prompt for the permissions to send mail ("Allow in Thunderbird"): the consent
   * given in the add-on before Thunderbird asked no longer counts, so sending stops and the services say how to allow it.
   */
  declineMailConsent: { request: Record<string, never>; result: null };
  moveAccessPoint: { request: { id: string; direction: -1 | 1 }; result: null };
  testAccessPoint: { request: { id: string }; result: AccessPointTestResult };
  /** The models of a definition that is being edited and may not be saved yet. Without a key, the stored one is used. */
  listModelsFor: {
    request: { id: string | null; definition: AccessPointDefinition; apiKey: string | null };
    result: ModelOption[];
  };
  /** `afterScan`: for a new service, the answer to "scan first" (true waits for the scan, false uses the service anyway). */
  startSignIn: { request: { accessPointId: string | null; openTab: boolean; afterScan?: boolean | null }; result: { url: string } };
  finishSignIn: { request: { url: string }; result: null };
  cancelSignIn: { request: Record<string, never>; result: null };
  signOut: { request: { id: string }; result: { revocationConfirmed: boolean } };
  /** Empties the log and removes the last command; `passed` forgets the senders whose mail passed too, so that a later AI verdict can block them. */
  clearLog: { request: { passed?: boolean }; result: null };
  exportData: { request: Record<string, never>; result: ExportResult };
  importData: { request: { file: unknown; mode: ImportMode }; result: ImportReply };
  /** Takes the last merge back: removes what it added and puts back what it moved, exactly. */
  undoImport: { request: { id: string }; result: { removed: number; restored: number; changedSince: number } };
  /** Forgets what is kept for taking the last merge back. */
  forgetImport: { request: Record<string, never>; result: null };
  /** Dismisses the notice of the accounts that joined the mail AI services get. They are not announced again. */
  clearJoinedAi: { request: Record<string, never>; result: null };
  /**
   * `unconfirmed`: the ChatGPT services whose end of session OpenAI did not confirm. `kept`: the optional permissions
   * Thunderbird still grants after they were given back, or null when that could not be read. `signInsEnded`: a ChatGPT
   * sign-in was ended, whose login on OpenAI's own page stays in Thunderbird. Everything here is deleted all the same.
   */
  resetData: { request: Record<string, never>; result: { unconfirmed: string[]; kept: string[] | null; signInsEnded: boolean } };
  /**
   * The selection of a tab, and for a single message the sender the commands would act on. Without `confirm`, the
   * preview of Block and Trust: `count` is the whole selection and `ids` are its messages. With `confirm`, the
   * selection is about to be confirmed for the AI test: `count` goes up to one more than the limit of a scoring run,
   * `token` is good for exactly these messages, once, and `withoutAi` counts the messages in accounts kept away from
   * AI services, which the test does not send. `destinations` names the services the test would send the mail to, in
   * the order they are tried, `local` for one at a loopback address, and `host` the host of its address with the port
   * when the address names one ("" for a local one); the token binds them, so that a service added or changed since
   * gets nothing. Empty without `confirm`. `ready`: one of them would be asked now, none is paused or held. False
   * without `confirm`.
   */
  selection: {
    request: { tabId: number; confirm?: boolean };
    result: { count: number; limit: number; sender: SenderInfo | null; token: string | null; ids: number[]; withoutAi: number; destinations: { name: string; local: boolean; host: string }[]; ready: boolean };
  };
  /**
   * Runs one of the four shortcut commands on the selection of a tab. The lines say what was done. With `ids`, the
   * messages the popup showed: a selection that changed since is refused ("selection-changed") and nothing is done.
   * `anyway`: "Block anyway", which lists a sender whose From the receiving server failed (see applyCommand).
   */
  runCommand: { request: { command: CommandName; tabId: number; ids?: number[]; anyway?: boolean }; result: CommandRecord };
  /** The last command made by hand that can still be taken back, from the popup, a shortcut or the context menu. */
  lastCommand: { request: Record<string, never>; result: { command: CommandRecord | null } };
  /** Takes that command back: the lists exactly as they were, and the messages to where they were. */
  undoCommand: { request: { id: string }; result: { lines: string[]; failed: boolean } };
  /** Forgets that command without taking it back. */
  dismissCommand: { request: { id: string }; result: null };
  /**
   * Opens the message of a log entry in a tab: the copy with the entry's identity. Not found when it was deleted, or
   * moved out of the account; ambiguous when an entry without that identity matches copies that differ.
   */
  showMessage: {
    request: { accountId: string; messageId: string; copy?: string; also?: string; folder?: FolderRef };
    result: { found: boolean; ambiguous?: boolean };
  };
  /**
   * Opens a draft, in a compose window, of the message for the people who run the mail of the sender of a log entry:
   * what the receiving server found about a message of a sender on the white list (see core/senderReport.ts). Nothing
   * is sent: the user sends the draft. Only for an entry that offers it.
   */
  senderReport: { request: { entry: LogEntry }; result: null };
  /** While stored data is not valid: sets one stored setting back to its default. Only settings named in the status. */
  repairSetting: { request: { name: string }; result: null };
  /** Scores the messages the token of `selection` was given for, only while the tab still has them selected. */
  scoreSelected: { request: { tabId: number; token: string }; result: TestScoreSummary & { selected: number } };
  /** Asks the settings page, open or about to open, to show a pane, and in the log one entry. */
  showInSettings: { request: SettingsTarget; result: null };
  /** What the settings page was asked to show, once. */
  takeSettingsTarget: { request: Record<string, never>; result: { target: SettingsTarget | null } };
  welcomeShown: { request: Record<string, never>; result: null };
}

/** What an import did. `undoId` is set for a merge that can be taken back. */
export type ImportReply = Omit<ImportReport, "undo"> & {
  /** How many skipped items there are beyond those `skipped` names (see SKIPPED_SHOWN). */
  skippedMore: number;
  undoId: string | null;
  /** AI services that were imported switched off, because protection is on and the sent mail was not scanned yet. */
  servicesOff: number;
  /** The replaced ChatGPT services whose end of session OpenAI did not confirm. Their sign-ins are gone here all the same. */
  unconfirmed: string[];
  /** A replaced ChatGPT sign-in was ended, whose login on OpenAI's own page stays in Thunderbird. */
  signInsEnded: boolean;
  /** The file would have started moving mail without an AI verdict, and that was not taken over, for the same reason. */
  noVerdictKept: boolean;
};

export type RequestName = keyof Requests;

export interface Envelope<Name extends RequestName = RequestName> {
  blockSpam: Name;
  args: Requests[Name]["request"];
}

/** A failed request carries the background's message and, for mistakes a user can make, a code the pages translate. */
export type Reply<Result> = { ok: true; result: Result } | { ok: false; error: string; code?: string };

/** What the popup wants to see in the settings page: a pane, and in the log one entry (see logEntryKey). */
export interface SettingsTarget {
  pane: string;
  logKey: string | null;
}

/** What the background tells open pages without being asked. */
export interface PageEvent {
  blockSpamEvent: "show";
  target: SettingsTarget;
}

export function isPageEvent(message: unknown): message is PageEvent {
  const target = (message as PageEvent | null)?.target;
  return (
    typeof message === "object" &&
    message !== null &&
    (message as PageEvent).blockSpamEvent === "show" &&
    typeof target === "object" &&
    target !== null &&
    typeof target.pane === "string" &&
    (target.logKey === null || typeof target.logKey === "string")
  );
}

/** A request the background refused. */
export class RequestError extends Error {
  /** Set for mistakes a user can make, see ValidationError. Otherwise empty. */
  readonly code: string;

  constructor(message: string, code = "") {
    super(message);
    this.name = "RequestError";
    this.code = code;
  }
}

interface SignInStatus {
  /** The authorization address of the attempt in progress, or null. */
  url: string | null;
  /** Why the last attempt failed, or "". */
  error: string;
  /** The redirect could be captured automatically (the webRequest permission is present). */
  capture: boolean;
  /** The service the attempt signs in again, or null when it adds a new one. */
  accessPointId: string | null;
}

export interface Status {
  /** Set when stored data failed validation. Protection is off and nothing is written. */
  fatal: string | null;
  /**
   * With invalid stored data: the settings whose stored value is not valid, when they
   * are all that is wrong and each can be set back to its default. Null otherwise.
   */
  repair: string[] | null;
  /**
   * The scan of this session, while the background page lives, with its start date (null for none), the accounts
   * with a Sent folder that gave it no message, which do not count as scanned, and those folders (see RunningScan.empty).
   */
  scan: (ScanProgress & { from: number | null; empty: string[]; emptyFolders: FolderRef[] }) | null;
  /** The start date of the last complete scan of the sent mail: mail sent before it was not read. Null for none. */
  scanFrom: number | null;
  /**
   * Complete scans of the sent mail, in any session, read every protected account, so that the people the user
   * writes to are on the white list (scanCovers in the background). Remembered in storage. Contacts learned in other
   * ways never count.
   */
  scanComplete: boolean;
  signIn: SignInStatus;
  /** A test of selected messages is running. */
  scoring: boolean;
  /** Until when automatic scoring is paused because the most messages an hour or in 24 hours were sent, or null. */
  scoringPausedUntil: number | null;
  /** Which ceiling paused it, or null. */
  scoringLimit: ScoringLimit | null;
  /** Forwarded mail of the last days whose original sender was not found and that went to AI services, per forwarding mailbox. */
  unresolvedForwards: UnresolvedForwards[];
  /** The monitored and the Sent folders the last check could not read, with when they were last read. */
  unreadFolders: readonly UnreadFolder[];
  /** The exclusions made on another computer that the last look could not read (the problem `exclusions-unread`). */
  exclusionsUnread: readonly UnreadExclusions[];
  /** Senders whose mail passed are remembered, also while the log is empty (see PassedIndex). */
  passedKnown: boolean;
  /** Mail goes to AI services on consent given before Thunderbird asked for it, and Thunderbird can record it now (the problem `consent-carried`). */
  consentCarried: boolean;
  /**
   * The accounts, by id, that joined the mail AI services get (they waited for the scan of their own sent mail and are
   * protected now), until the user dismisses their notice.
   */
  joinedAi: string[];
  /** The names of the other two add-ons of the owner that are installed: while one is, new mail is locked for it (see tb/lock.ts). */
  others: string[];
  /** "Switch protection on" that waits for the scan: whether one is waiting, and what the last one came to until the user has seen it. */
  wish: {
    waiting: boolean;
    outcome: WishOutcome | null;
    /** The AI services that are switched on when the scan has finished. */
    services: string[];
    /** What became of the services that waited, until the user has seen it. */
    servicesOutcome: ServicesOutcome | null;
    /** The choice for mail without an AI verdict that takes effect when the scan has finished. */
    noVerdict: MovingAction | null;
    /** What became of the choice that waited, until the user has seen it. */
    noVerdictOutcome: NoVerdictOutcome | null;
  };
}

/** Sends a request to the background and returns its result. Rejects with the background's error message. */
export async function send<Name extends RequestName>(
  name: Name,
  args: Requests[Name]["request"],
): Promise<Requests[Name]["result"]> {
  const envelope: Envelope<Name> = { blockSpam: name, args };
  const reply = (await browser.runtime.sendMessage(envelope)) as Reply<Requests[Name]["result"]> | undefined;
  if (reply === undefined) {
    throw new Error("The background page did not answer.");
  }
  if (!reply.ok) {
    throw new RequestError(reply.error, reply.code ?? "");
  }
  return reply.result;
}

