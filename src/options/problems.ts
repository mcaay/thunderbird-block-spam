// What the settings page knows about problems and about the state of protection. Every
// pane and the category list read them from here, so that they cannot disagree.

import { actsOnUnknownSenders, findProblems, protectionState, unknownSenderEffects } from "../core/problems";
import type { AccountFacts, Problem, ProtectionState, UnknownSenderEffects } from "../core/problems";
import { hostGranted } from "./aiState";
import type { Model } from "./model";

/** Somebody but the user is on the white list. It tells an empty mailbox from one whose contacts came some other way, never whether the scan is done. */
export function learned(model: Model): boolean {
  return model.entries.some((entry) => entry.list === "white" && entry.source !== "identity");
}

/**
 * No scan of the sent mail has run to its end, so the people the user writes to still count as unknown senders.
 * Contacts learned in other ways (a message sent, the Sent folders watched, a trust by hand) never stand in for it.
 */
export function scanNeeded(model: Pick<Model, "status">): boolean {
  return !model.status.scanComplete;
}

/** What acts on unknown senders as the page is set up: an AI service that is switched on, and where mail without a verdict is moved. */
export function effectsOf(model: Model): UnknownSenderEffects {
  return model.settings === null ? { sent: false, moved: null } : unknownSenderEffects(model.settings, model.accessPoints);
}

/**
 * Before the scan, mail from existing contacts would be sent to an AI service, moved, or both: what would happen
 * to it. Null when nothing would, so that there is nothing to ask "scan first" about.
 */
export function beforeScan(model: Model): UnknownSenderEffects | null {
  const effects = effectsOf(model);
  return scanNeeded(model) && actsOnUnknownSenders(effects) ? effects : null;
}

/** The problems the Overview warns about, one per cause, also for the popup. None while stored data is invalid. */
export function problemsOf(
  model: Pick<Model, "settings" | "accessPoints" | "status"> & { accounts: readonly AccountFacts[] },
): Problem[] {
  if (model.settings === null) {
    return [];
  }
  return findProblems({
    settings: model.settings,
    accessPoints: model.accessPoints,
    accounts: model.accounts,
    scanNeeded: scanNeeded(model),
    hostGranted,
    now: Date.now(),
    scoringPausedUntil: model.status.scoringPausedUntil,
    scoringLimit: model.status.scoringLimit,
    unresolvedForwards: model.status.unresolvedForwards,
    consentCarried: model.status.consentCarried,
    unreadFolders: model.status.unreadFolders,
    exclusionsUnread: model.status.exclusionsUnread,
  });
}

/** The state of protection, the number of problems behind it, and whether observation mode is on, which moves nothing. */
export function stateOf(model: Model): { kind: ProtectionState; problems: number; observing: boolean } {
  const settings = model.settings;
  const problems = problemsOf(model).length;
  const kind = protectionState({
    invalid: model.status.fatal !== null || settings === null,
    accounts: model.accounts.length,
    protection: settings?.protection === true,
    observation: settings?.observation === true,
    problems,
    waiting: model.status.wish.waiting,
  });
  return { kind, problems, observing: settings?.observation === true };
}
