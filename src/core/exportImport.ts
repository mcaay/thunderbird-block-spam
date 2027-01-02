// Export and import (design section 10). One JSON file with the lists, the settings
// and the access point definitions without secrets. Account-scoped entries and
// folder choices are exported with the account's email address.

import { normalizeAddress, ownDomains, parseSender, smartTarget } from "./address";
import { downloadedEndpoint } from "./endpoint";
import { accountAsksAi, newlyMonitored, newScreeningFolders, refusedFolders, resolveSentFolders, withAccountAi, withoutSentFolder } from "./folders";
import type { FolderFacts, FolderSettings, ScannedAccount } from "./folders";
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
  currentPrompt,
  FORWARD_UNRESOLVED,
  LANGUAGE_CHOICES,
  NEW_ENTRY_SCOPES,
  NO_VERDICT_ACTIONS,
  normalizeDomainList,
  validateAnswerSeconds,
  validateCutoff,
  validateEntry,
  validatePrompt,
  ValidationError,
} from "./settings";
import { onToolHold } from "./chain";
import { applySettingsPatch, shownHidden, unmatchableAddress } from "./edit";
import type { SettingsPatch } from "./edit";
import { withoutOldDefault } from "./oldModels";
import { EFFORTS, SCOPE_ALL } from "./types";
import type { AccessPoint, AccessPointType, AccountInfo, Effort, Entry, FolderRef, ForwardUnresolved, LanguageChoice, NoVerdictAction, Settings } from "./types";

export const EXPORT_FORMAT = "block-spam-export";
const EXPORT_VERSION = 1;

/** A folder outside this computer: the account by its email address, plus the path. */
interface ExportedFolder {
  account: string;
  path: string;
}

interface ExportedEntry extends Omit<Entry, "scope"> {
  scope: "all" | { account: string };
}

interface ExportedAccessPoint {
  type: AccessPointType;
  name: string;
  enabled: boolean;
  endpoint: string;
  model: string;
  /** Missing in files of earlier versions, and while the user chose none. */
  effort?: Effort;
}

interface ExportedSettings {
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
  /** Replies whose original message is not found are not sent either. Missing in files of earlier versions. */
  keepUnfoundReplies?: boolean;
  /** Senders whose mail an AI service let pass join the white list. Missing in files of earlier versions. */
  trustPassedSenders?: boolean;
  /** Accounts added later ask AI services once their scan protects them. Missing in files of earlier versions. */
  newAccountsAi?: boolean;
  /**
   * Missing in files of earlier versions, like those below. The domains of the mail server are never part of a file:
   * they decide whom Block Spam trusts (decided by the owner on 2026-12-03).
   */
  markJunkRead?: boolean;
  periodicCheck?: boolean;
  lockNewMail?: boolean;
  answerSeconds?: number;
  language?: LanguageChoice;
}

/** The Sent folders of one account that complete scans read, the account by its email address. */
interface ExportedScan {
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
  /** An exact model in this file is the user's choice. Missing in files of earlier versions, whose default was one. */
  modelsConverted?: true;
  /** What complete scans of the sent mail read. Missing in files of earlier versions: nothing counts as scanned then. */
  scanned?: ExportedScan[];
}

/**
 * The most a file may hold. A backup of a real installation stays far below them; a file above them is refused as a
 * whole before anything is copied.
 */
const IMPORT_LIMITS = { entries: 200_000, folders: 1_000, strings: 10_000, accessPoints: 100, scannedAccounts: 1_000, text: 100_000 } as const;

/** The model of a service of a file as the import takes it: the old defaults of an earlier version became families, see oldModels.ts. */
export function importedModel(file: { modelsConverted?: unknown }, point: Pick<AccessPoint, "type" | "endpoint" | "model">): string {
  return file.modelsConverted === true && point.model.trim() !== "" ? point.model : withoutOldDefault(point);
}

/** How an account is named in an export: its email address, or its name when it has no identity. */
export function accountReference(account: AccountInfo): string {
  return account.email ?? `name:${account.name}`;
}

/**
 * The accounts here that a reference of a file names. Two accounts can share one (the same address of their first
 * identity, or the same name without an identity). A choice that keeps mail away from AI services applies to each of
 * them (`all`); what belongs to one account (its entries, its folders, what a scan read) is taken only when exactly one
 * account has the reference (`one`). The line before "Replace everything" and the import resolve with this alone.
 */
export function accountResolver(accounts: readonly AccountInfo[]): { all: (reference: string) => string[]; one: (reference: string) => string | undefined } {
  const ids = new Map<string, string[]>();
  for (const account of accounts) {
    const reference = accountReference(account);
    ids.set(reference, [...(ids.get(reference) ?? []), account.id]);
  }
  return {
    all: (reference) => ids.get(reference) ?? [],
    one: (reference) => {
      const found = ids.get(reference);
      return found?.length === 1 ? found[0] : undefined;
    },
  };
}

export interface ExportResult {
  file: ExportFile;
  /** Entries and folder choices of accounts that no longer exist. They are left out. */
  skipped: number;
  /** Services whose address was written without its user name, password, query or fragment, and switched off. */
  shortened: number;
  /**
   * The names of the services whose stored address is no address a request can go to, or can hold a key in its path
   * (see downloadedEndpoint): it is left out, and they are written switched off.
   */
  invalid: string[];
}

/**
 * The address of a service as a backup writes it, through the sanitizer the raw data uses too (downloadedEndpoint):
 * without what can carry a credential (the user name and password, the query and the fragment), `shortened` when it
 * held one of them. A stored value that is then no address a request can go to (https to one server, or http to this
 * computer) cannot be told apart from a secret, so it is left out (`invalid`, written as ""), and its address is to be
 * entered again. So is an address with a part of its path that can be a key: without that part it would look complete
 * and fail, while an import names every service whose address is missing and asks for it. So every address of a backup
 * is one its import takes.
 */
function exportedEndpoint(endpoint: string): { endpoint: string; change: "none" | "shortened" | "invalid" } {
  const written = downloadedEndpoint(endpoint);
  return written === null || written.masked ? { endpoint: "", change: "invalid" } : { endpoint: written.endpoint, change: written.shortened ? "shortened" : "none" };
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
  const invalid: string[] = [];
  const accessPoints = source.accessPoints.map((point): ExportedAccessPoint => {
    const written = exportedEndpoint(point.endpoint);
    if (written.change === "shortened") {
      shortened += 1;
    } else if (written.change === "invalid") {
      invalid.push(point.name);
    }
    return { type: point.type, name: point.name, enabled: written.change === "none" && point.enabled, endpoint: written.endpoint, model: point.model, ...(point.effort === undefined ? {} : { effort: point.effort }) };
  });

  const { settings } = source;
  return {
    skipped,
    shortened,
    invalid,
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
        keepUnfoundReplies: settings.keepUnfoundReplies,
        trustPassedSenders: settings.trustPassedSenders,
        newAccountsAi: settings.newAccountsAi,
        markJunkRead: settings.markJunkRead,
        periodicCheck: settings.periodicCheck,
        lockNewMail: settings.lockNewMail,
        answerSeconds: settings.answerSeconds,
        language: settings.language,
      },
      accessPoints,
      modelsConverted: true,
      // By email address, like everything of an account: another computer takes only what it has itself.
      scanned: (source.scanned ?? []).flatMap((item) => {
        const account = references.get(item.accountId);
        return account === undefined ? [] : [{ account, folders: [...item.folders] }];
      }),
    },
  };
}

/** What "Replace everything" with a file changes here that the user must know before it runs. */
interface ReplacePreview {
  /** The accounts here, by id, whose sent mail the file counts as scanned. */
  scanned: string[];
  /** The accounts here, by id, whose mail the file keeps away from AI services. */
  withoutAi: string[];
  forwardNever: boolean;
  /** The file keeps replies to the user's own messages on this computer, and here they are sent. */
  repliesNever: boolean;
  /** The file keeps replies whose original message is not found on this computer, and here they are sent. */
  unfoundKept: boolean;
  /** The file's choice to trust senders whose mail an AI service let pass, when it differs from the one here. */
  trustPassed: boolean | null;
  /** The file keeps the mail of accounts added later away from AI services, and here it is not. */
  newAccountsOff: boolean;
  /** The file's choice for mail without an AI verdict, when it moves such mail and differs from the choice here. */
  movesMail: Exclude<NoVerdictAction, "leave"> | null;
  /** Observation mode is on here and off in the file: decisions move mail from then on. */
  observationOff: boolean;
  /** The forwarding mailboxes the file adds, see ForwardingAdded. */
  forwarding: ForwardingAdded[];
  /** The Sent folders here that the white list learns from now and no longer with the file. */
  sentRemoved: FolderRef[];
  /** The folders the file adds to those whose new mail is checked. */
  monitoredAdded: FolderRef[];
  /** The screening folders the file sets, each where an account had another one or none. */
  screeningSet: FolderRef[];
  /** What the file does to the public mail providers, see PublicChanges. */
  publicProviders: PublicChanges;
}

/** The first ADDED_SHOWN names of a list, and how many more there are. */
export interface FirstNames {
  names: string[];
  more: number;
}

function firstNames(list: readonly string[]): FirstNames {
  return { names: list.slice(0, ADDED_SHOWN), more: Math.max(0, list.length - ADDED_SHOWN) };
}

/** A domain entry of a file for a public mail provider: every sender there is trusted or blocked. */
export interface PublicEntry {
  value: string;
  list: Entry["list"];
}

/**
 * What a replacing file does to the public mail providers, which decide whether a sender is trusted or blocked alone
 * or with the whole domain: the providers here it treats as company domains (`removed`: every sender there is then
 * trusted or blocked as one domain, and the user's own address there makes the whole provider trusted), the domains it
 * makes public providers (`added`), whether it switches Smart off (Block domain then blocks a whole provider), and its
 * domain entries of public providers, here or in the file (`entries`), the first ADDED_SHOWN of each.
 */
export interface PublicChanges {
  removed: FirstNames;
  added: FirstNames;
  smartOff: boolean;
  entries: { shown: PublicEntry[]; more: number };
}

const NO_PUBLIC_CHANGES: PublicChanges = { removed: { names: [], more: 0 }, added: { names: [], more: 0 }, smartOff: false, entries: { shown: [], more: 0 } };

function publicChanges(here: ReadonlySet<string>, file: ReadonlySet<string>, smartOff: boolean, entries: Iterable<Pick<Entry, "list" | "kind" | "value">>): PublicChanges {
  const seen = new Set<string>();
  const found: PublicEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.list} ${entry.value}`;
    if (entry.kind === "domain" && (here.has(entry.value) || file.has(entry.value)) && !seen.has(key)) {
      seen.add(key);
      found.push({ value: entry.value, list: entry.list });
    }
  }
  return {
    removed: firstNames([...here].filter((domain) => !file.has(domain)).sort()),
    added: firstNames([...file].filter((domain) => !here.has(domain)).sort()),
    smartOff,
    entries: { shown: found.slice(0, ADDED_SHOWN), more: Math.max(0, found.length - ADDED_SHOWN) },
  };
}

/** The public mail providers in effect with these lists of added and removed providers. */
export type PublicDomainsOf = (settings: Pick<Settings, "publicDomainsAdded" | "publicDomainsRemoved">) => ReadonlySet<string>;

/**
 * A forwarding mailbox that a replacing file adds. Its mail is judged by the original sender found in it, never by the
 * mailbox, so it goes to AI services when that sender is unknown: `white` marks a mailbox the file's white list trusts,
 * whose mail stayed on this computer before.
 */
export interface ForwardingAdded {
  address: string;
  white: boolean;
}

/**
 * Whether the white list trusts an address: an address entry decides first, then one of its registrable domain, in any
 * scope. The entries are indexed once, so that each address is one lookup however long the lists are.
 */
export function whiteListTrusts(entries: Iterable<Pick<Entry, "list" | "kind" | "value">>): (address: string) => boolean {
  /** Each address with an entry, and whether one of its entries is white. */
  const addresses = new Map<string, boolean>();
  const whiteDomains = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "address") {
      addresses.set(entry.value, addresses.get(entry.value) === true || entry.list === "white");
    } else if (entry.list === "white") {
      whiteDomains.add(entry.value);
    }
  }
  return (address) => {
    const own = addresses.get(address);
    if (own !== undefined) {
      return own;
    }
    const domain = parseSender(address)?.domain;
    return domain !== undefined && whiteDomains.has(domain);
  };
}

/** The forwarding mailboxes of a file that are none here, in the file's order, each once. */
function forwardingAdded(file: readonly string[], here: readonly string[], trusted: (address: string) => boolean): ForwardingAdded[] {
  const known = new Set(here);
  const added: ForwardingAdded[] = [];
  for (const address of file) {
    if (!known.has(address)) {
      known.add(address);
      added.push({ address, white: trusted(address) });
    }
  }
  return added;
}

/**
 * Why a file holds more than an import takes, before anything of it is read item by item: the lists it names and how
 * long they are, and the length of its prompt, with the limits `applyImport` checks. Null when all are within them. The line before "Replace
 * everything" reads the file only after this, so that a file far too large never ties up the page.
 */
export function importCountProblem(file: unknown): string | null {
  const record = (typeof file === "object" && file !== null ? file : {}) as Record<string, unknown>;
  const settings = (typeof record.settings === "object" && record.settings !== null ? record.settings : {}) as Record<string, unknown>;
  const lists: [unknown, string, number][] = [
    [record.entries, "file.entries", IMPORT_LIMITS.entries],
    [record.accessPoints, "file.accessPoints", IMPORT_LIMITS.accessPoints],
    [record.scanned, "file.scanned", IMPORT_LIMITS.scannedAccounts],
    [settings.accountsWithoutAi, "file.settings.accountsWithoutAi", IMPORT_LIMITS.scannedAccounts],
    ...(["publicDomainsAdded", "publicDomainsRemoved", "forwardingMailboxes", "forwardLabels"] as const).map((name): [unknown, string, number] => [settings[name], `file.settings.${name}`, IMPORT_LIMITS.strings]),
    ...(["sentFoldersAdded", "sentFoldersRemoved", "monitoredFoldersAdded", "screeningFolders"] as const).map((name): [unknown, string, number] => [settings[name], `file.settings.${name}`, IMPORT_LIMITS.folders]),
  ];
  for (const [value, path, max] of lists) {
    if (Array.isArray(value) && value.length > max) {
      return `${path}: more than ${max} items`;
    }
  }
  // The prompt goes with every message an AI service gets: a file is refused before its line is drawn, as the import refuses it.
  if (typeof settings.prompt === "string" && settings.prompt.length > IMPORT_LIMITS.text) {
    return `file.settings.prompt: longer than ${IMPORT_LIMITS.text} characters`;
  }
  if (Array.isArray(record.scanned)) {
    for (const [index, item] of record.scanned.entries()) {
      const folders = typeof item === "object" && item !== null ? (item as { folders?: unknown }).folders : undefined;
      if (Array.isArray(folders) && folders.length > IMPORT_LIMITS.folders) {
        return `file.scanned[${index}].folders: more than ${IMPORT_LIMITS.folders} items`;
      }
    }
  }
  return null;
}

/** The Sent folders that `before` learns from and `after` does not. */
function sentFoldersRemoved(defaults: readonly FolderRef[], before: Pick<Settings, "sentFoldersAdded" | "sentFoldersRemoved">, after: Pick<Settings, "sentFoldersAdded" | "sentFoldersRemoved">): FolderRef[] {
  const kept = new Set(resolveSentFolders(defaults, after).map(folderKey));
  return resolveSentFolders(defaults, before).filter((folder) => !kept.has(folderKey(folder)));
}

/** The folders here an import can take: the accounts, the folders there are with their roles, and the defaults of the lists. */
interface FoldersHere {
  accounts: readonly AccountInfo[];
  exists: (folder: FolderRef) => boolean;
  folderFacts: readonly FolderFacts[];
  sentDefaults: readonly FolderRef[];
  inboxes: readonly FolderRef[];
}

/**
 * The folders of a replacing file as the import takes them here, over the folder settings `before`: each for the one
 * account its reference names, only a folder found here, the first screening folder of each account, and none that
 * the rules of the settings page refuse (a folder that is no real folder, its role, or a second job). A Sent folder the
 * file stops learning from is never refused. What is left out is `skipped`, as the report names it. The line before
 * "Replace everything" takes the folders with this too, so that it names what the import will do.
 */
function takenFolders(file: Record<keyof FolderSettings, readonly ExportedFolder[]>, before: FolderSettings, here: FoldersHere): { lists: FolderSettings; skipped: SkippedItem[] } {
  const resolve = accountResolver(here.accounts);
  const skipped: SkippedItem[] = [];
  const folders = (list: readonly ExportedFolder[], kind: string): FolderRef[] => {
    const result: FolderRef[] = [];
    for (const folder of list) {
      const accountId = resolve.one(folder.account);
      if (accountId === undefined) {
        skipped.push(resolve.all(folder.account).length > 1 ? { kind, item: folder.path, account: folder.account, ambiguous: true } : { kind, item: folder.path, account: folder.account });
        continue;
      }
      const local = { accountId, path: folder.path };
      if (!here.exists(local)) {
        skipped.push({ kind, item: folder.path, account: "" });
        continue;
      }
      result.push(local);
    }
    return result;
  };
  const screening: FolderRef[] = [];
  for (const folder of folders(file.screeningFolders, "screeningFolder")) {
    if (!screening.some((existing) => existing.accountId === folder.accountId)) {
      screening.push(folder);
    }
  }
  const lists: FolderSettings = {
    sentFoldersAdded: folders(file.sentFoldersAdded, "sentFolder"),
    sentFoldersRemoved: folders(file.sentFoldersRemoved, "sentFolder"),
    monitoredFoldersAdded: folders(file.monitoredFoldersAdded, "monitoredFolder"),
    screeningFolders: screening,
  };
  // The rules of the settings page: an Inbox is never a Sent folder, Trash never a screening folder, a saved search
  // on no list, and a folder has one job at most. A refused folder is skipped and reported like a missing one.
  const refused = new Set(refusedFolders(before, lists, here.folderFacts, here.sentDefaults, here.inboxes).map(folderKey));
  const allowed = (list: FolderRef[], kind: string): FolderRef[] =>
    list.filter((folder) => {
      if (!refused.has(folderKey(folder))) {
        return true;
      }
      skipped.push({ kind, item: folder.path, account: "", refused: true });
      return false;
    });
  return {
    lists: {
      sentFoldersAdded: allowed(lists.sentFoldersAdded, "sentFolder"),
      sentFoldersRemoved: lists.sentFoldersRemoved,
      monitoredFoldersAdded: allowed(lists.monitoredFoldersAdded, "monitoredFolder"),
      screeningFolders: allowed(lists.screeningFolders, "screeningFolder"),
    },
    skipped,
  };
}

/**
 * What a replacing import of this file would change here, as `applyImport` and the background then do it, read
 * leniently before the file is checked, for the line before "Replace everything".
 */
export function replacePreview(
  file: unknown,
  here: {
    settings: Pick<Settings, "noVerdictAction" | "observation" | "protection"> &
      Partial<
        Pick<
          Settings,
          | "neverSendReplies"
          | "keepUnfoundReplies"
          | "trustPassedSenders"
          | "newAccountsAi"
          | "forwardingMailboxes"
          | "sentFoldersAdded"
          | "sentFoldersRemoved"
          | "monitoredFoldersAdded"
          | "screeningFolders"
          | "smart"
          | "publicDomainsAdded"
          | "publicDomainsRemoved"
        >
      >;
    accounts: readonly AccountInfo[];
    /** The public mail providers in effect with given lists, as the import takes them (buildPublicDomains with the bundled list). */
    publicDomainsOf?: PublicDomainsOf;
    /** The Sent folders Thunderbird gives the accounts here, and the keys (see folderKey) of the folders there are. */
    sentDefaults?: readonly FolderRef[];
    folders?: ReadonlySet<string>;
    /** The folders there are with their roles, and the Inboxes: the rules the import applies, and the folders already checked. */
    folderFacts?: readonly FolderFacts[];
    inboxes?: readonly FolderRef[];
  },
): ReplacePreview {
  const record = (typeof file === "object" && file !== null ? file : {}) as { scanned?: unknown; settings?: unknown; entries?: unknown };
  const settings = (typeof record.settings === "object" && record.settings !== null ? record.settings : {}) as Record<string, unknown>;
  const resolve = accountResolver(here.accounts);
  const references = (value: unknown, of: (item: unknown) => unknown): string[] =>
    (Array.isArray(value) ? value : []).map(of).filter((item): item is string => typeof item === "string");
  const scanned = [...new Set(references(record.scanned, (item) => (typeof item === "object" && item !== null ? (item as { account?: unknown }).account : undefined)).flatMap((reference) => resolve.one(reference) ?? []))];
  const withoutAi = [...new Set(references(settings.accountsWithoutAi, (item) => item).flatMap(resolve.all))];
  const action = settings.noVerdictAction;
  // Without any scan in the file and with protection on, the background keeps mail without a verdict where it is.
  const kept = here.settings.protection && scanned.length === 0 && here.settings.noVerdictAction === "leave";
  // The entries of the file as the white list will hold them, read leniently: only what can match an address counts.
  const entries = (Array.isArray(record.entries) ? (record.entries as unknown[]) : []).flatMap((item): Pick<Entry, "list" | "kind" | "value">[] => {
    const { list, kind, value } = (typeof item === "object" && item !== null ? item : {}) as { list?: unknown; kind?: unknown; value?: unknown };
    return (list === "white" || list === "black") && (kind === "address" || kind === "domain") && typeof value === "string" ? [{ list, kind, value }] : [];
  });
  const mailboxes = references(settings.forwardingMailboxes, (item) => item).flatMap((item) => normalizeAddress(item) ?? []);
  // The public mail providers of the file as the import takes them, compared with those here.
  const providersOf = here.publicDomainsOf;
  const hereLists = here.settings.publicDomainsAdded === undefined || here.settings.publicDomainsRemoved === undefined ? undefined : { publicDomainsAdded: here.settings.publicDomainsAdded, publicDomainsRemoved: here.settings.publicDomainsRemoved };
  const domains = (value: unknown): string[] => normalizeDomainList(references(value, (item) => item)).valid;
  const publicProviders =
    providersOf === undefined || hereLists === undefined
      ? NO_PUBLIC_CHANGES
      : publicChanges(
          providersOf(hereLists),
          providersOf({ publicDomainsAdded: domains(settings.publicDomainsAdded), publicDomainsRemoved: domains(settings.publicDomainsRemoved) }),
          here.settings.smart === true && settings.smart === false,
          entries,
        );
  // The folders of the file, as the import takes them: for the one account a reference names, only folders found
  // here, and only those the rules of the settings page allow.
  const fileFolders = (value: unknown): ExportedFolder[] =>
    (Array.isArray(value) ? value : []).flatMap((item) => {
      const folder = (typeof item === "object" && item !== null ? item : {}) as { account?: unknown; path?: unknown };
      return typeof folder.account === "string" && typeof folder.path === "string" ? [{ account: folder.account, path: folder.path }] : [];
    });
  const known = here.folders;
  const before: FolderSettings = {
    sentFoldersAdded: here.settings.sentFoldersAdded ?? [],
    sentFoldersRemoved: here.settings.sentFoldersRemoved ?? [],
    monitoredFoldersAdded: here.settings.monitoredFoldersAdded ?? [],
    screeningFolders: here.settings.screeningFolders ?? [],
  };
  const taken = takenFolders(
    {
      sentFoldersAdded: fileFolders(settings.sentFoldersAdded),
      sentFoldersRemoved: fileFolders(settings.sentFoldersRemoved),
      monitoredFoldersAdded: fileFolders(settings.monitoredFoldersAdded),
      screeningFolders: fileFolders(settings.screeningFolders),
    },
    before,
    {
      accounts: here.accounts,
      exists: (folder) => known === undefined || known.has(folderKey(folder)),
      folderFacts: here.folderFacts ?? [],
      sentDefaults: here.sentDefaults ?? [],
      inboxes: here.inboxes ?? [],
    },
  ).lists;
  // An account here with an Inbox and no Sent folder with the file's lists is not read by any record (see
  // unscannedAccounts): the file does not count it as scanned.
  const noSent = here.inboxes === undefined || here.sentDefaults === undefined ? [] : withoutSentFolder(scanned, resolveSentFolders(here.sentDefaults, taken), here.inboxes);
  /** Whether the file's record of an account names a folder found here: then it stays read without a Sent folder. */
  const namesFolder = (accountId: string): boolean =>
    (Array.isArray(record.scanned) ? (record.scanned as unknown[]) : []).some((item) => {
      const { account, folders } = (typeof item === "object" && item !== null ? item : {}) as { account?: unknown; folders?: unknown };
      return (
        typeof account === "string" &&
        resolve.one(account) === accountId &&
        Array.isArray(folders) &&
        folders.some((path) => typeof path === "string" && (here.folders === undefined || here.folders.has(folderKey({ accountId, path }))))
      );
    });
  return {
    scanned: scanned.filter((accountId) => !noSent.includes(accountId) || namesFolder(accountId)),
    withoutAi,
    forwardNever: settings.forwardUnresolved === "never",
    // Said only when it changes something: replies stay on this computer by default.
    repliesNever: settings.neverSendReplies === true && here.settings.neverSendReplies === false,
    // An option of the switch for replies: said only when that switch is on after the import, where it counts.
    unfoundKept: settings.keepUnfoundReplies === true && here.settings.keepUnfoundReplies === false && (settings.neverSendReplies === true || here.settings.neverSendReplies !== false),
    // Said in both directions: on, the white list grows by AI verdicts; off, the mail of such senders is sent again.
    trustPassed: typeof settings.trustPassedSenders === "boolean" && settings.trustPassedSenders !== (here.settings.trustPassedSenders ?? false) ? settings.trustPassedSenders : null,
    // Like the other choices that keep mail on this computer: a file can switch it off, never on.
    newAccountsOff: settings.newAccountsAi === false && here.settings.newAccountsAi !== false,
    movesMail: (action === "junk" || action === "screening") && action !== here.settings.noVerdictAction && !kept ? action : null,
    observationOff: here.settings.observation && settings.observation === false,
    forwarding: forwardingAdded(mailboxes, here.settings.forwardingMailboxes ?? [], whiteListTrusts(entries)),
    sentRemoved:
      here.sentDefaults === undefined || here.settings.sentFoldersAdded === undefined || here.settings.sentFoldersRemoved === undefined
        ? []
        : sentFoldersRemoved(here.sentDefaults, before, taken),
    monitoredAdded: here.inboxes === undefined || here.settings.monitoredFoldersAdded === undefined ? [] : newlyMonitored(here.inboxes, before, taken),
    screeningSet: here.settings.screeningFolders === undefined ? [] : newScreeningFolders(before, taken),
    publicProviders,
  };
}

export type ImportMode = "merge" | "replace";

interface SkippedItem {
  /** What was skipped: "entry", "sentFolder", "monitoredFolder", "screeningFolder" or "scan". */
  kind: string;
  /** The entry value or folder path, "" for the record of a scan: its account says all. */
  item: string;
  /** The account reference that was not found, or "" when the folder is missing or not possible in its list. */
  account: string;
  /** True for a folder whose role in Thunderbird rules it out of its list, as on the settings page. */
  refused?: boolean;
  /** True for a black list entry of the user's own domain, which is never put on the black list. */
  ownDomain?: boolean;
  /** True for a black list entry of one of the user's own addresses, which is never put on the black list either. */
  ownAddress?: boolean;
  /** True when more than one account here has the reference: what belongs to one account is not guessed. */
  ambiguous?: boolean;
  /**
   * An address entry that no sender can have (see unmatchableAddress): longer than an address can be, or with an invisible
   * character, which `item` then shows as its code point.
   */
  unmatchable?: "too-long" | "hidden";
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

/** How many skipped items the result of an import names. The rest is counted, so that a large file cannot make the result too long to show. */
export const SKIPPED_SHOWN = 20;

/** The first SKIPPED_SHOWN skipped items, and how many more there are. */
export function firstSkipped(skipped: readonly SkippedItem[]): { skipped: SkippedItem[]; skippedMore: number } {
  return { skipped: skipped.slice(0, SKIPPED_SHOWN), skippedMore: Math.max(0, skipped.length - SKIPPED_SHOWN) };
}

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
  /** Replace only: replies to the user's own messages were sent here, and by the file's choice they are not any more. */
  repliesNever: boolean;
  /** Replace only: replies whose original message is not found were sent here, and by the file's choice they are not any more. */
  unfoundKept: boolean;
  /** Replace only: the file's choice to trust senders whose mail an AI service let pass, when it changed the one here. */
  trustPassed: boolean | null;
  /** Replace only: accounts added later asked AI services here, and by the file's choice they do not any more. */
  newAccountsOff: boolean;
  /** Replace only: the file's choice for mail without an AI verdict when it moves such mail and differs from the choice here. */
  movesMail: Exclude<NoVerdictAction, "leave"> | null;
  /** Replace only: observation mode was on here and the file switches it off. */
  observationOff: boolean;
  /** Replace only: the services of the file without an address (a backup leaves out one that is no address): enter it again. */
  addressMissing: string[];
  /** Replace only: the forwarding mailboxes the file added, marked when its white list trusts them, see ForwardingAdded. */
  forwarding: ForwardingAdded[];
  /** Replace only: the Sent folders here that the white list learned from and no longer does with the file. */
  sentRemoved: FolderRef[];
  /** Replace only: the folders whose new mail is checked with the file and was not before. */
  monitoredAdded: FolderRef[];
  /** Replace only: the screening folders the file set, each where an account had another one or none. */
  screeningSet: FolderRef[];
  /** Replace only: what the file did to the public mail providers, see PublicChanges. */
  publicProviders: PublicChanges;
  /**
   * For a merge that changed the lists: how to take it back exactly. The keys of the entries it added, and the
   * entries it replaced (they were on the other list) as they were before.
   */
  undo: ImportUndo | null;
}

interface ImportUndo {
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

interface ImportTarget {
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
   * The addresses of every identity here, for the rule that the user's own addresses and domain are never put on the
   * black list. Without them, the address of each account.
   */
  identities?: readonly string[];
  /** The public mail providers that the settings of a replacing file make effective. Without it, `publicDomains`. */
  publicDomainsOf?: PublicDomainsOf;
  /** The time of the import: the entries a merge adds are dated by it. */
  now: number;
  newId: () => string;
  /** True when an access point of this definition cannot work without a secret. */
  needsSecret: (definition: ExportedAccessPoint) => boolean;
  /** The checks of Save for an imported definition: the definition to use, and its problems. */
  checkAccessPoint: (definition: ExportedAccessPoint) => { definition: ExportedAccessPoint; problems: readonly string[] };
  /**
   * The route the scoring request of a service takes (routeOf in ai/presets), so that a service of the file that is a
   * service here on a tool hold keeps that hold. Without it, the stored address is compared.
   */
  routeOf?: (point: Pick<AccessPoint, "type" | "endpoint">) => string | null;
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
      newEntryScope: asOneOf(settings.newEntryScope, NEW_ENTRY_SCOPES, "file.settings.newEntryScope"),
      noVerdictAction: asOneOf(settings.noVerdictAction, NO_VERDICT_ACTIONS, "file.settings.noVerdictAction"),
      smart: asBoolean(settings.smart, "file.settings.smart"),
      cutoff: validateCutoff(settings.cutoff, "file.settings.cutoff"),
      // Bounded like every text of a file: the prompt goes with every message an AI service gets.
      // A file saved with the default prompt of an earlier version holds the default: it imports as the current one.
      prompt: currentPrompt(validatePrompt(fileString(settings.prompt, "file.settings.prompt"), "file.settings.prompt")),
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
      ...(settings.keepUnfoundReplies === undefined ? {} : { keepUnfoundReplies: asBoolean(settings.keepUnfoundReplies, "file.settings.keepUnfoundReplies") }),
      ...(settings.trustPassedSenders === undefined ? {} : { trustPassedSenders: asBoolean(settings.trustPassedSenders, "file.settings.trustPassedSenders") }),
      ...(settings.newAccountsAi === undefined ? {} : { newAccountsAi: asBoolean(settings.newAccountsAi, "file.settings.newAccountsAi") }),
      ...(settings.markJunkRead === undefined ? {} : { markJunkRead: asBoolean(settings.markJunkRead, "file.settings.markJunkRead") }),
      ...(settings.periodicCheck === undefined ? {} : { periodicCheck: asBoolean(settings.periodicCheck, "file.settings.periodicCheck") }),
      ...(settings.lockNewMail === undefined ? {} : { lockNewMail: asBoolean(settings.lockNewMail, "file.settings.lockNewMail") }),
      ...(settings.answerSeconds === undefined ? {} : { answerSeconds: validateAnswerSeconds(settings.answerSeconds, "file.settings.answerSeconds") }),
      ...(settings.language === undefined ? {} : { language: asOneOf<LanguageChoice>(settings.language, LANGUAGE_CHOICES, "file.settings.language") }),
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
      const type = asOneOf(point.type, ACCESS_POINT_TYPES, `${path}.type`);
      const endpoint = fileString(point.endpoint, `${path}.endpoint`);
      return {
        type,
        name: fileString(point.name, `${path}.name`),
        enabled: asBoolean(point.enabled, `${path}.enabled`),
        endpoint,
        model: importedModel(record, { type, endpoint, model: fileString(point.model, `${path}.model`) }),
        ...(point.effort === undefined ? {} : { effort: asOneOf(point.effort, EFFORTS, `${path}.effort`) }),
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
 * address, and items whose account is not found, or is more than one account here,
 * are skipped and reported (see accountResolver).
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
  // A service whose address a backup left out (it was no address, or could hold a key) comes switched off, and its address is entered again.
  const addressMissing: string[] = [];
  const definitions = file.accessPoints.map((definition, index) => {
    const left = definition.endpoint.trim() === "";
    const checked = context.checkAccessPoint(left ? { ...definition, enabled: false } : definition);
    const problems = checked.problems.filter((problem) => !(left && problem === "endpoint-invalid"));
    if (problems.length > 0) {
      throw new ValidationError(`file.accessPoints[${index}]: ${problems.join(", ")}`);
    }
    if (left && checked.definition.endpoint.trim() === "") {
      addressMissing.push(checked.definition.name);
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
    // Missing in a file of an earlier version: then what is set here stays.
    ...(file.settings.markJunkRead === undefined ? {} : { markJunkRead: file.settings.markJunkRead }),
    ...(file.settings.periodicCheck === undefined ? {} : { periodicCheck: file.settings.periodicCheck }),
    ...(file.settings.lockNewMail === undefined ? {} : { lockNewMail: file.settings.lockNewMail }),
    ...(file.settings.answerSeconds === undefined ? {} : { answerSeconds: file.settings.answerSeconds }),
    ...(file.settings.language === undefined ? {} : { language: file.settings.language }),
  } satisfies SettingsPatch);
  if (checked.invalid.length > 0) {
    throw new ValidationError(`file.settings: not valid: ${checked.invalid.join(", ")}`);
  }

  const resolve = accountResolver(context.accounts);
  /** The one account here a reference names, or the skipped item that says why there is none. */
  const accountOf = (reference: string, kind: string, item: string): string | SkippedItem => {
    const accountId = resolve.one(reference);
    if (accountId !== undefined) {
      return accountId;
    }
    return resolve.all(reference).length > 1 ? { kind, item, account: reference, ambiguous: true } : { kind, item, account: reference };
  };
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
    unfoundKept: false,
    trustPassed: null,
    newAccountsOff: false,
    movesMail: null,
    observationOff: false,
    addressMissing: [],
    forwarding: [],
    sentRemoved: [],
    monitoredAdded: [],
    screeningSet: [],
    publicProviders: NO_PUBLIC_CHANGES,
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
  // An entry is the user's own (source "identity", which the lists treat as one of the user's addresses or domains)
  // only when it is the white smart target of an identity here: a file cannot make a sender the user's own.
  const identityTargets = new Set<string>();
  const publicSets = mode === "replace" && context.publicDomainsOf !== undefined ? [context.publicDomains, context.publicDomainsOf(checked.settings)] : [context.publicDomains];
  for (const address of identities) {
    const sender = parseSender(address);
    if (sender === null) {
      continue;
    }
    for (const publicDomains of publicSets) {
      const smart = smartTarget(sender, publicDomains);
      identityTargets.add(`${smart.kind} ${smart.value}`);
    }
  }
  // Nor is one of the user's own addresses: mail in the user's name is only ever moved, as Block does with it.
  const ownAddresses = new Set(identities.flatMap((address) => normalizeAddress(address) ?? []));
  const imported: Entry[] = [];
  for (const fileEntry of file.entries) {
    const entry =
      fileEntry.source === "identity" && !(fileEntry.list === "white" && identityTargets.has(`${fileEntry.kind} ${fileEntry.value}`)) ? { ...fileEntry, source: "manual" as const } : fileEntry;
    if (entry.list === "black" && entry.kind === "domain" && own.has(entry.value)) {
      report.skipped.push({ kind: "entry", item: entry.value, account: "", ownDomain: true });
      continue;
    }
    if (entry.list === "black" && entry.kind === "address" && ownAddresses.has(entry.value)) {
      report.skipped.push({ kind: "entry", item: entry.value, account: "", ownAddress: true });
      continue;
    }
    // The checks of incoming mail: an address that no sender can have would look right on the list and never match.
    const unmatchable = entry.kind === "address" ? unmatchableAddress(entry.value) : null;
    if (unmatchable !== null) {
      report.skipped.push({ kind: "entry", item: shownHidden(entry.value), account: "", unmatchable });
      continue;
    }
    if (entry.scope === "all") {
      imported.push({ ...entry, scope: SCOPE_ALL });
      continue;
    }
    const accountId = accountOf(entry.scope.account, "entry", entry.value);
    if (typeof accountId === "string") {
      imported.push({ ...entry, scope: accountId });
    } else {
      report.skipped.push(accountId);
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

  const taken = takenFolders(file.settings, target.settings, {
    accounts: context.accounts,
    exists: (folder) => context.folders.has(folderKey(folder)),
    folderFacts: context.folderFacts,
    sentDefaults: context.sentDefaults,
    inboxes: context.inboxes,
  });
  report.skipped.push(...taken.skipped);
  // Protection, the installation time and other local state are kept: importing never
  // switches protection on.
  const patched = applySettingsPatch(checked.settings, taken.lists satisfies SettingsPatch).settings;
  // The choices to keep mail away from AI services come with the file for the accounts found here, and a choice made
  // here is never taken back by it: a restored backup sends nothing that either computer kept away.
  // A reference that more than one account here has keeps each of them away: a privacy choice is never guessed.
  let accountSwitches = patched.accountSwitches;
  for (const reference of file.settings.accountsWithoutAi ?? []) {
    const accountIds = resolve.all(reference);
    if (accountIds.length === 0 || report.withoutAi.includes(reference)) {
      continue;
    }
    for (const accountId of accountIds) {
      if (accountAsksAi({ accountSwitches }, accountId)) {
        accountSwitches = withAccountAi(accountSwitches, accountId, false);
      }
    }
    report.withoutAi.push(reference);
  }
  report.forwardNever = file.settings.forwardUnresolved === "never";
  report.repliesNever = file.settings.neverSendReplies === true && !target.settings.neverSendReplies;
  report.unfoundKept = file.settings.keepUnfoundReplies === true && !target.settings.keepUnfoundReplies && (file.settings.neverSendReplies === true || target.settings.neverSendReplies);
  // The choice to trust senders whose mail passed comes with the file, as the other choices of the AI pane do; a file of
  // an earlier version without it leaves the one here.
  const trustPassedSenders = file.settings.trustPassedSenders ?? patched.trustPassedSenders;
  report.trustPassed = trustPassedSenders !== target.settings.trustPassedSenders ? trustPassedSenders : null;
  report.newAccountsOff = file.settings.newAccountsAi === false && target.settings.newAccountsAi;
  // What starts acting on mail with the file is said: moving mail without a verdict, and the end of observation.
  const action = file.settings.noVerdictAction;
  report.movesMail = action !== "leave" && action !== target.settings.noVerdictAction ? action : null;
  report.observationOff = target.settings.observation && !file.settings.observation;
  report.addressMissing = addressMissing;
  // What the file changes for AI services that its other lines do not say: more mail judged by an original sender, and
  // fewer contacts learned. Both are named.
  report.sentRemoved = sentFoldersRemoved(context.sentDefaults, target.settings, patched);
  // The folders the file starts to act on are named too: mail checked in more folders, and the screening folders,
  // whose messages from before stay where they are.
  report.monitoredAdded = newlyMonitored(context.inboxes, target.settings, patched);
  report.screeningSet = newScreeningFolders(target.settings, patched);
  const settings: Settings = {
    ...patched,
    accountSwitches,
    forwardUnresolved: report.forwardNever ? "never" : patched.forwardUnresolved,
    neverSendReplies: file.settings.neverSendReplies === true || patched.neverSendReplies,
    // Like the replies to the user's own messages: kept on this computer when either computer keeps them.
    keepUnfoundReplies: file.settings.keepUnfoundReplies === true || patched.keepUnfoundReplies,
    trustPassedSenders,
    // Kept away from AI services when either computer keeps the mail of accounts added later away: a file never asks them again.
    newAccountsAi: file.settings.newAccountsAi !== false && patched.newAccountsAi,
  };

  // What complete scans read, only for the accounts and folders found here, and only for a reference that names one
  // account: the scan of one account never stands in for another.
  report.scanned = [];
  // An account here with an Inbox and no Sent folder is read by no record (see unscannedAccounts): not named as scanned.
  const noSent = withoutSentFolder(context.accounts.map((account) => account.id), resolveSentFolders(context.sentDefaults, patched), context.inboxes);
  for (const item of file.scanned ?? []) {
    const accountId = accountOf(item.account, "scan", "");
    if (typeof accountId !== "string") {
      // Two accounts of the file can have one reference: it is named once.
      if (!report.skipped.some((known) => known.kind === "scan" && known.account === item.account)) {
        report.skipped.push(accountId);
      }
      continue;
    }
    if (report.scanned.some((known) => known.accountId === accountId)) {
      continue;
    }
    const folders = item.folders.filter((path) => context.folders.has(folderKey({ accountId, path })));
    report.scanned.push({ accountId, folders });
    if (!noSent.includes(accountId) || folders.length > 0) {
      report.scannedAccounts.push(item.account);
    }
  }

  const replaced = entriesFromArray([]);
  for (const entry of imported) {
    const result = addEntry(replaced, entry, entry.addedAt);
    if (result === "added") {
      report.entriesAdded += 1;
    }
  }
  report.forwarding = forwardingAdded(settings.forwardingMailboxes, target.settings.forwardingMailboxes, whiteListTrusts(replaced.values()));
  // What the file does to the public mail providers, which decide whether a sender is listed alone or with the domain.
  report.publicProviders = publicChanges(
    context.publicDomains,
    context.publicDomainsOf?.(settings) ?? context.publicDomains,
    target.settings.smart && !settings.smart,
    replaced.values(),
  );

  // A service here held because an answer asked to use a tool gets no mail until it is edited and saved. A service of
  // the file with its type, route and model is the same service: it takes the hold, whatever its id, and only Save in
  // its editor clears it, so that restoring a backup never lets that service have mail again unreviewed.
  const routeOf = context.routeOf ?? ((point: Pick<AccessPoint, "type" | "endpoint">) => `${point.type} ${point.endpoint.trim()}`);
  const held = target.accessPoints.filter(onToolHold);
  const accessPoints: AccessPoint[] = definitions.map((definition) => {
    const route = routeOf(definition);
    const hold = route === null ? undefined : held.find((point) => point.type === definition.type && point.model.trim() === definition.model.trim() && routeOf(point) === route);
    return {
      id: context.newId(),
      type: definition.type,
      name: definition.name,
      enabled: definition.enabled,
      endpoint: definition.endpoint,
      model: definition.model,
      ...(definition.effort === undefined ? {} : { effort: definition.effort }),
      apiKey: "",
      auth: null,
      cooldownUntil: 0,
      // Keys must be entered again and ChatGPT sign-in repeated.
      needsAttention: hold !== undefined || context.needsSecret(definition),
      ...(hold === undefined ? {} : { hold: "tool" as const }),
      lastError: hold?.lastError ?? "",
    };
  });
  report.accessPoints = accessPoints.length;

  target.settings = settings;
  target.entries.clear();
  for (const [key, entry] of replaced) {
    target.entries.set(key, entry);
  }
  target.accessPoints = accessPoints;
  return report;
}
