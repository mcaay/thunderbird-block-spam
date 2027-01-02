// Shortcut commands: block and trust, by address or by domain.

import { ownDomains, smartTarget } from "./address";
import type { CommandName } from "./commandNames";
import type { EffectiveSender } from "./forward";
import { entryKey, keyOf, liftDeciding, matchSender, senderEntries, writtenAt } from "./lists";
import type { EntryMap } from "./lists";
import { sameFolder } from "./ports";
import type { AppState } from "./state";
import type { Entry, ListName, MessageInfo, Scope, Sender, Target } from "./types";

export interface CommandMessage {
  message: MessageInfo;
  effective: EffectiveSender;
  /** Where the message is now. */
  location: "junk" | "screening" | "other";
}

export interface CommandPlan {
  list: ListName;
  /** Entries that were added or changed, in order, without duplicates. */
  targets: Target[];
  /**
   * Entries of the other list that were removed because they would still have decided a sender (an address entry
   * beats a domain entry, an entry of the account one for all accounts), in order, without duplicates. The line
   * that reports the command names them, so that nothing changes that is not said.
   */
  lifted: Entry[];
  /** Messages to move to Junk (block) or to the Inbox (trust). */
  moves: MessageInfo[];
  /**
   * Messages sent by one of the user's own addresses that the command left alone: every one for a trust command, the
   * user's own copies (see isOwnCopy) for a block command.
   */
  ignoredOwn: number;
  /**
   * Messages sent by one of the user's own addresses that a block command moves to Junk. Mail can be forged in the
   * user's name, and the user's own address is never put on the black list, so nothing is listed for them.
   */
  movedOwn: number;
  /** Messages whose effective sender could not be determined: moved, but no entry added. */
  unknownSenders: number;
  /**
   * Messages a block command only moved, because their sender is only an address found in a From that holds no plain
   * address (see EffectiveSender.recovered): what such a From shows may be somebody else's address, so nothing is
   * listed for it and no entry is replaced. Missing in a plan stored before it was kept.
   */
  recoveredSenders: number;
  /**
   * Senders on the white list of messages whose From the account's server failed (see EffectiveSender.failed): a
   * block command moved those messages to Junk and listed or lifted nothing for them. In order, without duplicates.
   */
  failedSenders: string[];
  /**
   * Senders on the white list of messages whose headers could not be read (see EffectiveSender.unread): a block
   * command moved those messages to Junk and listed or lifted nothing for them. In order, without duplicates.
   */
  unreadSenders: string[];
  /**
   * What a block command did not list for messages whose From the account's server failed while their sender was on no
   * white list (see EffectiveSender.forged): listing it would send the real sender's mail to Spam too, so the command
   * moved those messages to Junk and listed or lifted nothing for them. Each entry it would have added once, with
   * whether one of its messages was moved now (a message in Junk already stays there). A sender that the black list
   * decides already is not named. In order.
   */
  forgedSpared: { value: string; moved: boolean }[];
  /** The messages of the senders named in forgedSpared that the command moves to Junk. */
  movedForged: number;
  /**
   * What "Block anyway" (see applyCommand) listed for such messages on purpose: the entries are written, and the
   * notification says that the sender's real mail goes to Spam too. In order, without duplicates.
   */
  forgedTargets: string[];
  /**
   * The messages a block command is to move whose sender it lists nowhere, each with why and for whom (the value its
   * line names, "" for the user's own). What became of each move is known only afterwards (CommandOutcome.movedIds).
   */
  unlisted: { kind: "own" | "failed" | "unread" | "forged"; value: string; messageId: number }[];
  /**
   * A domain command on a sender of one of the user's own domains: only the address was blocked, never the domain.
   * In order, without duplicates.
   */
  ownDomain: { domain: string; address: string }[];
  entriesChanged: boolean;
  /**
   * How to take the list changes back: keys to remove, entries to put back exactly as they were, and the entries the
   * command left at those keys (a key it emptied has none). Copies, read in the same turn as the change, so that a
   * later change of an entry is never taken for the command's own.
   */
  undo: { remove: string[]; restore: Entry[]; written: Entry[] };
}

/** What a command would change on the lists for one sender. */
interface CommandEffect {
  target: Target;
  scope: Scope;
  /** added: a new entry. moved: the entry is on the other list now. none: it is on this list already. */
  change: "added" | "moved" | "none";
  /** Entries of the other list that still decide the sender once the target is on its list: the command removes them. */
  lifted: Entry[];
  /**
   * The entry of the other list that decides the sender now and that the command leaves where it is, because the
   * target beats it for this sender (an address entry beats a domain entry). Null when there is none.
   */
  kept: Entry | null;
}

/**
 * What a command would change on the lists for a sender of an account, without changing anything. The command
 * is the user's newest decision about this sender, so it always takes effect: an older entry of the other list
 * that would still decide the sender is removed. `failed`: the account's server failed the From of the message
 * (see EffectiveSender.failed), so a block command changes nothing on the lists and the entry deciding it stays.
 */
export function commandEffect(
  state: Pick<AppState, "settings" | "publicDomains" | "entries" | "newEntryScope">,
  command: CommandName,
  sender: Sender,
  accountId: string,
  failed = false,
): CommandEffect {
  const list: ListName = command.startsWith("block") ? "black" : "white";
  const target = commandTarget(state, command, sender);
  const scope = state.newEntryScope(accountId);
  if (failed && list === "black") {
    return { target, scope, change: "none", lifted: [], kept: matchSender(state.entries, sender, accountId) };
  }
  const key = entryKey(target.kind, target.value, scope);
  const existing = state.entries.get(key);
  const after = senderEntries(state.entries, sender, accountId);
  after.set(key, { list, kind: target.kind, value: target.value, scope, source: "manual", addedAt: 0 });
  const lifted = liftDeciding(after, sender, accountId, (entry) => entry.list !== list);
  const deciding = matchSender(state.entries, sender, accountId);
  const kept = deciding !== null && deciding.list !== list && after.get(keyOf(deciding)) === deciding ? deciding : null;
  return { target, scope, change: existing === undefined ? "added" : existing.list === list ? "none" : "moved", lifted, kept };
}

/**
 * The user's own copy of a message: in a folder of the user's outgoing mail (Sent, Drafts, Templates or Outbox, see
 * MessageInfo.outgoing) or in a Sent folder chosen for learning. Block never moves such a copy of a message from one of
 * the user's own addresses, which is the user's own mail, not mail forged in the user's name.
 */
export function isOwnCopy(state: Pick<AppState, "settings">, message: MessageInfo): boolean {
  return message.outgoing === true || state.settings.sentFoldersAdded.some((folder) => sameFolder(folder, message.folder));
}

/** The user's own domains that the lists know of: the domain entries learned from the user's addresses. */
export function identityDomains(entries: EntryMap): Set<string> {
  const domains = new Set<string>();
  for (const entry of entries.values()) {
    if (entry.source === "identity" && entry.kind === "domain") {
      domains.add(entry.value);
    }
  }
  return domains;
}

/** The domains never put on the black list as a whole: those of the user's own addresses and of the identity entries of the lists. */
export function neverBlockedDomains(own: Iterable<string>, publicDomains: ReadonlySet<string>, entries: EntryMap): Set<string> {
  return new Set([...ownDomains(own, publicDomains), ...identityDomains(entries)]);
}

/**
 * The entry a command adds for a sender, and whether the command works on the domain. The domain of one of the
 * user's own addresses (`own`, by default those the lists know of) is never put on the black list: a block command
 * then works on the address.
 */
export function commandTarget(
  state: Pick<AppState, "settings" | "publicDomains" | "entries">,
  command: CommandName,
  sender: Sender,
  own?: ReadonlySet<string>,
): Target {
  if (!command.endsWith("domain")) {
    return { kind: "address", value: sender.address };
  }
  const target: Target = state.settings.smart ? smartTarget(sender, state.publicDomains) : { kind: "domain", value: sender.domain };
  // The lists are looked through for the identity domains only when a block would list a domain.
  return command.startsWith("block") && target.kind === "domain" && (own ?? identityDomains(state.entries)).has(target.value) ? { kind: "address", value: sender.address } : target;
}

/**
 * Applies a command to the selected messages. Entries are changed in memory; the
 * caller stores them and then performs the moves.
 *
 * The address commands always use the address. The domain commands use the smart
 * target when Smart is on, otherwise always the registrable domain.
 *
 * A block command only moves a message whose From the account's server failed (see EffectiveSender.forged and
 * EffectiveSender.failed): listing its sender would send the real sender's mail to Spam too. `anyway` ("Block anyway",
 * which the popup and the Log offer for such a message) lists a sender on no white list all the same.
 */
export function applyCommand(
  state: AppState,
  command: CommandName,
  selected: readonly CommandMessage[],
  ownAddresses: ReadonlySet<string>,
  now: number,
  anyway = false,
): CommandPlan {
  const list: ListName = command.startsWith("block") ? "black" : "white";
  const plan: CommandPlan = {
    list,
    targets: [],
    lifted: [],
    moves: [],
    ignoredOwn: 0,
    movedOwn: 0,
    unknownSenders: 0,
    recoveredSenders: 0,
    failedSenders: [],
    unreadSenders: [],
    forgedSpared: [],
    movedForged: 0,
    forgedTargets: [],
    unlisted: [],
    ownDomain: [],
    entriesChanged: false,
    undo: { remove: [], restore: [], written: [] },
  };
  const seen = new Set<string>();
  const own = neverBlockedDomains(ownAddresses, state.publicDomains, state.entries);
  /** Every key the command touches, with the entry that held it before. The first touch counts. */
  const before = new Map<string, Entry | undefined>();
  const touch = (key: string, held = state.entries.get(key)): void => {
    if (!before.has(key)) {
      before.set(key, held);
    }
  };

  for (const item of selected) {
    const sender = item.effective.sender;
    if (sender !== null && ownAddresses.has(sender.address)) {
      // Mail in the user's own name, which can be forged: Block only moves it to Junk, unless it is the user's own copy
      // (Sent, Drafts and the like), which it leaves alone, as Trust leaves any such message.
      if (list === "white" || isOwnCopy(state, item.message)) {
        plan.ignoredOwn += 1;
      } else if (item.location !== "junk") {
        plan.movedOwn += 1;
        plan.unlisted.push({ kind: "own", value: "", messageId: item.message.id });
        plan.moves.push(item.message);
      }
      continue;
    }
    const firstAuthor = item.effective.authors?.[0];
    if (list === "black" && firstAuthor !== undefined && ownAddresses.has(firstAuthor.address) && isOwnCopy(state, item.message)) {
      // The user's own copy of a message whose From names the user first and others after (its sender is then the
      // first author that is not the user's own, see resolveEffectiveSender): Block leaves it alone and lists nobody,
      // as for any own copy.
      plan.ignoredOwn += 1;
      continue;
    }
    if (list === "black" && sender !== null && item.effective.recovered === true) {
      // Only an address found in a From that holds no plain address: it tells what the From shows, not who sent the
      // message, and may be the address of somebody the user writes to. Block moves the message and lists nobody, so
      // that it never puts that address on the black list or replaces its white list entry; "Block anyway" does not either.
      plan.recoveredSenders += 1;
      if (item.location !== "junk") {
        plan.moves.push(item.message);
      }
      continue;
    }
    if (list === "black" && sender !== null && item.effective.failed !== undefined) {
      // The account's server says that this message was not sent by its sender, whom the user writes to, or its
      // headers cannot be read, so that nothing can be said: the message goes to Junk, and the sender stays on the
      // white list.
      const said = item.effective.unread === true ? plan.unreadSenders : plan.failedSenders;
      if (!said.includes(sender.address)) {
        said.push(sender.address);
      }
      if (item.location !== "junk") {
        plan.unlisted.push({ kind: item.effective.unread === true ? "unread" : "failed", value: sender.address, messageId: item.message.id });
        plan.moves.push(item.message);
      }
      continue;
    }
    if (list === "black" && sender !== null && item.effective.forged === true && !anyway) {
      // The account's server says that this message was not sent by its sender, who is on no white list: the message
      // goes to Junk and nobody is listed, so that a forged message never blocks the real sender. "Block anyway" lists.
      if (matchSender(state.entries, sender, item.message.accountId)?.list !== "black") {
        const value = commandTarget(state, command, sender, own).value;
        const moved = item.location !== "junk";
        const said = plan.forgedSpared.find((spared) => spared.value === value);
        if (said === undefined) {
          plan.forgedSpared.push({ value, moved });
        } else if (moved) {
          said.moved = true;
        }
        if (moved) {
          plan.movedForged += 1;
          plan.unlisted.push({ kind: "forged", value, messageId: item.message.id });
        }
      }
      if (item.location !== "junk") {
        plan.moves.push(item.message);
      }
      continue;
    }
    if (sender === null) {
      // The effective sender could not be determined: the message is only moved.
      plan.unknownSenders += 1;
    } else {
      const target = commandTarget(state, command, sender, own);
      if (list === "black" && command.endsWith("domain") && target.kind === "address" && commandTarget(state, command, sender, new Set()).kind === "domain") {
        // The sender is at one of the user's own domains: only the address is blocked, and the command says so.
        if (!plan.ownDomain.some((item) => item.address === sender.address)) {
          plan.ownDomain.push({ domain: sender.domain, address: sender.address });
        }
      }
      const scope = state.newEntryScope(item.message.accountId);
      touch(entryKey(target.kind, target.value, scope));
      const result = state.addEntry({ list, kind: target.kind, value: target.value, scope, source: "manual" }, now);
      if (result !== "unchanged") {
        plan.entriesChanged = true;
      }
      // The command is the user's newest decision about this sender. An older entry
      // of the other list that would still decide this sender is removed.
      for (const deciding of liftDeciding(state.entries, sender, item.message.accountId, (entry) => entry.list !== list)) {
        touch(keyOf(deciding), deciding);
        plan.entriesChanged = true;
        if (!plan.lifted.some((entry) => keyOf(entry) === keyOf(deciding))) {
          plan.lifted.push(deciding);
        }
      }
      const label = `${target.kind} ${target.value}`;
      if (!seen.has(label)) {
        seen.add(label);
        plan.targets.push(target);
      }
      if (list === "black" && item.effective.forged === true && !plan.forgedTargets.includes(target.value)) {
        plan.forgedTargets.push(target.value);
      }
    }

    if (list === "black") {
      if (item.location !== "junk") {
        plan.moves.push(item.message);
      }
    } else if (item.location === "junk" || item.location === "screening") {
      plan.moves.push(item.message);
    }
  }
  for (const [key, original] of before) {
    const current = state.entries.get(key);
    if (original === undefined) {
      if (current !== undefined) {
        plan.undo.remove.push(key);
      }
    } else if (current !== original) {
      plan.undo.restore.push({ ...original });
    }
  }
  plan.undo.written = writtenAt(state.entries, plan.undo);
  return plan;
}

/** What is true about one entry again once a command is taken back: the list it is on again, or null when it is on neither. */
export interface UndoneEntry {
  value: string;
  list: ListName | null;
}

/**
 * What taking a command back changes on the lists, read before it is taken back: an entry the command added is on
 * neither list again, an entry it moved or removed is back on its list. An entry of which only the source goes back
 * stays on its list and is not named.
 */
export function undoneEntries(undo: Pick<CommandPlan["undo"], "remove" | "restore">, entries: EntryMap): UndoneEntry[] {
  const undone: UndoneEntry[] = [];
  for (const key of undo.remove) {
    // A key is the kind, the scope and the value, and neither of the first two holds a space.
    undone.push({ value: entries.get(key)?.value ?? key.split(" ").slice(2).join(" "), list: null });
  }
  for (const entry of undo.restore) {
    if (entries.get(keyOf(entry))?.list !== entry.list) {
      undone.push({ value: entry.value, list: entry.list });
    }
  }
  return undone;
}
