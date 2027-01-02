// Shared data types. Nothing in src/core imports a Thunderbird API.

export type ListName = "white" | "black";
export type EntryKind = "address" | "domain";
export type EntrySource = "identity" | "sent" | "scan" | "ai" | "manual";

/** "all", or the id of the account an entry is limited to. */
export type Scope = string;
export const SCOPE_ALL = "all";

export interface Entry {
  list: ListName;
  kind: EntryKind;
  /** Normalized address, or registrable domain. */
  value: string;
  scope: Scope;
  source: EntrySource;
  addedAt: number;
}

/** A parsed, normalized sender or recipient. */
export interface Sender {
  /** local@host, lowercased, host in ASCII. */
  address: string;
  /** The part after "@". */
  host: string;
  /** Registrable domain of the host, or the host itself when it has none. */
  domain: string;
}

export interface Target {
  kind: EntryKind;
  value: string;
}

/** A folder is identified by its account and path. Folder ids are only stable within a session. */
export interface FolderRef {
  accountId: string;
  path: string;
}

export type NewEntryScope = "shared" | "account";
export type NoVerdictAction = "leave" | "junk" | "screening";

/** What happens to a wrapped forward whose original sender cannot be found. */
export type ForwardUnresolved = "score" | "never";
/** The language of the add-on: Thunderbird's ("auto"), or one the user chose. */
export type LanguageChoice = "auto" | "en" | "pl";

export interface Settings {
  schemaVersion: number;
  installedAt: number;
  protection: boolean;
  /** When protection was last switched on. Null while it has never been on. */
  protectionOnAt: number | null;
  observation: boolean;
  newEntryScope: NewEntryScope;
  noVerdictAction: NoVerdictAction;
  /** Domain shortcuts use the smart target instead of always the registrable domain. */
  smart: boolean;
  /**
   * The check every 5 minutes. It is there for mail that another device handled first. Switched off, mail is
   * checked when it arrives and when Thunderbird starts.
   */
  periodicCheck: boolean;
  /** Mail that Block Spam moves to Junk is marked read, so that Junk does not count it as unread. */
  markJunkRead: boolean;
  /**
   * New mail carries the numbered lock until it is decided (see tb/lock.ts) also without AI Translator or AI Responder,
   * for add-ons of other people. While one of those two is installed, it does whatever this says.
   */
  lockNewMail: boolean;
  language: LanguageChoice;
  /** So many seconds every AI service is waited for, whichever it is and whatever its effort. Whole, from 5 to 180. */
  answerSeconds: number;
  cutoff: number;
  prompt: string;
  publicDomainsAdded: string[];
  publicDomainsRemoved: string[];
  forwardingMailboxes: string[];
  forwardLabels: string[];
  /**
   * A wrapped forward whose original sender cannot be found: "score" is scored like mail from an unknown sender,
   * "never" is never sent to an AI service and stays where it is.
   */
  forwardUnresolved: ForwardUnresolved;
  /**
   * The domains whose mail the user's own mail server keeps besides the domain of its name. A message that such a
   * server delivered to one mailbox and redirected to another carries what the server found about its sender only in
   * the result it sealed at the first pass, and it seals with the domain of the first mailbox: a seal of one of these
   * domains counts as the server's own (see firstPassResults in core/authResults.ts). Empty by default, also for
   * settings stored before it existed.
   */
  serverDomains: string[];
  /**
   * True: a reply from a sender on neither list to a message the user wrote is never sent to an AI service; it is
   * handled as mail without an AI verdict. True by default, also for settings stored before it existed.
   */
  neverSendReplies: boolean;
  /**
   * True: a reply from a sender on neither list whose original message is not found (sent from another device, its
   * Sent folder not loaded by Thunderbird) is not sent to an AI service either, at the cost that spam posing as a reply
   * then also stays. False by default, also for settings stored before it existed.
   */
  keepUnfoundReplies: boolean;
  /**
   * True: the address of a sender whose mail an AI service let pass, sent directly and verified by the account's own
   * server, joins the white list, so that its next messages stay on this computer. False by default, also for
   * settings stored before it existed.
   */
  trustPassedSenders: boolean;
  /**
   * False: an account that is added later and joins (see AppState.couldSend and knownAccounts) gets its switch with AI
   * services off (AccountSwitch.ai), so that it is protected with the lists only until the user asks AI services about
   * it. True by default, also for settings stored before it existed.
   */
  newAccountsAi: boolean;
  sentFoldersAdded: FolderRef[];
  sentFoldersRemoved: FolderRef[];
  monitoredFoldersAdded: FolderRef[];
  /**
   * The accounts whose protection the user switched by hand, at most one entry per account.
   * An account without an entry is protected, so a new account is protected from the start.
   */
  accountSwitches: AccountSwitch[];
  /** At most one screening folder per account. */
  screeningFolders: FolderRef[];
  /** The first-sign-in confirmation for ChatGPT plan use was shown. */
  chatgptWelcomeShown: boolean;
}

/** The protection of one account, switched by hand on the settings page. */
export interface AccountSwitch {
  accountId: string;
  /** False: the new mail of this account is never checked, sent to an AI service or moved. */
  on: boolean;
  /** When it was switched (epoch milliseconds). Mail that arrived before an account was switched on again is never handled. */
  at: number;
  /**
   * - waiting: switched off by Block Spam because no complete scan read the sent mail of this account (it, or a Sent
   *   folder of it, came after the scan, or an earlier version took a scan as complete without proof). A scan that
   *   reads it switches it on.
   * - skipped: the user protects it without that scan.
   */
  scan?: "waiting" | "skipped";
  /**
   * For an account that waits for the scan Block Spam started by itself after an update: the moment it was protected
   * since before. The scan that reads it switches it on with that moment, so that mail that arrived meanwhile is
   * handled then, after the scan.
   */
  since?: number;
  /**
   * False: AI services are never asked about the mail of this account. Its mail from unknown senders is mail without
   * an AI verdict, decided before anything of it is read; the lists still work. Missing means true.
   */
  ai?: boolean;
}

export type AccessPointType = "systemone" | "openai-decisions" | "openai-chat" | "anthropic" | "chatgpt" | "claude-code";

/**
 * The output cap of an OpenAI-compatible chat request: `max_completion_tokens` 16,000, `max_tokens` 16,000 or 8,192,
 * or none. The large ones have the room of the effort. See OUTPUT_CAPS in core/chain.ts.
 */
export type OutputCap = "completion-large" | "tokens-large" | "completion-16000" | "tokens-16000" | "tokens-8192" | "none";

/**
 * Why a service that needs attention is held: "tool" after an answer that asked to use a tool, "sample" after a
 * failure that the built-in sample got too, a failure of every message.
 */
export type HoldKind = "tool" | "sample";

/** Credentials of one ChatGPT plan sign-in. */
export interface ChatGptAuth {
  clientId: string;
  subject: string;
  email: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Epoch milliseconds, 0 when the server gave none. */
  earliestRefreshAt: number;
  scopes: string[];
  /**
   * The random id this service registered with, sent as ext_agent_host_id at each of its sign-ins. Missing for a
   * service registered before every service had its own: it used the profile's (`meta.hostId`).
   */
  hostId?: string;
}

export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface AccessPoint {
  id: string;
  type: AccessPointType;
  name: string;
  enabled: boolean;
  /** Full endpoint for decision models, base URL for chat types. Fixed for provider-bound types. */
  endpoint: string;
  model: string;
  /** Secret. Empty when the endpoint needs none. */
  apiKey: string;
  /** Secret. Only for the chatgpt type. */
  auth: ChatGptAuth | null;
  /** Skipped until this time (epoch milliseconds). 0 when not cooling down. */
  cooldownUntil: number;
  /**
   * Set after an auth failure that the built-in sample confirms (HTTP 401 or 403, no sign-in, no permission, consent
   * withdrawn, see ChainOptions.probe), after Sign out and for an imported service without its key. Skipped until the
   * user saves it, signs in again or a Test succeeds.
   */
  needsAttention: boolean;
  /**
   * Set with needsAttention when the service is held (see HoldKind), missing otherwise. Save in the editor clears
   * both kinds and the switch keeps both; a Test that passes clears a "sample" hold and keeps a "tool" hold.
   */
  hold?: HoldKind;
  /** Short description of the last failure, without secrets. */
  lastError: string;
  /**
   * The output cap an OpenAI-compatible chat service accepted with the built-in sample, learned by its Test and the
   * test right after Save and never with mail; cleared when its address or model is saved anew, and never exported.
   * Missing until then: a request to OpenAI's own API carries `max_completion_tokens` 16,000, any other none.
   */
  outputCap?: OutputCap;
  /** How much the model thinks, as the user chose it. Missing until then, see effortOf in ai/newest.ts. */
  effort?: Effort;
  /**
   * For a service set to the newest model of a family: the exact model that stands for it, when the list was last read,
   * and, until this model gave its first answer, the one that worked before it. Never exported.
   */
  newest?: { family: string; id: string; at: number; last?: string };
  /**
   * How many answers of the service in a row, to mail, were above the cutoff, while fewer than SPAM_STREAK (see
   * core/chain.ts): at that many the service is checked with the built-in sample that is not spam, and the count starts
   * again. Missing after an answer at or below the cutoff and after Save; never exported.
   */
  spamStreak?: number;
}

export type Outcome =
  | "trusted" // white list match
  | "blocked" // black list match
  | "spam" // AI score above the cutoff
  | "passed" // AI score at or below the cutoff
  | "no-verdict" // unknown sender, no AI verdict
  | "released" // moved back to the Inbox: its sender was whitelisted, or the message it answers turned up
  | "error"; // the message could not be judged

export type Action = "none" | "junk" | "screening" | "inbox";

/** Why the text of a scored message was not sent, see LogEntry.withoutText. */
export const TEXT_LEFT_OUT = ["large", "untold", "unread"] as const;
export type TextLeftOut = (typeof TEXT_LEFT_OUT)[number];

export interface LogEntry {
  time: number;
  accountId: string;
  account: string;
  /** Effective sender. Empty when it could not be determined. */
  sender: string;
  /** Forwarding mailbox of a wrapped forward, otherwise empty. */
  via: string;
  subject: string;
  outcome: Outcome;
  /** What was done, or would have been done in observation mode. */
  action: Action;
  score: number | null;
  accessPoint: string;
  /** The exact model that scored, as the request named it. Missing without a score, and in entries logged before it existed. */
  model?: string;
  /** Machine-readable reason code, see core/reasons.ts. */
  reason: string;
  /**
   * The reason of the decision, kept when a move that did not happen took its place in `reason` (no folder to move
   * to, the move failed). What a Log row offers goes by it (see decisionOf in core/logAction.ts), so that a row whose
   * message only moves still lists nobody when the move did not happen. Missing otherwise.
   */
  decided?: string;
  /**
   * Why a move failed, for a row whose detail is what a check found (a From of the white list that a check failed):
   * the detail stays the finding, which the Log shows as that and the message for the sender's IT is written from.
   * Every other row of a failed move keeps the error in its detail. Missing otherwise.
   */
  moveError?: string;
  /**
   * What another add-on kept the message away from AI services for, for a row whose reason and detail are what a check
   * found (a From of the white list that a check failed): the reason and the detail that any other row has by
   * themselves, see barredReason. Shown beside the finding. Nothing the row offers goes by it, and the message for the
   * sender's IT never holds it. Missing otherwise.
   */
  excluded?: { reason: string; detail: string };
  /**
   * The services that were given up after the waiting time before another one gave the score, by name, each with its
   * diagnostic, which holds the seconds. Missing when there was none; without a score the detail names every failure.
   */
  gaveUp?: { accessPoint: string; error: string }[];
  detail: string;
  observed: boolean;
  test: boolean;
  /**
   * Message-ID header of the message, without angle brackets. Empty when the message
   * has none, and for entries logged before this field existed: such entries offer no action.
   */
  messageId: string;
  /**
   * Identifies the exact copy that was decided: a hash of its Message-ID, author, date and size (its processed id).
   * The log's actions and "Show message" act only on a copy that has it. Missing in entries logged before it existed.
   */
  copy?: string;
  /** Its identity with the size Thunderbird counted once it had loaded the message, when the server had named another one. */
  also?: string;
  /** The folder the message was in when it was decided. Missing in entries logged before it existed. */
  folder?: FolderRef;
  /** Block Spam marked the message read when it moved it to Junk. Trust from the log marks it unread again. */
  markedRead?: boolean;
  /**
   * The account's server explicitly failed the From of the message (DMARC failed for its domain), whatever the
   * outcome: the message was forged. A spam verdict's Log row moves it back without listing anybody, and the Log's
   * Block says that it lists the sender all the same. Missing otherwise.
   */
  forged?: boolean;
  /**
   * The headers of a message from a sender on the white list could not be read, so whether its From was forged is
   * not known: its Log row only moves the message, as Block does, and never lists anybody. Missing otherwise.
   */
  unread?: boolean;
  /**
   * The sender is only an address found in a From that holds no plain address (see EffectiveSender.recovered): it
   * tells what the From shows, not who sent the message. Block in its Log row only moves the message and never lists
   * or replaces an entry. Missing otherwise.
   */
  recovered?: boolean;
  /**
   * The message was scored on its headers alone, and why its text was not sent: it is larger than 5 MB (`large`), its
   * headers name different types (`untold`), or Thunderbird did not give it (`unread`). Missing otherwise.
   */
  withoutText?: TextLeftOut;
  /**
   * A real decision that passed a direct sender (the From itself, one author, no wrapped forward, no relay service, not
   * carried for others) whose message the account's server verified, with its text read and not forged, outside
   * observation mode: the only kind of pass that counts as the first one when senders whose mail passed are trusted
   * (see trustOnPass). Missing otherwise.
   */
  verifiedPass?: boolean;
  /**
   * The AI services a request with the mail went to, in order, also those that failed before another answered. Those
   * in `unanswered` may not have got it.
   */
  sentTo?: string[];
  /**
   * The ids of the services in sentTo, in the same order, so that two services of one name stay apart. Missing
   * exactly when sentTo is.
   */
  sentToIds?: string[];
  /**
   * The ids of the services in sentTo whose request got no HTTP answer (a network error, a timeout): the Log says that
   * their delivery is not confirmed, not that the mail was sent to them. Missing when every one answered.
   */
  unanswered?: string[];
}

/** Message metadata supplied by the mail layer. */
export interface MessageInfo {
  /** Session-local message id. */
  id: number;
  accountId: string;
  folder: FolderRef | null;
  /** Message-ID header, without angle brackets. May be empty. */
  headerMessageId: string;
  /** Raw From header value. */
  author: string;
  recipients: string[];
  ccList: string[];
  bccList: string[];
  subject: string;
  /** Epoch milliseconds, 0 when unknown. */
  date: number;
  size: number;
  read: boolean;
  /** Thunderbird marks it as new: it came since the user last looked into the folder. */
  fresh?: boolean;
  /**
   * True when the message is in a folder of the user's own outgoing mail (Sent, Drafts, Templates or Outbox), by the
   * special use of the folder it is in, also when a unified view shows it. Missing otherwise.
   */
  outgoing?: true;
}

export interface AccountInfo {
  id: string;
  name: string;
  /** Address of the default identity, normalized. Null when the account has no identity. */
  email: string | null;
}

export interface Identity {
  accountId: string;
  email: string;
}
