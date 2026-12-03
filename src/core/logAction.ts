// Undoing a logged decision where it is seen: trust or block the sender of one log entry.

import { parseSender, smartTarget } from "./address";
import { neverBlockedDomains } from "./commands";
import { entryKey, keyOf, matchSender, senderEntries } from "./lists";
import type { EntryMap } from "./lists";
import { REASONS } from "./reasons";
import { ValidationError } from "./settings";
import type { AppState } from "./state";
import type { Entry, ListName, LogEntry, Scope, Sender, Target } from "./types";

/** "spam": only the message goes to Junk, "inbox": only the message goes back to the Inbox; nothing changes on the lists. */
const LOG_ACTIONS = ["trust", "block", "spam", "inbox"] as const;
export type LogAction = (typeof LOG_ACTIONS)[number];

export function isLogAction(value: unknown): value is LogAction {
  return typeof value === "string" && (LOG_ACTIONS as readonly string[]).includes(value);
}

/** What a Log entry says of its decision, as far as the actions of its row go by it. */
interface Decided {
  reason?: string;
  decided?: string;
}

/**
 * The reason of the decision an entry logs: the one it was made for, also when a move that did not happen replaced
 * it in `reason` (see LogEntry.decided). The kinds of rows below are told by it, so that a row whose message only
 * moves never lists anybody because the account has no Spam folder or the move failed.
 */
export function decisionOf(entry: Decided): string | undefined {
  return entry.decided ?? entry.reason;
}

/**
 * A decision about a message whose From the receiving server itself failed although the white list holds its sender:
 * left without a verdict (REASONS.senderFailed), passed by an AI service (senderFailedPassed) or called spam by one
 * (senderFailedSpam). The detail of such an entry is what the server found.
 */
export function serverFailedSender(entry: Decided): boolean {
  const reason = decisionOf(entry);
  return reason === REASONS.senderFailed || reason === REASONS.senderFailedPassed || reason === REASONS.senderFailedSpam;
}

/**
 * A decision about a message of a sender on the white list whose receiving server's word about the sender cannot be
 * read (a redirect whose first pass is not there to read, owner decision of 2026-12-02, or the server's own header
 * that cannot be read as it wrote it): left without a verdict (REASONS.senderUnchecked), passed by an AI service
 * (senderUncheckedPassed) or called spam by one (senderUncheckedSpam). The detail of such an entry is the server's
 * verdict on the chain that carries its first pass, and empty for a header that cannot be read.
 */
export function uncheckedSender(entry: Decided): boolean {
  const reason = decisionOf(entry);
  return reason === REASONS.senderUnchecked || reason === REASONS.senderUncheckedPassed || reason === REASONS.senderUncheckedSpam;
}

/**
 * A decision about a message of a sender on the white list that a check kept from being trusted: the receiving
 * server's own word failed it (see serverFailedSender) or says nothing of it (see uncheckedSender), or a check that is
 * not the server's own word failed it (REASONS.senderFailedUnsure). Its Log row never lists anybody: the sender is one
 * the user writes to.
 */
export function failedTrustedSender(entry: Decided): boolean {
  return serverFailedSender(entry) || uncheckedSender(entry) || decisionOf(entry) === REASONS.senderFailedUnsure;
}

/**
 * A decision that sent a message to Spam because its From names several authors (REASONS.severalAuthorsSpam, owner
 * decision of 2026-12-02). Its Log row only moves the message, back to the Inbox or, when the decision moved nothing,
 * to Spam: whom the message is from is not known, so nobody is trusted or blocked from it.
 */
export function severalAuthorsSpam(entry: Decided): boolean {
  return decisionOf(entry) === REASONS.severalAuthorsSpam;
}

/**
 * A decision whose Log row only moves the message and never lists anybody: the server failed the From of a sender on
 * the white list (see failedTrustedSender), or the headers of such a message could not be read, so that it is not
 * known to be the sender's either. Block does the same.
 */
function onlyMovesMessage(entry: Decided & { outcome: LogEntry["outcome"]; unread?: boolean }): boolean {
  return failedTrustedSender(entry) || (entry.unread === true && entry.outcome === "trusted");
}

/**
 * The action that undoes a logged decision, or null when the entry offers none: a
 * test score decides nothing, and without a sender, or without both a Message-ID and the identity of its copy, there
 * is nothing to act on (entries logged by older versions have neither). A message without a usable Message-ID (none,
 * or one too long for the Log to keep) is found by the identity of its copy where the decision left it.
 *
 * A decision against the sender (the message was moved, or would have been in
 * observation mode) is undone by trusting, every other decision by blocking. A message whose From the receiving
 * server failed although its sender is on the white list is only moved: to Junk when the decision left it in place,
 * since blocking would put the real sender, whom the user writes to, on the black list, and back to the Inbox when an
 * AI verdict moved it, since its sender is trusted already. A message whose From the server failed while its sender
 * is on no white list (LogEntry.forged) is only moved to Junk too: its row offers "Block anyway" as the second action
 * (see secondAction).
 */
export function fittingAction(entry: Pick<LogEntry, "outcome" | "action" | "test" | "sender" | "messageId"> & Decided & { copy?: string; forged?: boolean; observed?: boolean; unread?: boolean; recovered?: boolean }): LogAction | null {
  if (entry.test || entry.sender === "" || (entry.messageId === "" && entry.copy === undefined) || entry.outcome === "error") {
    return null;
  }
  const decided = decisionOf(entry);
  if ((decided === REASONS.senderFailedSpam || decided === REASONS.senderUncheckedSpam) && (entry.action === "junk" || entry.action === "screening") && entry.observed !== true) {
    // An AI verdict moved a message whose From the server failed although the white list holds its sender: it goes
    // back to the Inbox, and the lists stay as they are.
    return "inbox";
  }
  if (severalAuthorsSpam(entry)) {
    // A From of several authors: the message goes back to the Inbox when the decision moved it, and to Spam when it
    // moved nothing (observation mode, no folder to move to, a move that failed). The lists stay as they are.
    return (entry.action === "junk" || entry.action === "screening") && entry.observed !== true ? "inbox" : "spam";
  }
  if (onlyMovesMessage(entry)) {
    return "spam";
  }
  // The account's server said the From was forged: the message goes back to the Inbox, and nobody is trusted for it.
  // A decision that moved nothing (observed, or left in place) is undone as any other.
  if (entry.forged === true && entry.outcome === "spam" && (entry.action === "junk" || entry.action === "screening") && entry.observed !== true) {
    return "inbox";
  }
  if (entry.outcome === "spam" || entry.outcome === "blocked") {
    return "trust";
  }
  if (entry.outcome === "no-verdict" && (entry.action === "junk" || entry.action === "screening")) {
    return "trust";
  }
  // The server said the From was forged: the message goes to Junk, and nobody is blocked for it. So it does when the
  // sender is only an address found in a From that holds no plain address (LogEntry.recovered): blocking what such a
  // From shows could put somebody else on the black list, in place of a white list entry too.
  return entry.forged === true || entry.recovered === true ? "spam" : "block";
}

/**
 * A second action a row offers, next to the fitting one: a sender whose mail passed the AI service is not
 * remembered, so each of its messages is sent again. Trusting it keeps its mail on this computer. Null otherwise.
 */
export function secondAction(entry: Parameters<typeof fittingAction>[0]): LogAction | null {
  const fitting = fittingAction(entry);
  if (failedTrustedSender(entry) || severalAuthorsSpam(entry)) {
    // The sender is on the white list already, and is never blocked from such a row. Nor is anybody listed from the
    // row of a From of several authors.
    return null;
  }
  if (fitting === "inbox") {
    // Trusting the sender of a forged message stays possible, quietly: it also keeps forged mail from it out of Spam.
    return "trust";
  }
  if (fitting === "spam" && entry.forged === true && entry.recovered !== true && !onlyMovesMessage(entry)) {
    // "Block anyway": blocking the sender of a forged message stays possible, quietly, and says what it costs. Never
    // for a sender that is only an address found in a From without a plain address.
    return "block";
  }
  // A reply to the user's own message (or one that may be, or one whose original message was not found) that was kept
  // from AI services is decided by the user, with Block or Trust, and so is one in a conversation with a trusted sender
  // and one of a sender the user may have written to, whose sent copy waits for the account's server.
  const keptReply =
    entry.reason === REASONS.replyToOwn ||
    entry.reason === REASONS.replyUnchecked ||
    entry.reason === REASONS.replyNotFound ||
    entry.reason === REASONS.replyInTrustedThread ||
    entry.reason === REASONS.sentCopyPending;
  return (entry.outcome === "passed" || keptReply) && fittingAction(entry) === "block" ? "trust" : null;
}

/**
 * Whether the action also moves the message. Trusting moves it back only when the
 * decision really moved it: an observed decision moved nothing. Blocking always
 * moves it to Junk.
 */
export function expectsMove(entry: Pick<LogEntry, "action" | "observed" | "test">, action: LogAction): boolean {
  if (entry.test) {
    return false;
  }
  return (action !== "trust" && action !== "inbox") || ((entry.action === "junk" || entry.action === "screening") && !entry.observed);
}

/**
 * What an action changes on the lists.
 * - add: an entry is added, and nothing else changes.
 * - move: the entry that decides the sender moves to the other list, with its kind, value and scope.
 * - remove: the black entry that decides the sender is removed, and the white entry behind it decides from then on.
 * - none: the lists already say what the action wants. Only the message may still move.
 * - message: the action changes nothing on the lists by design ("spam"): only the message moves.
 */
export type LogChange = "add" | "move" | "remove" | "none" | "message";

export interface LogOffer {
  action: LogAction;
  change: LogChange;
  list: ListName;
  /** The entry that is added, moved or removed, or for "none" the entry that already decides. */
  target: Target;
  scope: Scope;
  /** For "remove": the white entry that decides once the black one is gone. */
  behind: Entry | null;
  /** For "message": the headers of the message could not be read (LogEntry.unread), rather than failed by the server. */
  unread?: boolean;
  /** For "message": the server failed the From of a sender on no white list (LogEntry.forged), whom "Block anyway" lists. */
  forged?: boolean;
  /** For "message": the sender is one of the user's own addresses, which is never blocked. */
  own?: boolean;
  /** For "message": the sender is only an address found in a From that holds no plain address (LogEntry.recovered). */
  recovered?: boolean;
  /** For "message" back to the Inbox: the sender is on the white list already (see failedTrustedSender), and stays there. */
  trusted?: boolean;
  /** For "message": the From of the message names several authors (see severalAuthorsSpam). */
  several?: boolean;
}

/**
 * Whether a row offers this action: its fitting action or its second one. The background takes no other, so that a
 * row whose message only moves never lists anybody, whatever a page sends.
 */
export function offersAction(entry: Parameters<typeof fittingAction>[0], action: LogAction): boolean {
  return action === fittingAction(entry) || action === secondAction(entry);
}

/** The entry that decides the sender when the given entry is left out. */
function decidingWithout(entries: EntryMap, sender: Sender, accountId: string, without: Entry): Entry | null {
  const rest = senderEntries(entries, sender, accountId);
  rest.delete(keyOf(without));
  return matchSender(rest, sender, accountId);
}

/**
 * What an action of a log row would change, given the lists as they are now. A command never changes more than its
 * label says, so the action works on the entry that decided:
 * - Mail in the user's own name: Block and "spam" only move the message to Junk, and nothing else is offered.
 * - "spam" and "inbox" only move the message: the sender keeps whatever the lists say about it.
 * - The lists already say it (trust while a white entry decides, block while a black one does): nothing changes.
 * - trust while a black entry decides: that entry moves to the white list, as an address or as a domain, whichever it
 *   is. A block of one address is undone for that address, not by trusting its whole domain. When a white entry
 *   decides the sender once the black one is gone (a blocked address inside a trusted domain), the black entry is
 *   only removed.
 * - block while a white address entry decides: that entry moves to the black list.
 * - block while a white domain entry decides, or after a decision that trusted the sender: only the address is added
 *   to the black list. A blocked address stays blocked inside a trusted domain, and the domain keeps its trust.
 * - No entry decides (an observed AI verdict, a move without a verdict, a sender that passed): the smart target is
 *   added. A company goes on the list as a whole, an address at a public provider alone; a block never lists a domain
 *   of neverBlockedDomains as a whole, only the address.
 * Null when the entry has no sender to act on. `ownDomains`: neverBlockedDomains of `own`, for a caller that asks about
 * many rows of the same lists; read here otherwise.
 */
export function logOffer(
  state: { entries: EntryMap; publicDomains: ReadonlySet<string>; newEntryScope: (accountId: string) => Scope; own: ReadonlySet<string>; ownDomains?: ReadonlySet<string> },
  entry: Pick<LogEntry, "accountId" | "sender" | "outcome"> & Decided & { unread?: boolean; forged?: boolean; recovered?: boolean },
  action: LogAction,
): LogOffer | null {
  const sender = parseSender(entry.sender);
  if (sender === null) {
    return null;
  }
  if (state.own.has(sender.address)) {
    // Mail in the user's own name, forged or not: Block only moves the message to Junk, because the user's own
    // address is never put on the black list, and nothing else is offered.
    if (action === "inbox" && failedTrustedSender(entry)) {
      // A message in the user's own name that the server failed and an AI verdict moved: it goes back to the Inbox,
      // and nothing changes on the lists.
      return { action, change: "message", list: "white", target: { kind: "address", value: sender.address }, scope: state.newEntryScope(entry.accountId), behind: null, own: true, trusted: true };
    }
    return action === "block" || action === "spam"
      ? { action, change: "message", list: "black", target: { kind: "address", value: sender.address }, scope: state.newEntryScope(entry.accountId), behind: null, own: true }
      : null;
  }
  const list: ListName = action === "trust" || action === "inbox" ? "white" : "black";
  if (action === "spam" || action === "inbox") {
    // Only the message moves: the sender keeps whatever the lists say about it.
    const offer: LogOffer = { action, change: "message", list, target: { kind: "address", value: sender.address }, scope: state.newEntryScope(entry.accountId), behind: null };
    if (severalAuthorsSpam(entry)) {
      return { ...offer, several: true };
    }
    if (action === "spam" && entry.unread === true) {
      return { ...offer, unread: true };
    }
    if (action === "inbox" && failedTrustedSender(entry)) {
      return { ...offer, trusted: true };
    }
    if (action === "spam" && entry.recovered === true && !onlyMovesMessage(entry)) {
      return { ...offer, recovered: true };
    }
    return action === "spam" && entry.forged === true && !onlyMovesMessage(entry) ? { ...offer, forged: true } : offer;
  }
  const deciding = matchSender(state.entries, sender, entry.accountId);
  const of = (found: Entry): Target => ({ kind: found.kind, value: found.value });
  if (deciding !== null && deciding.list === list) {
    return { action, change: "none", list, target: of(deciding), scope: deciding.scope, behind: null };
  }
  if (deciding !== null && action === "trust") {
    const behind = decidingWithout(state.entries, sender, entry.accountId, deciding);
    return behind?.list === "white"
      ? { action, change: "remove", list, target: of(deciding), scope: deciding.scope, behind }
      : { action, change: "move", list, target: of(deciding), scope: deciding.scope, behind: null };
  }
  if (deciding !== null && deciding.kind === "address") {
    return { action, change: "move", list, target: of(deciding), scope: deciding.scope, behind: null };
  }
  const scope = state.newEntryScope(entry.accountId);
  if (action === "block" && (deciding !== null || entry.outcome === "trusted" || entry.outcome === "released")) {
    return { action, change: "add", list, target: { kind: "address", value: sender.address }, scope, behind: null };
  }
  const target = smartTarget(sender, state.publicDomains);
  if (action === "block" && target.kind === "domain") {
    // The domain of one of the user's own addresses is never put on the black list as a whole: only the address is.
    const own = state.ownDomains ?? neverBlockedDomains(state.own, state.publicDomains, state.entries);
    if (own.has(target.value)) {
      return { action, change: "add", list, target: { kind: "address", value: sender.address }, scope, behind: null };
    }
  }
  return { action, change: "add", list, target, scope, behind: null };
}

interface LogActionPlan extends LogOffer {
  /** How to take the list change back: keys to remove, and entries to put back exactly as they were. */
  undo: { remove: string[]; restore: Entry[] };
}

/**
 * Applies the list change of an action in memory; the caller stores the entries and
 * then moves the message. An entry that is added or moved has the source manual. What
 * changes is exactly what logOffer says, and Undo takes exactly that back.
 */
export function applyLogAction(
  state: AppState,
  entry: Pick<LogEntry, "accountId" | "sender" | "outcome"> & Decided & { unread?: boolean; recovered?: boolean },
  action: LogAction,
  ownAddresses: ReadonlySet<string>,
  now: number,
): LogActionPlan {
  if (
    (onlyMovesMessage(entry) && action !== "spam" && !(action === "inbox" && failedTrustedSender(entry))) ||
    (severalAuthorsSpam(entry) && action !== "spam" && action !== "inbox") ||
    (entry.recovered === true && action === "block")
  ) {
    // Such a row only moves the message, to Junk or, after an AI verdict about a sender on the white list, back to
    // the Inbox: nothing is listed for it, whatever is asked. So it is for a From of several authors. Nor does Block
    // ever list the address found in a From that holds no plain address.
    throw new ValidationError("action: this decision only moves its message");
  }
  const sender = parseSender(entry.sender);
  if (sender !== null && ownAddresses.has(sender.address) && action !== "block" && action !== "spam" && !(action === "inbox" && failedTrustedSender(entry))) {
    // Mail in the user's own name is only ever moved to Junk: nothing is trusted or moved back for it. The one
    // exception is a message the server failed and an AI verdict moved, which its row moves back.
    throw new ValidationError("entry.sender: one of the user's own addresses", "own-address");
  }
  const offer = logOffer(
    { entries: state.entries, publicDomains: state.publicDomains, newEntryScope: (accountId) => state.newEntryScope(accountId), own: ownAddresses },
    entry,
    action,
  );
  if (sender === null || offer === null) {
    throw new ValidationError("entry.sender: not an address", "no-sender");
  }
  const key = entryKey(offer.target.kind, offer.target.value, offer.scope);
  const previous = state.entries.get(key);
  const undo: LogActionPlan["undo"] = { remove: [], restore: [] };
  if (offer.change === "remove") {
    if (previous !== undefined) {
      undo.restore.push(previous);
      state.removeEntry(key);
      // The white entry behind it decides now: the sender's mail in a screening folder is released.
      state.whiteAdded = true;
    }
  } else if (offer.change !== "none" && offer.change !== "message") {
    state.addEntry({ list: offer.list, kind: offer.target.kind, value: offer.target.value, scope: offer.scope, source: "manual" }, now);
    if (previous === undefined) {
      undo.remove.push(key);
    } else {
      undo.restore.push(previous);
    }
  }
  return { ...offer, undo };
}
