// Export and import (design section 10). One JSON file with the lists, the settings
// and the access point definitions without secrets. Account-scoped entries and
// folder choices are exported with the account's email address.

import { ownDomains, parseSender } from "./address";
import { accountAsksAi, refusedFolders, withAccountAi } from "./folders";
import type { FolderFacts, ScannedAccount } from "./folders";
import { addEntry, entriesFromArray, entryKey, keyOf } from "./lists";
import type { EntryMap } from "./lists";
import { folderKey } from "./ports";
import {
  ACCESS_POINT_TYPES,
  asArray,
  asBoolean,
  asOneOf,
  asRecord,
  asString,
  FORWARD_UNRESOLVED,
  validateCutoff,
  validateEntry,
  validatePrompt,
  ValidationError,
} from "./settings";
import { applySettingsPatch } from "./edit";
import type { SettingsPatch } from "./edit";
import { SCOPE_ALL } from "./types";
import type { AccessPoint, AccessPointType, AccountInfo, Entry, FolderRef, ForwardUnresolved, Settings } from "./types";

export const EXPORT_FORMAT = "block-spam-export";
export const EXPORT_VERSION = 1;

/** A folder outside this computer: the account by its email address, plus the path. */
export interface ExportedFolder {
  account: string;
  path: string;
}

export interface ExportedEntry extends Omit<Entry, "scope"> {
  scope: "all" | { account: string };
}

export interface ExportedAccessPoint {
  type: AccessPointType;
  name: string;
  enabled: boolean;
  endpoint: string;
  model: string;
}

export interface ExportedSettings {
  observation: boolean;
  newEntryScope: Settings["newEntryScope"];
  noVerdictAction: Settings["noVerdictAction"];
  smart: boolean;
  cutoff: number;
  prompt: string;
  publicDomainsAdded: string[];
  publicDomainsRemoved: string[];
  forwardingMailboxes: string[];
  forwardLabels: string[];
  sentFoldersAdded: ExportedFolder[];
  sentFoldersRemoved: ExportedFolder[];
  monitoredFoldersAdded: ExportedFolder[];
  screeningFolders: ExportedFolder[];
  /** What happens to forwarded mail whose original sender cannot be found. Missing in files of earlier versions. */
  forwardUnresolved?: ForwardUnresolved;
  /** The accounts, by email address, whose mail is kept away from AI services. Missing in files of earlier versions. */
  accountsWithoutAi?: string[];
  /** Replies to the user's own messages are never sent to an AI service. Missing in files of earlier versions. */
  neverSendReplies?: boolean;
}

/** The Sent folders of one account that complete scans read, the account by its email address. */
export interface ExportedScan {
  account: string;
  folders: string[];
}

export interface ExportFile {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  exportedAt: string;
  entries: ExportedEntry[];
  settings: ExportedSettings;
  accessPoints: ExportedAccessPoint[];
  /** What complete scans of the sent mail read. Missing in files of earlier versions: nothing counts as scanned then. */
  scanned?: ExportedScan[];
}

/**
 * The most a file may hold. A backup of a real installation stays far below them; a file above them is refused as a
 * whole before anything is copied.
 */
export const IMPORT_LIMITS = { entries: 200_000, folders: 1_000, strings: 10_000, accessPoints: 100, scannedAccounts: 1_000, text: 100_000 } as const;

/** How an account is named in an export: its email address, or its name when it has no identity. */
export function accountReference(account: AccountInfo): string {
  return account.email ?? `name:${account.name}`;
}

export interface ExportResult {
  file: ExportFile;
  /** Entries and folder choices of accounts that no longer exist. They are left out. */
  skipped: number;
  /** Services whose address was written without its user name, password, query or fragment, and switched off. */
  shortened: number;
}

/**
 * The address of a service without what can carry a credential: the user name and password, the query and the
 * fragment. Null when it holds none of them (or is no address), and it is written as it is.
 */
function withoutCredentialParts(endpoint: string): string | null {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const holds = url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || endpoint.includes("?") || endpoint.includes("#");
  return holds ? `${url.protocol}//${url.host}${url.pathname}` : null;
}

export function buildExport(
  source: { settings: Settings; entries: EntryMap; accessPoints: readonly AccessPoint[]; scanned?: readonly ScannedAccount[] | null },
  accounts: readonly AccountInfo[],
  now: number,
): ExportResult {
  const references = new Map(accounts.map((account) => [account.id, accountReference(account)]));
  let skipped = 0;

  const entries: ExportedEntry[] = [];
  for (const entry of source.entries.values()) {
    if (entry.scope === SCOPE_ALL) {
      entries.push({ ...entry, scope: "all" });
      continue;
    }
    const account = references.get(entry.scope);
    if (account === undefined) {
      skipped += 1;
    } else {
      entries.push({ ...entry, scope: { account } });
    }
  }

  const folders = (list: readonly FolderRef[]): ExportedFolder[] => {
    const result: ExportedFolder[] = [];
    for (const folder of list) {
      const account = references.get(folder.accountId);
      if (account === undefined) {
        skipped += 1;
      } else {
        result.push({ account, path: folder.path });
      }
    }
    return result;
  };

  // Secrets (API keys, sign-in tokens) and temporary state are never exported, and neither is a credential in an
  // address: a shortened address may lack what the service needs, so that service comes switched off.
  let shortened = 0;
  const accessPoints = source.accessPoints.map((point): ExportedAccessPoint => {
    const clean = withoutCredentialParts(point.endpoint);
    if (clean !== null) {
      shortened += 1;
    }
    return { type: point.type, name: point.name, enabled: clean === null && point.enabled, endpoint: clean ?? point.endpoint, model: point.model };
  });

  const { settings } = source;
  return {
    skipped,
    shortened,
    file: {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exportedAt: new Date(now).toISOString(),
      entries,
      settings: {
        observation: settings.observation,
        newEntryScope: settings.newEntryScope,
        noVerdictAction: settings.noVerdictAction,
        smart: settings.smart,
        cutoff: settings.cutoff,
        prompt: settings.prompt,
        publicDomainsAdded: [...settings.publicDomainsAdded],
        publicDomainsRemoved: [...settings.publicDomainsRemoved],
        forwardingMailboxes: [...settings.forwardingMailboxes],
        forwardLabels: [...settings.forwardLabels],
        sentFoldersAdded: folders(settings.sentFoldersAdded),
        sentFoldersRemoved: folders(settings.sentFoldersRemoved),
        monitoredFoldersAdded: folders(settings.monitoredFoldersAdded),
        screeningFolders: folders(settings.screeningFolders),
        // The choices to keep mail away from AI services, so that a restored backup does not send what was kept here.
        forwardUnresolved: settings.forwardUnresolved,
        accountsWithoutAi: settings.accountSwitches.flatMap((item) => {
          const account = item.ai === false ? references.get(item.accountId) : undefined;
          return account === undefined ? [] : [account];
        }),
        neverSendReplies: settings.neverSendReplies,
      },
      accessPoints,
      // By email address, like everything of an account: another computer takes only what it has itself.
      scanned: (source.scanned ?? []).flatMap((item) => {
        const account = references.get(item.accountId);
        return account === undefined ? [] : [{ account, folders: [...item.folders] }];
      }),
    },
  };
}

/**
 * The accounts here, by their reference, whose sent mail a replacing import of this file counts as scanned: those
 * the file's record names, as "Replace everything" takes them. Read leniently, before the file is checked.
 */
export function scannedByFile(file: unknown, accounts: readonly AccountInfo[]): string[] {
  const record = typeof file === "object" && file !== null ? (file as { scanned?: unknown }).scanned : undefined;
  const here = new Set(accounts.map(accountReference));
  const named = (Array.isArray(record) ? record : []).map((item: unknown) => (typeof item === "object" && item !== null ? (item as { account?: unknown }).account : undefined));
  return [...new Set(named.filter((account): account is string => typeof account === "string" && here.has(account)))];
}

export type ImportMode = "merge" | "replace";

export interface SkippedItem {
  /** What was skipped: "entry", "sentFolder", "monitoredFolder" or "screeningFolder". */
  kind: string;
  /** The entry value or folder path. */
  item: string;
  /** The account reference that was not found, or "" when the folder is missing or not possible in its list. */
  account: string;
  /** True for a folder whose role in Thunderbird rules it out of its list, as on the settings page. */
  refused?: boolean;
  /** True for a black list entry of the user's own domain, which is never put on the black list. */
  ownDomain?: boolean;
}

/** An entry a merge added, as the report names it. */
export interface AddedEntry {
  value: string;
  kind: Entry["kind"];
  /** It decides senders that an entry of the other list decided before (an address inside a domain, say). */
  overrides: boolean;
  /** A domain entry of a public mail provider: every sender there is trusted or blocked. */
  publicProvider: boolean;
}

/** How many names of added entries the report shows per list. The rest is counted. */
export const ADDED_SHOWN = 10;

export interface ImportReport {
  mode: ImportMode;
  entriesAdded: number;
  entriesReplaced: number;
  /**
   * For a merge: the entries that changed sides, by the list the file put them on. Whether to keep the import
   * depends on which senders these are.
   */
  movedToWhite: string[];
  movedToBlack: string[];
  entriesUnchanged: number;
  skipped: SkippedItem[];
  accessPoints: number;
  /**
   * For a merge: the entries it added, per list, the first ADDED_SHOWN of them, those that matter most first
   * (public providers, then entries that override the other list). Their number is entriesAdded.
   */
  added: { white: AddedEntry[]; black: AddedEntry[]; whiteCount: number; blackCount: number };
  /**
   * For a replacement: what the file says complete scans read, for the accounts and folders found here, and the
   * accounts it concerns by their reference. A merge never marks anything as scanned: null.
   */
  scanned: ScannedAccount[] | null;
  scannedAccounts: string[];
  /**
   * Replace only: the accounts here, by their reference, whose mail the file keeps away from AI services, and whether
   * forwarded mail whose original sender cannot be found is never sent. A merge leaves both as they are.
   */
  withoutAi: string[];
  forwardNever: boolean;
  /** Replace only: replies to the user's own messages are never sent to an AI service, by the file's choice. */
  repliesNever: boolean;
  /**
   * For a merge that changed the lists: how to take it back exactly. The keys of the entries it added, and the
   * entries it replaced (they were on the other list) as they were before.
   */
  undo: ImportUndo | null;
}

export interface ImportUndo {
  remove: string[];
  restore: Entry[];
  /** What the merge left under each key it changed: Undo changes a key only while it still holds this. */
  wrote: Entry[];
}

/** True when an added entry decides senders that an entry of the other list decided before: an address inside a domain, or an entry of one account over one of all. */
function overridesOtherList(entries: EntryMap, entry: Entry): boolean {
  const keys: string[] = [];
  if (entry.kind === "address") {
    if (entry.scope !== SCOPE_ALL) {
      keys.push(entryKey("address", entry.value, SCOPE_ALL));
    }
    const sender = parseSender(entry.value);
    if (sender !== null) {
      keys.push(entryKey("domain", sender.domain, entry.scope), entryKey("domain", sender.domain, SCOPE_ALL));
    }
  } else if (entry.scope !== SCOPE_ALL) {
    keys.push(entryKey("domain", entry.value, SCOPE_ALL));
  }
  return keys.some((key) => {
    const other = entries.get(key);
    return other !== undefined && other.list !== entry.list;
  });
}

export interface ImportTarget {
  settings: Settings;
  entries: EntryMap;
  accessPoints: AccessPoint[];
}

export interface ImportContext {
  accounts: readonly AccountInfo[];
  /** Keys (see folderKey) of the folders that exist locally. */
  folders: ReadonlySet<string>;
  /** The local folders with their roles, and the defaults of the Sent and monitored lists: the rules of the settings page. */
  folderFacts: readonly FolderFacts[];
  sentDefaults: readonly FolderRef[];
  inboxes: readonly FolderRef[];
  /** The effective public mail providers, so that the report names an entry that trusts or blocks one of them. */
  publicDomains: ReadonlySet<string>;
  /**
   * The addresses of every identity here, for the rule that the user's own domain is never put on the black list.
   * Without them, the address of each account.
   */
  identities?: readonly string[];
  /** The public mail providers that the settings of a replacing file make effective. Without it, `publicDomains`. */
  publicDomainsOf?: (settings: Pick<Settings, "publicDomainsAdded" | "publicDomainsRemoved">) => ReadonlySet<string>;
  /** The time of the import: the entries a merge adds are dated by it. */
  now: number;
  newId: () => string;
  /** True when an access point of this definition cannot work without a secret. */
  needsSecret: (definition: ExportedAccessPoint) => boolean;
  /** The checks of Save for an imported definition: the definition to use, and its problems. */
  checkAccessPoint: (definition: ExportedAccessPoint) => { definition: ExportedAccessPoint; problems: readonly string[] };
}

/** A string of a file, at most IMPORT_LIMITS.text long. */
function fileString(value: unknown, path: string): string {
  const text = asString(value, path);
  if (text.length > IMPORT_LIMITS.text) {
    throw new ValidationError(`${path}: longer than ${IMPORT_LIMITS.text} characters`);
  }
  return text;
}

/** A list of a file, at most `max` long, checked before any member is. */
function fileArray<T>(value: unknown, path: string, max: number, item: (value: unknown, path: string) => T): T[] {
  if (Array.isArray(value) && value.length > max) {
    throw new ValidationError(`${path}: more than ${max} items`);
  }
  return asArray(value, path, item);
}

function parseFolder(value: unknown, path: string): ExportedFolder {
  const record = asRecord(value, path);
  return { account: fileString(record.account, `${path}.account`), path: fileString(record.path, `${path}.path`) };
}

function parseFile(value: unknown): ExportFile {
  const record = asRecord(value, "file");
  if (record.format !== EXPORT_FORMAT) {
    throw new ValidationError("file: this is not a Block Spam export");
  }
  if (record.version !== EXPORT_VERSION) {
    throw new ValidationError(`file.version: found ${String(record.version)}, this version of the add-on understands ${EXPORT_VERSION}`);
  }
  const settings = asRecord(record.settings, "file.settings");
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: typeof record.exportedAt === "string" ? record.exportedAt : "",
    entries: fileArray(record.entries, "file.entries", IMPORT_LIMITS.entries, (item, path) => {
      const entry = asRecord(item, path);
      const scope = entry.scope === "all" ? "all" : { account: fileString(asRecord(entry.scope, `${path}.scope`).account, `${path}.scope.account`) };
      // Validate everything but the scope, which is mapped to a local account later.
      const checked = validateEntry({ ...entry, scope: "all" }, path);
      return { ...checked, scope };
    }),
    settings: {
      observation: asBoolean(settings.observation, "file.settings.observation"),
      newEntryScope: asOneOf(settings.newEntryScope, ["shared", "account"] as const, "file.settings.newEntryScope"),
      noVerdictAction: asOneOf(settings.noVerdictAction, ["leave", "junk", "screening"] as const, "file.settings.noVerdictAction"),
      smart: asBoolean(settings.smart, "file.settings.smart"),
      cutoff: validateCutoff(settings.cutoff, "file.settings.cutoff"),
      prompt: validatePrompt(settings.prompt, "file.settings.prompt"),
      publicDomainsAdded: fileArray(settings.publicDomainsAdded, "file.settings.publicDomainsAdded", IMPORT_LIMITS.strings, fileString),
      publicDomainsRemoved: fileArray(settings.publicDomainsRemoved, "file.settings.publicDomainsRemoved", IMPORT_LIMITS.strings, fileString),
      forwardingMailboxes: fileArray(settings.forwardingMailboxes, "file.settings.forwardingMailboxes", IMPORT_LIMITS.strings, fileString),
      forwardLabels: fileArray(settings.forwardLabels, "file.settings.forwardLabels", IMPORT_LIMITS.strings, fileString),
      sentFoldersAdded: fileArray(settings.sentFoldersAdded, "file.settings.sentFoldersAdded", IMPORT_LIMITS.folders, parseFolder),
      sentFoldersRemoved: fileArray(settings.sentFoldersRemoved, "file.settings.sentFoldersRemoved", IMPORT_LIMITS.folders, parseFolder),
      monitoredFoldersAdded: fileArray(settings.monitoredFoldersAdded, "file.settings.monitoredFoldersAdded", IMPORT_LIMITS.folders, parseFolder),
      screeningFolders: fileArray(settings.screeningFolders, "file.settings.screeningFolders", IMPORT_LIMITS.folders, parseFolder),
      ...(settings.forwardUnresolved === undefined
        ? {}
        : { forwardUnresolved: asOneOf(settings.forwardUnresolved, FORWARD_UNRESOLVED, "file.settings.forwardUnresolved") }),
      ...(settings.accountsWithoutAi === undefined
        ? {}
        : { accountsWithoutAi: fileArray(settings.accountsWithoutAi, "file.settings.accountsWithoutAi", IMPORT_LIMITS.scannedAccounts, fileString) }),
      ...(settings.neverSendReplies === undefined ? {} : { neverSendReplies: asBoolean(settings.neverSendReplies, "file.settings.neverSendReplies") }),
    },
    scanned:
      record.scanned === undefined
        ? []
        : fileArray(record.scanned, "file.scanned", IMPORT_LIMITS.scannedAccounts, (item, path) => {
            const scanRecord = asRecord(item, path);
            return {
              account: fileString(scanRecord.account, `${path}.account`),
              folders: fileArray(scanRecord.folders, `${path}.folders`, IMPORT_LIMITS.folders, fileString),
            };
          }),
    accessPoints: fileArray(record.accessPoints, "file.accessPoints", IMPORT_LIMITS.accessPoints, (item, path) => {
      const point = asRecord(item, path);
      return {
        type: asOneOf(point.type, ACCESS_POINT_TYPES, `${path}.type`),
        name: fileString(point.name, `${path}.name`),
        enabled: asBoolean(point.enabled, `${path}.enabled`),
        endpoint: fileString(point.endpoint, `${path}.endpoint`),
        model: fileString(point.model, `${path}.model`),
      };
    }),
  };
}

/**
 * Imports a file into the target, which is changed in place only when the whole
 * file is valid.
 *
 * Merge unites the lists and leaves settings and access points untouched: an
 * imported entry replaces an existing entry with the same key in the other list.
 * Replace overwrites lists, settings and access point definitions. In both modes
 * account-scoped items are attached to the local account with the same email
 * address, and items whose account is not found are skipped and reported.
 */
export function applyImport(
  target: ImportTarget,
  rawFile: unknown,
  mode: ImportMode,
  context: ImportContext,
): ImportReport {
  const file = parseFile(rawFile);
  // Everything is checked before anything changes, in both modes, also what Merge
  // does not apply: a file with an invalid item is rejected as a whole.
  const definitions = file.accessPoints.map((definition, index) => {
    const checked = context.checkAccessPoint(definition);
    if (checked.problems.length > 0) {
      throw new ValidationError(`file.accessPoints[${index}]: ${checked.problems.join(", ")}`);
    }
    return checked.definition;
  });
  const checked = applySettingsPatch(target.settings, {
    observation: file.settings.observation,
    newEntryScope: file.settings.newEntryScope,
    noVerdictAction: file.settings.noVerdictAction,
    smart: file.settings.smart,
    cutoff: file.settings.cutoff,
    prompt: file.settings.prompt,
    publicDomainsAdded: file.settings.publicDomainsAdded,
    publicDomainsRemoved: file.settings.publicDomainsRemoved,
    forwardingMailboxes: file.settings.forwardingMailboxes,
    forwardLabels: file.settings.forwardLabels,
  } satisfies SettingsPatch);
  if (checked.invalid.length > 0) {
    throw new ValidationError(`file.settings: not valid: ${checked.invalid.join(", ")}`);
  }

  const accountIds = new Map<string, string>();
  for (const account of context.accounts) {
    const reference = accountReference(account);
    if (!accountIds.has(reference)) {
      accountIds.set(reference, account.id);
    }
  }
  const report: ImportReport = {
    mode,
    entriesAdded: 0,
    entriesReplaced: 0,
    movedToWhite: [],
    movedToBlack: [],
    entriesUnchanged: 0,
    skipped: [],
    accessPoints: 0,
    added: { white: [], black: [], whiteCount: 0, blackCount: 0 },
    scanned: null,
    scannedAccounts: [],
    withoutAi: [],
    forwardNever: false,
    repliesNever: false,
    undo: null,
  };

  // The user's own domain is never put on the black list, as on the settings page: such an entry of the file is
  // skipped and reported. Which domains are the user's own is decided by the identities here and the public providers
  // in effect here before the file applies, so that a file cannot make the user's company a public provider and block
  // it; a domain that only the file's providers leave the user's own counts too.
  const identities = context.identities ?? context.accounts.flatMap((account) => (account.email === null ? [] : [account.email]));
  const own = ownDomains(identities, context.publicDomains);
  if (mode === "replace" && context.publicDomainsOf !== undefined) {
    for (const domain of ownDomains(identities, context.publicDomainsOf(checked.settings))) {
      own.add(domain);
    }
  }
  const imported: Entry[] = [];
  for (const entry of file.entries) {
    if (entry.list === "black" && entry.kind === "domain" && own.has(entry.value)) {
      report.skipped.push({ kind: "entry", item: entry.value, account: "", ownDomain: true });
      continue;
    }
    if (entry.scope === "all") {
      imported.push({ ...entry, scope: SCOPE_ALL });
      continue;
    }
    const accountId = accountIds.get(entry.scope.account);
    if (accountId === undefined) {
      report.skipped.push({ kind: "entry", item: entry.value, account: entry.scope.account });
    } else {
      imported.push({ ...entry, scope: accountId });
    }
  }

  if (mode === "merge") {
    // One record per key, also when the file names a key on both lists: Undo puts back what was there before the import.
    const before = new Map<string, Entry | undefined>();
    const added: AddedEntry[][] = [[], []];
    for (const fileEntry of imported) {
      const key = keyOf(fileEntry);
      // An added entry is dated by the import, and says it came from a file: it was not learned here.
      const entry: Entry = { ...fileEntry, addedAt: context.now };
      const existing = target.entries.get(key);
      if (existing !== undefined && existing.list === entry.list) {
        report.entriesUnchanged += 1;
        continue;
      }
      if (!before.has(key)) {
        before.set(key, existing);
      }
      target.entries.set(key, entry);
      if (existing === undefined) {
        report.entriesAdded += 1;
        added[entry.list === "white" ? 0 : 1]?.push({
          value: entry.value,
          kind: entry.kind,
          overrides: overridesOtherList(target.entries, entry),
          publicProvider: entry.kind === "domain" && context.publicDomains.has(entry.value),
        });
      } else {
        report.entriesReplaced += 1;
        (entry.list === "white" ? report.movedToWhite : report.movedToBlack).push(entry.value);
      }
    }
    const shown = (list: AddedEntry[]): AddedEntry[] =>
      [...list].sort((a, b) => Number(b.publicProvider) - Number(a.publicProvider) || Number(b.overrides) - Number(a.overrides)).slice(0, ADDED_SHOWN);
    report.added = { white: shown(added[0] ?? []), black: shown(added[1] ?? []), whiteCount: added[0]?.length ?? 0, blackCount: added[1]?.length ?? 0 };
    const undo: ImportUndo = { remove: [], restore: [], wrote: [] };
    for (const [key, was] of before) {
      const now = target.entries.get(key);
      if (now === undefined) {
        continue;
      }
      if (was === undefined) {
        undo.remove.push(key);
      } else {
        undo.restore.push(was);
      }
      undo.wrote.push(now);
    }
    report.undo = undo.remove.length > 0 || undo.restore.length > 0 ? undo : null;
    return report;
  }

  const folders = (list: readonly ExportedFolder[], kind: string): FolderRef[] => {
    const result: FolderRef[] = [];
    for (const folder of list) {
      const accountId = accountIds.get(folder.account);
      if (accountId === undefined) {
        report.skipped.push({ kind, item: folder.path, account: folder.account });
        continue;
      }
      const local = { accountId, path: folder.path };
      if (!context.folders.has(folderKey(local))) {
        report.skipped.push({ kind, item: folder.path, account: "" });
        continue;
      }
      result.push(local);
    }
    return result;
  };

  const screening: FolderRef[] = [];
  for (const folder of folders(file.settings.screeningFolders, "screeningFolder")) {
    if (!screening.some((existing) => existing.accountId === folder.accountId)) {
      screening.push(folder);
    }
  }
  const lists = {
    sentFoldersAdded: folders(file.settings.sentFoldersAdded, "sentFolder"),
    sentFoldersRemoved: folders(file.settings.sentFoldersRemoved, "sentFolder"),
    monitoredFoldersAdded: folders(file.settings.monitoredFoldersAdded, "monitoredFolder"),
    screeningFolders: screening,
  } satisfies SettingsPatch;
  // The rules of the settings page: an Inbox is never a Sent folder, Trash never a screening folder, and a folder
  // has one job at most. A refused folder is skipped and reported like a missing one.
  const refused = new Set(
    refusedFolders(target.settings, applySettingsPatch(checked.settings, lists).settings, context.folderFacts, context.sentDefaults, context.inboxes).map(folderKey),
  );
  const allowed = (list: FolderRef[], kind: string): FolderRef[] =>
    list.filter((folder) => {
      if (!refused.has(folderKey(folder))) {
        return true;
      }
      report.skipped.push({ kind, item: folder.path, account: "", refused: true });
      return false;
    });
  // Protection, the installation time and other local state are kept: importing never
  // switches protection on.
  const patched = applySettingsPatch(checked.settings, {
    sentFoldersAdded: allowed(lists.sentFoldersAdded, "sentFolder"),
    sentFoldersRemoved: lists.sentFoldersRemoved,
    monitoredFoldersAdded: allowed(lists.monitoredFoldersAdded, "monitoredFolder"),
    screeningFolders: allowed(lists.screeningFolders, "screeningFolder"),
  } satisfies SettingsPatch).settings;
  // The choices to keep mail away from AI services come with the file for the accounts found here, and a choice made
  // here is never taken back by it: a restored backup sends nothing that either computer kept away.
  let accountSwitches = patched.accountSwitches;
  for (const reference of file.settings.accountsWithoutAi ?? []) {
    const accountId = accountIds.get(reference);
    if (accountId === undefined || report.withoutAi.includes(reference)) {
      continue;
    }
    if (accountAsksAi({ accountSwitches }, accountId)) {
      accountSwitches = withAccountAi(accountSwitches, accountId, false);
    }
    report.withoutAi.push(reference);
  }
  report.forwardNever = file.settings.forwardUnresolved === "never";
  report.repliesNever = file.settings.neverSendReplies === true;
  const settings: Settings = {
    ...patched,
    accountSwitches,
    forwardUnresolved: report.forwardNever ? "never" : patched.forwardUnresolved,
    neverSendReplies: report.repliesNever || patched.neverSendReplies,
  };

  // What complete scans read, only for the accounts and folders found here.
  report.scanned = [];
  for (const item of file.scanned ?? []) {
    const accountId = accountIds.get(item.account);
    if (accountId === undefined || report.scanned.some((known) => known.accountId === accountId)) {
      continue;
    }
    report.scanned.push({ accountId, folders: item.folders.filter((path) => context.folders.has(folderKey({ accountId, path }))) });
    report.scannedAccounts.push(item.account);
  }

  const replaced = entriesFromArray([]);
  for (const entry of imported) {
    const result = addEntry(replaced, entry, entry.addedAt);
    if (result === "added") {
      report.entriesAdded += 1;
    }
  }

  const accessPoints: AccessPoint[] = definitions.map((definition) => ({
    id: context.newId(),
    type: definition.type,
    name: definition.name,
    enabled: definition.enabled,
    endpoint: definition.endpoint,
    model: definition.model,
    apiKey: "",
    auth: null,
    cooldownUntil: 0,
    // Keys must be entered again and ChatGPT sign-in repeated.
    needsAttention: context.needsSecret(definition),
    lastError: "",
  }));
  report.accessPoints = accessPoints.length;

  target.settings = settings;
  target.entries.clear();
  for (const [key, entry] of replaced) {
    target.entries.set(key, entry);
  }
  target.accessPoints = accessPoints;
  return report;
}
