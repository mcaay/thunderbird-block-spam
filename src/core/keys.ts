// Storage keys. Kept free of other imports so that small pages can read storage
// without pulling in the rest of the core.

export const KEY_SETTINGS = "settings";
export const KEY_ENTRIES = "entries";
export const KEY_ACCESS_POINTS = "accessPoints";
export const KEY_META = "meta";
export const KEY_LOG_META = "logMeta";
/** The last block or trust command made by hand, with what is needed to take it back. */
export const KEY_LAST_COMMAND = "lastCommand";
/** The AI services the user was already told about that they need attention. */
export const KEY_ATTENTION_NOTIFIED = "attentionNotified";
/** "Switch protection on" that waits for the scan of the sent mail, and what became of it. See core/protectionWish. */
export const KEY_PROTECTION_WISH = "protectionWish";
/** The last merge of an import, with what is needed to take it back. */
export const KEY_LAST_IMPORT = "lastImport";
/** A ChatGPT sign-in that is being completed, with its PKCE verifier. */
export const KEY_PENDING_SIGN_IN = "pendingSignIn";
/** True when the services were agreed to in the add-on before Thunderbird asked for the permissions to send mail. Set once. */
export const KEY_CONSENT_BEFORE_PROMPT = "consentBeforePrompt";
/** The exact destinations of AI services (scheme, host, port and path) the user agreed to in the consent dialog. */
export const KEY_APPROVED_DESTINATIONS = "approvedDestinations";

/** The destinations stored under KEY_APPROVED_DESTINATIONS, read leniently: what is not a string is left out, and a missing list approves none. */
export function approvedDestinations(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
}
/** Per account, when a watch last read every Sent folder of it. See AppState.sentWatched. */
export const KEY_SENT_WATCHED = "sentWatched";
/** When messages were sent for scoring in the last hour, see ScoringCeiling. */
export const KEY_SCORING_LEDGER = "scoringLedger";
/** The senders whose mail passed, as digests, see PassedIndex. */
export const KEY_PASSED = "passedSenders";
/** The Sent copies that wait for the server of their account, see PendingSentCopies. */
export const KEY_PENDING_SENT = "pendingSentCopies";
/** The senders whose passed mail counts as the first pass for trusting them, as digests, see AppState.trustPasses. */
export const KEY_TRUST_PASSES = "trustPasses";
/** The requests whose message is not logged yet, see PendingDispatches. */
export const KEY_PENDING_DISPATCHES = "pendingDispatches";
/** The tries and waits of messages that are not decided yet, by the identity of the message, see MessageTries. */
export const KEY_TRIES = "messageTries";
/** The replies that were moved away before the message they answer was found, see MovedReplies. */
export const KEY_MOVED_REPLIES = "movedReplies";
/**
 * Where a version before 2026-12-01 kept the server it learned for each account. Nothing is stored there any more:
 * the key is only removed from storage at the start (see AppState.load).
 */
export const KEY_AUTHSERV = "authservIds";
/**
 * True once the records of consent (KEY_APPROVED_DESTINATIONS, KEY_CONSENT_BEFORE_PROMPT) were made for the services of
 * a profile stored by version 1.0.5: from then on a missing record approves nothing.
 */
export const KEY_CONSENT_RECORDED = "consentRecorded";
/**
 * The ChatGPT sessions that signing out or removing a service ended here and OpenAI did not confirm as ended yet, with
 * their refresh tokens. Private: never exported, never in the raw data, and removed by Reset after it tried them.
 */
export const KEY_PENDING_REVOCATIONS = "pendingRevocations";
/** The ids of the other two add-ons of the owner that were installed when Block Spam last looked, see tb/others.ts. */
export const KEY_OTHERS = "others";
/** Who was excluded on other computers with an add-on that is not installed here, as last read, see tb/elsewhere.ts. */
export const KEY_ELSEWHERE = "excludedElsewhere";
export const PREFIX_PROCESSED_IN = "processed:in:";
export const PREFIX_PROCESSED_SENT = "processed:sent:";
export const PREFIX_LOG = "log:";

export interface LogMeta {
  /** Index of the oldest chunk. */
  first: number;
  /** Index of the newest chunk. */
  last: number;
}

export const EMPTY_LOG_META: LogMeta = { first: 0, last: 0 };

export function logChunkKey(index: number): string {
  return `${PREFIX_LOG}${index}`;
}

/**
 * Names one entry of the log, so that the popup can ask the settings page to show it.
 * Entries have no number of their own; the moment, the message and the kind of entry
 * tell them apart.
 */
export function logEntryKey(entry: {
  time: number;
  accountId: string;
  sender: string;
  outcome: string;
  test: boolean;
  messageId?: string;
}): string {
  return [entry.time, entry.accountId, entry.messageId ?? "", entry.sender, entry.outcome, entry.test ? "test" : ""].join("|");
}
