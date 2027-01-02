// Which folders are watched: defaults from special uses, adjusted by the user.

import { folderKey } from "./ports";
import type { AccountSwitch, FolderRef, Settings } from "./types";

/** Each folder once, in order. */
export function uniqueFolders(folders: readonly FolderRef[]): FolderRef[] {
  const seen = new Set<string>();
  const result: FolderRef[] = [];
  for (const folder of folders) {
    const key = folderKey(folder);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(folder);
    }
  }
  return result;
}

/** Every folder with the sent special use, plus added folders, minus removed ones. */
export function resolveSentFolders(defaults: readonly FolderRef[], settings: Pick<Settings, "sentFoldersAdded" | "sentFoldersRemoved">): FolderRef[] {
  const removed = new Set(settings.sentFoldersRemoved.map(folderKey));
  return uniqueFolders([...defaults, ...settings.sentFoldersAdded]).filter((folder) => !removed.has(folderKey(folder)));
}

/** The settings that name folders. */
export type FolderSettings = Pick<Settings, "sentFoldersAdded" | "sentFoldersRemoved" | "monitoredFoldersAdded" | "screeningFolders">;

/** The Inbox of every account, plus folders the user added. */
export function resolveMonitoredFolders(inboxes: readonly FolderRef[], settings: Pick<Settings, "monitoredFoldersAdded">): FolderRef[] {
  return uniqueFolders([...inboxes, ...settings.monitoredFoldersAdded]);
}

// ---------------------------------------------------------------------------
// Protection per account. Every account is protected unless the user switched it off.

/** False for an account whose protection the user switched off, and for one that waits for the scan of its sent mail. */
export function accountProtected(settings: Pick<Settings, "accountSwitches">, accountId: string): boolean {
  return settings.accountSwitches.find((item) => item.accountId === accountId)?.on !== false;
}

/** True for an account that Block Spam protects only once a scan has read its sent mail (see AccountSwitch.scan). */
export function accountWaitsForScan(settings: Pick<Settings, "accountSwitches">, accountId: string): boolean {
  const item = settings.accountSwitches.find((candidate) => candidate.accountId === accountId);
  return item !== undefined && !item.on && item.scan === "waiting";
}

// ---------------------------------------------------------------------------
// Folders a check could not read.

/** A folder the last check could not read, in which list it stands, and when a check last read it (null: never, or not known). */
export interface UnreadFolder extends FolderRef {
  list: "monitored" | "sent";
  last: number | null;
}

/**
 * The folders a check could not read after a check of one list, which failed on `failed`: those of the other list stay,
 * and a folder that could not be read before keeps the time it was last read. `lastRead` gives it for a new one.
 */
export function unreadAfter(before: readonly UnreadFolder[], list: UnreadFolder["list"], failed: readonly FolderRef[], lastRead: (folder: FolderRef) => number | null): UnreadFolder[] {
  return [
    ...before.filter((item) => item.list !== list),
    ...uniqueFolders(failed).map(({ accountId, path }) => {
      const known = before.find((item) => item.list === list && item.accountId === accountId && item.path === path);
      return { accountId, path, list, last: known === undefined ? lastRead({ accountId, path }) : known.last };
    }),
  ];
}

// ---------------------------------------------------------------------------
// What complete scans of the sent mail read, per account.

/** The Sent folders of one account that a scan read to its end, by path. */
export interface ScannedAccount {
  accountId: string;
  folders: string[];
}

/** What a scan of these Sent folders reads, per account. Every account is named, also one without a Sent folder. */
export function coverageOf(accountIds: readonly string[], sentFolders: readonly FolderRef[]): ScannedAccount[] {
  return accountIds.map((accountId) => ({ accountId, folders: sentFolders.filter((folder) => folder.accountId === accountId).map((folder) => folder.path) }));
}

/** The record after a scan that read `read` to its end: those accounts are replaced, the others stay. */
export function withCoverage(scanned: readonly ScannedAccount[], read: readonly ScannedAccount[]): ScannedAccount[] {
  const ids = new Set(read.map((item) => item.accountId));
  return [...scanned.filter((item) => !ids.has(item.accountId)), ...read.map((item) => ({ accountId: item.accountId, folders: [...item.folders] }))];
}

/**
 * The accounts that have an Inbox and no Sent folder, after the added and removed lists: a scan reads nothing of them,
 * so nothing shows that their mail does not come from people the user wrote to. One that is not protected yet waits
 * until a Sent folder of it is chosen and read or the user protects it without the scan, see coverAccounts in background.ts.
 */
export function withoutSentFolder(accountIds: readonly string[], sentFolders: readonly FolderRef[], inboxes: readonly FolderRef[]): string[] {
  return accountIds.filter((accountId) => inboxes.some((folder) => folder.accountId === accountId) && !sentFolders.some((folder) => folder.accountId === accountId));
}

/**
 * What a scan that ran to its end read, folder by folder. `reads` is what it was to read (see coverageOf), `gave`
 * tells whether a folder gave the scan its contents: messages, or a folder confirmed to hold none. The record of an
 * account takes the folders read now and those an earlier complete scan read (`scanned`); an account with Sent folders
 * none of which is read so is not recorded, and one without a Sent folder is, except one of `noSent` (see
 * withoutSentFolder) that a record names already. `whole` names the accounts all of whose Sent folders are read, never
 * one of `noSent`, of which the scan read nothing; `missing` the folders whose contents were not there and that no scan
 * read: Thunderbird may not have loaded them, so their account is not covered.
 */
export function scanResult(
  reads: readonly ScannedAccount[],
  gave: (folder: FolderRef) => boolean,
  scanned: readonly ScannedAccount[],
  noSent: readonly string[] = [],
): { read: ScannedAccount[]; whole: string[]; missing: FolderRef[] } {
  const read: ScannedAccount[] = [];
  const whole: string[] = [];
  const missing: FolderRef[] = [];
  for (const item of reads) {
    const before = scanned.find((known) => known.accountId === item.accountId)?.folders ?? [];
    if (item.folders.length === 0 && noSent.includes(item.accountId)) {
      // Nothing of it is read now. Recorded only without a record, so that a complete scan counts, also where no account
      // has a Sent folder; an account that waits goes on waiting all the same (see coverAccounts). What an earlier
      // complete scan read of a Sent folder it had stays read.
      if (before.length === 0) {
        read.push({ accountId: item.accountId, folders: [] });
      }
      continue;
    }
    const folders = item.folders.filter((path) => gave({ accountId: item.accountId, path }) || before.includes(path));
    missing.push(...item.folders.filter((path) => !folders.includes(path)).map((path) => ({ accountId: item.accountId, path })));
    if (item.folders.length > 0 && folders.length === 0) {
      continue;
    }
    read.push({ accountId: item.accountId, folders });
    if (folders.length === item.folders.length) {
      whole.push(item.accountId);
    }
  }
  return { read, whole, missing };
}

/**
 * The accounts that no complete scan read, or one of whose Sent folders it did not read. An account without a Sent
 * folder (see withoutSentFolder) counts as read once a complete scan recorded it: protected already, it stays so, and the
 * scan only says that nobody is learned from it; one that waits goes on waiting, see coverAccounts in background.ts. One
 * whose record holds a Sent folder it had stays read, also while Thunderbird does not give that folder.
 */
export function unscannedAccounts(accountIds: readonly string[], sentFolders: readonly FolderRef[], scanned: readonly ScannedAccount[]): string[] {
  return accountIds.filter((accountId) => {
    const record = scanned.find((item) => item.accountId === accountId);
    return (
      record === undefined ||
      sentFolders.some((folder) => folder.accountId === accountId && !record.folders.includes(folder.path))
    );
  });
}

/** When the user switched the account on again. 0 for an account that was never switched off, or is off. */
export function accountProtectedSince(settings: Pick<Settings, "accountSwitches">, accountId: string): number {
  const item = settings.accountSwitches.find((candidate) => candidate.accountId === accountId);
  return item !== undefined && item.on ? item.at : 0;
}

/**
 * The switches with this account switched at the given time. `scan` marks a switch made because of the scan, see
 * AccountSwitch.scan, and `since` the moment a waiting account takes again, see AccountSwitch.since.
 */
export function withAccountSwitch(switches: readonly AccountSwitch[], accountId: string, on: boolean, now: number, scan?: AccountSwitch["scan"], since?: number): AccountSwitch[] {
  const item: AccountSwitch = { accountId, on, at: now };
  if (scan !== undefined) {
    item.scan = scan;
  }
  if (since !== undefined) {
    item.since = since;
  }
  // Whether AI services are asked is a choice of its own, kept whatever protection does.
  if (switches.find((candidate) => candidate.accountId === accountId)?.ai === false) {
    item.ai = false;
  }
  return [...switches.filter((candidate) => candidate.accountId !== accountId), item];
}

/** False for an account whose mail the user keeps away from AI services, see AccountSwitch.ai. */
export function accountAsksAi(settings: Pick<Settings, "accountSwitches">, accountId: string): boolean {
  return settings.accountSwitches.find((item) => item.accountId === accountId)?.ai !== false;
}

/**
 * The switches with AI services asked, or not, about the mail of this account. Its protection stays as it is: an
 * account without a switch gets one that is on since protection is (`at` 0), as if it had none.
 */
export function withAccountAi(switches: readonly AccountSwitch[], accountId: string, ai: boolean): AccountSwitch[] {
  const { ai: _before, ...item } = switches.find((candidate) => candidate.accountId === accountId) ?? { accountId, on: true, at: 0 };
  return [...switches.filter((candidate) => candidate.accountId !== accountId), ai ? item : { ...item, ai: false }];
}

/**
 * The folders whose new mail is handled: the monitored folders of the accounts that are protected.
 * What is done by hand (a shortcut, the log) does not ask this: it works in every account.
 */
export function resolveProtectedFolders(inboxes: readonly FolderRef[], settings: Settings): FolderRef[] {
  return resolveMonitoredFolders(inboxes, settings).filter((folder) => accountProtected(settings, folder.accountId));
}

// ---------------------------------------------------------------------------
// Which folder can be right in which list. A menu offers only those, and the
// background refuses the others, so the rule does not live in a page alone.

/** What Thunderbird says a folder is, beyond its roles. */
export interface FolderKind {
  isRoot?: boolean;
  isVirtual?: boolean;
  isUnified?: boolean;
  isTag?: boolean;
  path?: string;
}

/** At the top of an account or right below its inbox. */
const RECORD_FOLDER = /^\/(?:INBOX\/)?(AI Translator|AI Responder)$/i;

/** The add-on whose folder this is: AI Translator and AI Responder keep records there, and no mail. Null for any other. */
export function recordFolder(path: string): string | null {
  return RECORD_FOLDER.exec(path)?.[1] ?? null;
}

/**
 * Whether a folder holds its own messages: not the root of an account, nor a view of other folders (a saved search, a
 * unified folder, a tag), nor the records of another add-on. Only such a folder can be on a list, so that a folder Block Spam watches, learns from or
 * moves mail out of never shows messages of another folder. The menus, the settings the background takes, the import
 * and the folders the background looks up for stored settings ask this one check.
 */
export function physicalFolder(folder: FolderKind): boolean {
  return folder.isRoot !== true && folder.isVirtual !== true && folder.isUnified !== true && folder.isTag !== true && recordFolder(folder.path ?? "") === null;
}

/**
 * A folder with the roles Thunderbird gives it: "inbox", "sent", "junk", "trash", "drafts", "templates", "outbox",
 * "archives". `physical` is false for a folder that is no real folder (see physicalFolder): it joins no list.
 */
export interface FolderFacts extends FolderRef {
  specialUse: readonly string[];
  physical?: boolean;
}

/** The facts of a folder as Thunderbird reports it, in an account. */
export function folderFactsOf(accountId: string, folder: FolderKind & { path: string; specialUse?: readonly string[] }): FolderFacts {
  return { accountId, path: folder.path, specialUse: folder.specialUse ?? [], physical: physicalFolder(folder) };
}

/** The three lists of folders a user chooses. */
type FolderList = "sent" | "monitored" | "screening";

/**
 * The roles in Thunderbird that rule a folder out. An Inbox on the Sent list would
 * put the recipients of incoming mail on the white list; Junk and Trash hold mail
 * that was dealt with; Drafts, Templates and the Outbox hold mail that was not sent.
 * The Archives hold mail the user put away: the screening sweep would move it out.
 */
const RULED_OUT: Record<FolderList, readonly string[]> = {
  sent: ["inbox", "junk", "trash", "drafts", "templates", "outbox"],
  monitored: ["sent", "junk", "trash", "drafts", "templates", "outbox"],
  screening: ["inbox", "sent", "junk", "trash", "drafts", "templates", "outbox", "archives"],
};

/** The folders that are on each list now, the defaults included. */
export interface ChosenFolders {
  sent: readonly FolderRef[];
  monitored: readonly FolderRef[];
  screening: readonly FolderRef[];
}

export function chosenFolders(sentDefaults: readonly FolderRef[], inboxes: readonly FolderRef[], settings: FolderSettings): ChosenFolders {
  return {
    sent: resolveSentFolders(sentDefaults, settings),
    monitored: resolveMonitoredFolders(inboxes, settings),
    screening: settings.screeningFolders,
  };
}

function has(list: readonly FolderRef[], folder: FolderRef): boolean {
  const key = folderKey(folder);
  return list.some((item) => folderKey(item) === key);
}

const OTHER_LISTS: Record<FolderList, readonly FolderList[]> = {
  sent: ["monitored", "screening"],
  monitored: ["sent", "screening"],
  screening: ["sent", "monitored"],
};

/**
 * Whether a folder can be put on a list: it is a real folder, its role in Thunderbird
 * does not rule it out, and it is on neither of the other two lists. A folder has one job at most.
 */
export function mayJoin(list: FolderList, folder: FolderFacts, chosen: ChosenFolders): boolean {
  return folder.physical !== false && !folder.specialUse.some((use) => RULED_OUT[list].includes(use)) && !OTHER_LISTS[list].some((other) => has(chosen[other], folder));
}

/** The folders a menu offers for a list: those that may join it and are not on it yet. */
export function folderCandidates<Folder extends FolderFacts>(list: FolderList, folders: readonly Folder[], chosen: ChosenFolders): Folder[] {
  return folders.filter((folder) => !has(chosen[list], folder) && mayJoin(list, folder, chosen));
}

/**
 * The folders a change of the settings puts on a list although the rule excludes them.
 * A folder that was on the list before the change is never refused: what is stored
 * stays listed and removable, whatever its role. A folder Thunderbird does not know
 * (any more) has no role and is refused only when it is on another list.
 */
export function refusedFolders(
  before: FolderSettings,
  after: FolderSettings,
  folders: readonly FolderFacts[],
  sentDefaults: readonly FolderRef[],
  inboxes: readonly FolderRef[],
): FolderRef[] {
  const chosen = chosenFolders(sentDefaults, inboxes, after);
  const stored: Record<FolderList, [readonly FolderRef[], readonly FolderRef[]]> = {
    sent: [before.sentFoldersAdded, after.sentFoldersAdded],
    monitored: [before.monitoredFoldersAdded, after.monitoredFoldersAdded],
    screening: [before.screeningFolders, after.screeningFolders],
  };
  const refused: FolderRef[] = [];
  for (const list of ["sent", "monitored", "screening"] as const) {
    const [was, is] = stored[list];
    for (const folder of is) {
      if (has(was, folder)) {
        continue;
      }
      const facts = folders.find((item) => folderKey(item) === folderKey(folder)) ?? { ...folder, specialUse: [] };
      if (!mayJoin(list, facts, chosen) && !has(refused, folder)) {
        refused.push(folder);
      }
    }
  }
  return refused;
}

/**
 * The screening folders of `after` that are new: a folder an account did not have as its screening folder in
 * `before`. Messages that are in such a folder already stay where they are.
 */
export function newScreeningFolders(before: Pick<Settings, "screeningFolders">, after: Pick<Settings, "screeningFolders">): FolderRef[] {
  return after.screeningFolders.filter((folder) => !has(before.screeningFolders, folder));
}

/**
 * Per account, when its screening folder was chosen, after a change of the settings from `before` to `after`: a new
 * folder takes `now`, an account that keeps its folder keeps its time, and one without a folder has none. An account
 * whose folder was chosen before the time was kept has none either: it counts as 0.
 */
export function screeningSinceAfter(
  since: Readonly<Record<string, number>>,
  before: Pick<Settings, "screeningFolders">,
  after: Pick<Settings, "screeningFolders">,
  now: number,
): Record<string, number> {
  const fresh = new Set(newScreeningFolders(before, after).map((folder) => folder.accountId));
  const result: Record<string, number> = {};
  for (const folder of after.screeningFolders) {
    const time = fresh.has(folder.accountId) ? now : since[folder.accountId];
    if (time !== undefined) {
      result[folder.accountId] = time;
    }
  }
  return result;
}

/**
 * Per folder the user added to the monitored folders (by its key, see folderKey), when it was added, after a change of
 * the settings from `before` to `after`: a folder added now, or added again after it was removed, takes `now`; one that
 * stays keeps its time; a removed one has none. A folder added before the time was kept has none either: it counts as 0.
 * Mail that was in the folder before its time is not new mail of that folder.
 */
export function monitoredSinceAfter(
  since: Readonly<Record<string, number>>,
  before: Pick<Settings, "monitoredFoldersAdded">,
  after: Pick<Settings, "monitoredFoldersAdded">,
  now: number,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const folder of after.monitoredFoldersAdded) {
    const key = folderKey(folder);
    const time = has(before.monitoredFoldersAdded, folder) ? since[key] : now;
    if (time !== undefined) {
      result[key] = time;
    }
  }
  return result;
}

/** The folders that `after` monitors and `before` does not, by the same Inboxes. */
export function newlyMonitored(inboxes: readonly FolderRef[], before: Pick<Settings, "monitoredFoldersAdded">, after: Pick<Settings, "monitoredFoldersAdded">): FolderRef[] {
  const watched = resolveMonitoredFolders(inboxes, before);
  return resolveMonitoredFolders(inboxes, after).filter((folder) => !has(watched, folder));
}

/**
 * Where the screening folder that Block Spam creates can be: at the top of the
 * account, or inside the Inbox on servers that allow folders only there.
 */
export function screeningFolderPaths(name: string, inboxes: readonly FolderRef[], accountId: string): string[] {
  return [`/${name}`, ...inboxes.filter((inbox) => inbox.accountId === accountId).map((inbox) => `${inbox.path}/${name}`)];
}
