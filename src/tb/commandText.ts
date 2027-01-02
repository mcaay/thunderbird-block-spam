// What a block or trust command says: the lines that report what it did, and the sentence
// that says beforehand what it would do. Both name exactly what changes on the lists, so
// that nothing changes that is not said.

import type { CommandName } from "../core/commandNames";
import type { UndoneEntry } from "../core/commands";
import type { CommandOutcome, CommandPreview, CommandUndoOutcome } from "../core/engine";
import { REASONS } from "../core/reasons";
import { t, tCode } from "./i18n";

const NOTIFICATION_TARGETS = 5;

function listed(values: readonly string[]): string {
  const shown = values.slice(0, NOTIFICATION_TARGETS).join(", ");
  return values.length > NOTIFICATION_TARGETS ? t("notifyMore", shown, values.length - NOTIFICATION_TARGETS) : shown;
}

/** What a command did, one fact per line. */
export function commandLines(outcome: CommandOutcome): string[] {
  const { plan } = outcome;
  const lines: string[] = [];
  const movedIds = new Set(outcome.movedIds);
  /** The messages that were moved without listing their sender, for this reason and, with `value`, for this sender. */
  const unlisted = (kind: CommandOutcome["plan"]["unlisted"][number]["kind"], value?: string) => plan.unlisted.filter((item) => item.kind === kind && (value === undefined || item.value === value));
  const movedOf = (items: readonly { messageId: number }[]): number => items.filter((item) => movedIds.has(item.messageId)).length;
  /** A line says "it was moved to Spam" only when every message it speaks for was moved now. */
  const allMoved = (kind: "failed" | "unread" | "forged", value: string): boolean => {
    const items = unlisted(kind, value);
    return items.length > 0 && movedOf(items) === items.length;
  };
  if (plan.targets.length > 0) {
    lines.push(
      t(
        plan.list === "black" ? "notifyBlocked" : "notifyTrusted",
        listed(plan.targets.map((target) => target.value)),
      ),
    );
  }
  if (plan.lifted.length > 0) {
    // Entries of the other list that would still have decided a sender were removed: the line names them.
    lines.push(
      t(
        plan.list === "black" ? "notifyLiftedWhite" : "notifyLiftedBlack",
        listed(plan.lifted.map((entry) => entry.value)),
      ),
    );
  }
  for (const item of plan.ownDomain) {
    lines.push(t("notifyOwnDomain", item.domain, item.address));
  }
  for (const address of plan.failedSenders) {
    lines.push(t(allMoved("failed", address) ? "notifyFailedSender" : "notifyFailedSenderKept", address));
  }
  // Not listed, because the server says the message was not sent by them: "Block anyway" lists them.
  for (const spared of plan.forgedSpared ?? []) {
    lines.push(t(allMoved("forged", spared.value) ? "notifyForgedMoved" : "notifyForgedKept", spared.value));
  }
  // Listed with "Block anyway" although the server says the message was not sent by them: their real mail goes to Spam too.
  for (const value of plan.forgedTargets ?? []) {
    lines.push(t("notifyForgedBlocked", value));
  }
  for (const address of plan.unreadSenders) {
    lines.push(t(allMoved("unread", address) ? "notifyUnreadSender" : "notifyUnreadSenderKept", address));
  }
  if (plan.unknownSenders > 0) {
    lines.push(t("notifyUnknownSender", plan.unknownSenders));
  }
  // A From without a plain address: Block moved the message and listed nobody.
  if ((plan.recoveredSenders ?? 0) > 0) {
    lines.push(t("notifyRecoveredSender", plan.recoveredSenders));
  }
  // When every message it moved is one of the user's own, the line about them below says it alone. So does the line of a
  // sender the server says did not send its message, "it was moved to Spam", when each such line stands for one message.
  // Counted by what was moved, never by what was to be moved: a move can fail.
  const movedOwn = movedOf(unlisted("own"));
  const movedForged = movedOf(unlisted("forged"));
  const forgedSaid = (plan.forgedSpared ?? []).filter((spared) => allMoved("forged", spared.value)).length === movedForged ? movedForged : 0;
  if (outcome.moved > movedOwn + forgedSaid) {
    lines.push(t(plan.list === "black" ? "notifyMovedToJunk" : "notifyMovedToInbox", outcome.moved));
  }
  if (movedOwn > 0) {
    // Moved, and nobody listed: the user's own address is never blocked.
    lines.push(t("notifyOwnMoved", movedOwn));
  }
  if (plan.ignoredOwn > 0) {
    lines.push(t("notifyOwnIgnored", plan.ignoredOwn));
  }
  const failure = outcome.failures[0];
  if (failure !== undefined) {
    const text = failure === REASONS.noJunkFolder ? tCode("reason", failure) : failure === "no-inbox-folder" ? t("notifyNoInbox") : failure;
    lines.push(t("notifyMoveFailed", text));
  }
  if (lines.length === 0) {
    lines.push(t("notifyNothingChanged"));
  }
  return lines;
}

/**
 * What a command would do, in sentences, as the tooltip of its button: the entry it puts on its list, the entries
 * of the other list it removes because they would still decide the sender, and where the message goes.
 */
export function commandTitle(command: CommandName, preview: CommandPreview | undefined): string {
  if (preview === undefined) {
    return "";
  }
  const block = command.startsWith("block");
  const parts: string[] = [];
  if (preview.change !== "none") {
    parts.push(t(block ? "tipBlock" : "tipTrust", preview.target.value));
  }
  if (preview.lifted.length > 0) {
    parts.push(
      t(
        block ? "tipLiftWhite" : "tipLiftBlack",
        preview.lifted.map((entry) => entry.value).join(", "),
      ),
    );
  }
  if (preview.moves) {
    parts.push(t(block ? "tipMoveJunk" : "tipMoveInbox"));
  }
  if (preview.kept !== null) {
    // The entry that decides the sender now is not changed: the sentence says so, so that the next sender it decides is no surprise.
    parts.push(t(preview.kept.list === "black" ? "tipKeptBlack" : "tipKeptWhite", preview.kept.value));
  }
  if (block && preview.forged === true && preview.change !== "none") {
    // The server says the message was not sent by its sender, whom "Block anyway" lists all the same.
    parts.push(t("tipForgedBlock", preview.target.value));
  }
  return parts.join(" ");
}

/**
 * What a block command does with a message whose From the account's server failed while its sender is on no white
 * list (CommandPreview.forged), as the tooltip of its button: it only moves the message, when it is not in Spam
 * already, and lists nobody. The tooltip of "Block anyway", which lists the sender, is commandTitle.
 */
export function forgedBlockTitle(preview: CommandPreview): string {
  return preview.moves ? t("logTitle_move_junk_forged", preview.target.value) : t("notifyForgedKept", preview.target.value);
}

/**
 * What is said once a command was taken back, one fact per line, in the sentences of the log: which list the entry
 * is on again (or that it is on neither), and where the message is. Several entries are counted. Entries changed
 * since the command were left as they are, and messages found more than once were not moved: the lines say so.
 */
export function undoneLines(entries: readonly UndoneEntry[], outcome: CommandUndoOutcome): string[] {
  const lines: string[] = [];
  const [entry] = entries;
  if (entries.length === 1 && entry !== undefined) {
    lines.push(tCode("logUndone", entry.list === null ? "neither-again" : entry.list === "black" ? "black-again" : "white-again", entry.value));
  } else if (entries.length > 1) {
    // The lists are as they were before only when nothing was kept.
    lines.push(t(outcome.kept.length > 0 ? "commandUndoneSome" : "commandUndoneMany", entries.length));
  }
  if (outcome.kept.length > 0) {
    lines.push(t("undoKept", listed(outcome.kept)));
  }
  const [back] = outcome.back;
  if (outcome.moved === 1 && back !== undefined) {
    lines.push(back.place === "folder" ? tCode("logBack", back.place, back.folder.path.replace(/^\//, "")) : tCode("logBack", back.place));
  } else if (outcome.moved > 0) {
    lines.push(t("commandUndoMoved", outcome.moved));
  }
  if (outcome.notFound > 0) {
    lines.push(t("commandUndoNotFound", outcome.notFound));
  }
  if (outcome.ambiguous > 0) {
    lines.push(t("commandUndoAmbiguous", outcome.ambiguous));
  }
  const failure = outcome.failures[0];
  if (failure !== undefined) {
    lines.push(t("notifyMoveFailed", failure));
  }
  if (lines.length === 0) {
    // Only the source of an entry went back: it never left its list.
    lines.push(t("commandUndone"));
  }
  return lines;
}
