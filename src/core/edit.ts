// Validation of edits that arrive from the settings page. The background applies
// them; the page never writes storage itself.

import { MAX_ADDRESS_LENGTH, normalizeAddress, normalizeDomain, registrableDomain, registrableDomainOf } from "./address";
import type { NewEntry } from "./lists";
import { uniqueFolders } from "./folders";
import { sameFolder } from "./ports";
import { roundScore } from "./score";
import {
  asArray,
  asBoolean,
  asFolderRef,
  asOneOf,
  asRecord,
  asString,
  ENTRY_KINDS,
  FORWARD_UNRESOLVED,
  LANGUAGE_CHOICES,
  LIST_NAMES,
  NEW_ENTRY_SCOPES,
  NO_VERDICT_ACTIONS,
  normalizeAddressList,
  normalizeDomainList,
  validateAnswerSeconds,
  validateCutoff,
  validatePrompt,
  ValidationError,
} from "./settings";
import { SCOPE_ALL } from "./types";
import type { EntryKind, FolderRef, ForwardUnresolved, LanguageChoice, NewEntryScope, NoVerdictAction, Settings } from "./types";

const FORWARD_LABEL_LIMIT = 40;

/** The lists of the settings that the page edits item by item. */
const VALUE_LISTS = ["publicDomainsAdded", "publicDomainsRemoved", "forwardingMailboxes", "serverDomains"] as const;
const FOLDER_LISTS = ["sentFoldersAdded", "sentFoldersRemoved", "monitoredFoldersAdded"] as const;
const LIST_OPERATIONS = ["add", "remove"] as const;
type ValueList = (typeof VALUE_LISTS)[number];
type FolderRefList = (typeof FOLDER_LISTS)[number];

/**
 * One change of one list, applied to the list as it is when the background applies it. A page knows a list only as it
 * was when it was drawn: a page that sent the whole list would take back what was changed since, here or elsewhere.
 * Values are normalized by the page. `screeningFolders` has one folder per account at most: null takes it off.
 */
export type ListChange =
  | { list: ValueList; change: (typeof LIST_OPERATIONS)[number]; value: string }
  | { list: FolderRefList; change: (typeof LIST_OPERATIONS)[number]; folder: FolderRef }
  | { list: "screeningFolders"; accountId: string; folder: FolderRef | null };

/** The settings a user can edit. Every key is optional. */
export interface SettingsPatch {
  observation?: boolean;
  newEntryScope?: NewEntryScope;
  noVerdictAction?: NoVerdictAction;
  smart?: boolean;
  periodicCheck?: boolean;
  markJunkRead?: boolean;
  lockNewMail?: boolean;
  language?: LanguageChoice;
  answerSeconds?: number;
  cutoff?: number;
  prompt?: string;
  publicDomainsAdded?: string[];
  publicDomainsRemoved?: string[];
  forwardingMailboxes?: string[];
  forwardLabels?: string[];
  forwardUnresolved?: ForwardUnresolved;
  serverDomains?: string[];
  neverSendReplies?: boolean;
  keepUnfoundReplies?: boolean;
  trustPassedSenders?: boolean;
  newAccountsAi?: boolean;
  sentFoldersAdded?: FolderRef[];
  sentFoldersRemoved?: FolderRef[];
  monitoredFoldersAdded?: FolderRef[];
  screeningFolders?: FolderRef[];
  /** Changes of single items, applied in order. Not together with a whole list in the same patch. */
  changes?: ListChange[];
}

/** The patch with its `changes` worked into whole lists, from the settings as they are now. */
function withChanges(current: Settings, patch: Record<string, unknown>): Record<string, unknown> {
  if (!("changes" in patch)) {
    return patch;
  }
  const { changes, ...rest } = patch;
  const lists: Partial<Pick<Settings, ValueList | FolderRefList | "screeningFolders">> = {};
  for (const raw of asArray(changes, "changes", asRecord)) {
    const list = asOneOf(raw.list, [...VALUE_LISTS, ...FOLDER_LISTS, "screeningFolders"] as const, "changes.list");
    if (list in rest) {
      throw new ValidationError(`changes: ${list} is in the patch as a whole too`);
    }
    if (list === "screeningFolders") {
      const accountId = asString(raw.accountId, "changes.accountId");
      const folder = raw.folder === null ? null : asFolderRef(raw.folder, "changes.folder");
      if (folder !== null && folder.accountId !== accountId) {
        throw new ValidationError("changes: the screening folder is in another account");
      }
      const others = (lists.screeningFolders ?? current.screeningFolders).filter((item) => item.accountId !== accountId);
      lists.screeningFolders = folder === null ? others : [...others, folder];
      continue;
    }
    const add = asOneOf(raw.change, LIST_OPERATIONS, "changes.change") === "add";
    if (list === "sentFoldersAdded" || list === "sentFoldersRemoved" || list === "monitoredFoldersAdded") {
      const folder = asFolderRef(raw.folder, "changes.folder");
      const others = (lists[list] ?? current[list]).filter((item) => !sameFolder(item, folder));
      lists[list] = add ? [...others, folder] : others;
      continue;
    }
    const value = asString(raw.value, "changes.value");
    const others = (lists[list] ?? current[list]).filter((item) => item !== value);
    lists[list] = add ? [...others, value] : others;
    // A domain is either added or removed, never both: the one it is put on now counts.
    const opposite = list === "publicDomainsAdded" ? "publicDomainsRemoved" : list === "publicDomainsRemoved" ? "publicDomainsAdded" : null;
    if (add && opposite !== null) {
      lists[opposite] = (lists[opposite] ?? current[opposite]).filter((item) => item !== value);
    }
  }
  return { ...rest, ...lists };
}

function folderList(value: unknown, path: string): FolderRef[] {
  const folders = asArray(value, path, asFolderRef);
  if (folders.some((item) => item.accountId === "" || item.path === "")) {
    throw new ValidationError(`${path}: a folder needs an account and a path`);
  }
  return uniqueFolders(folders);
}

function stringList(value: unknown, path: string): string[] {
  return asArray(value, path, asString);
}

/**
 * What a text typed into "Domains of your mail server" names: the registrable domain of the domain typed, or of the
 * address typed (a server seals with the mailbox's domain or with the domain above it). Refused: a text that names no
 * registrable domain ("invalid": a public suffix, a single label, an address literal), and a public mail provider
 * ("public", with the name the list of public providers holds), told by the host as typed and by its registrable
 * domain, as isPublic tells a sender: such a domain is nobody's own server, and naming it would say so of all of it.
 */
export function typedServerDomain(text: string, publicDomains: ReadonlySet<string>): { domain: string; refused?: undefined } | { refused: "invalid"; domain?: undefined } | { refused: "public"; domain: string } {
  const typed = normalizeDomain(text.slice(text.lastIndexOf("@") + 1));
  const domain = typed === null ? null : registrableDomainOf(typed);
  if (typed === null || domain === null) {
    return { refused: "invalid" };
  }
  if (publicDomains.has(typed) || publicDomains.has(domain)) {
    return { refused: "public", domain: publicDomains.has(typed) ? typed : domain };
  }
  return { domain };
}

/**
 * Applies a patch to a copy of the settings. Lists are normalized; items that are
 * not valid are left out and returned in `invalid`. A wrong type, an unknown key,
 * an empty prompt or a cutoff outside 0.00 to 1.00 throws. `changes` are applied to the lists `current` has.
 */
export function applySettingsPatch(current: Settings, patch: unknown): { settings: Settings; invalid: string[] } {
  const input = withChanges(current, asRecord(patch, "patch"));
  const settings: Settings = structuredClone(current);
  const invalid: string[] = [];

  for (const [key, value] of Object.entries(input)) {
    switch (key) {
      case "observation":
      case "smart":
      case "periodicCheck":
      case "markJunkRead":
      case "lockNewMail":
      case "neverSendReplies":
      case "keepUnfoundReplies":
      case "trustPassedSenders":
      case "newAccountsAi":
        settings[key] = asBoolean(value, key);
        break;
      case "language":
        settings.language = asOneOf<LanguageChoice>(value, LANGUAGE_CHOICES, key);
        break;
      case "newEntryScope":
        settings.newEntryScope = asOneOf(value, NEW_ENTRY_SCOPES, key);
        break;
      case "noVerdictAction":
        settings.noVerdictAction = asOneOf(value, NO_VERDICT_ACTIONS, key);
        break;
      case "forwardUnresolved":
        settings.forwardUnresolved = asOneOf<ForwardUnresolved>(value, FORWARD_UNRESOLVED, key);
        break;
      case "answerSeconds":
        settings.answerSeconds = validateAnswerSeconds(value, key);
        break;
      case "cutoff":
        settings.cutoff = roundScore(validateCutoff(value, key));
        break;
      case "prompt":
        settings.prompt = validatePrompt(value, key);
        break;
      case "publicDomainsAdded":
      case "publicDomainsRemoved": {
        const result = normalizeDomainList(stringList(value, key));
        invalid.push(...result.invalid);
        settings[key] = result.valid.sort();
        break;
      }
      case "serverDomains": {
        // Kept as registrable domains, which is what counts (see serverDomainsOf in core/authResults.ts), so that the
        // list shows what is trusted. A value without one (a public suffix, a single label, an address) names no
        // domain a server can sign with.
        const result = normalizeDomainList(stringList(value, key));
        invalid.push(...result.invalid);
        const domains = new Set<string>();
        for (const domain of result.valid) {
          const registrable = registrableDomainOf(domain);
          if (registrable === null) {
            invalid.push(domain);
          } else {
            domains.add(registrable);
          }
        }
        settings.serverDomains = [...domains].sort();
        break;
      }
      case "forwardingMailboxes": {
        const result = normalizeAddressList(stringList(value, key));
        invalid.push(...result.invalid);
        settings.forwardingMailboxes = result.valid.sort();
        break;
      }
      case "forwardLabels": {
        const labels = new Set<string>();
        for (const raw of stringList(value, key)) {
          const label = raw.trim();
          if (label === "") {
            continue;
          }
          if (label.length > FORWARD_LABEL_LIMIT || /[\r\n]/.test(label)) {
            invalid.push(label);
          } else {
            labels.add(label);
          }
        }
        settings.forwardLabels = [...labels];
        break;
      }
      case "sentFoldersAdded":
      case "sentFoldersRemoved":
      case "monitoredFoldersAdded":
        settings[key] = folderList(value, key);
        break;
      case "screeningFolders": {
        const folders = folderList(value, key);
        if (new Set(folders.map((folder) => folder.accountId)).size !== folders.length) {
          throw new ValidationError("screeningFolders: at most one folder per account");
        }
        settings.screeningFolders = folders;
        break;
      }
      default:
        throw new ValidationError(`patch: unknown setting ${key}`);
    }
  }

  // A domain is either added or removed, never both. The latest edit wins.
  if ("publicDomainsAdded" in input && !("publicDomainsRemoved" in input)) {
    const added = new Set(settings.publicDomainsAdded);
    settings.publicDomainsRemoved = settings.publicDomainsRemoved.filter((domain) => !added.has(domain));
  } else {
    const removed = new Set(settings.publicDomainsRemoved);
    settings.publicDomainsAdded = settings.publicDomainsAdded.filter((domain) => !removed.has(domain));
  }
  return { settings, invalid };
}

interface ManualEntryInput {
  list: unknown;
  /** Left out by the settings page: the kind then follows from the value. */
  kind?: unknown;
  value: unknown;
  scope: unknown;
}

/** A control or format character: invisible, or one that turns the text around it (a bidi override, a zero-width space). */
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}]/u;

/**
 * True for an address whose local part holds a control or format character. Mail never has such a sender (the address
 * of a message is looked up by what it shows, see parseSender and addressLike), so a list entry of it never matches,
 * while it looks like the address without the character.
 */
export function hidesCharacter(address: string): boolean {
  const at = address.lastIndexOf("@");
  return HIDDEN_CHARACTER.test(at === -1 ? address : address.slice(0, at));
}

/** The address with each control or format character written as its code point, such as [U+200B], so that it is seen. */
export function shownHidden(address: string): string {
  return address.replace(/[\p{Cc}\p{Cf}]/gu, (char) => `[U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`);
}

/**
 * Why an address of a list entry can never match the sender of a message, as the checks of incoming mail decide it
 * (parseSender): longer than an address can be, or with a control or format character in its local part. Null when
 * it can match.
 */
export function unmatchableAddress(address: string): "too-long" | "hidden" | null {
  if (address.length > MAX_ADDRESS_LENGTH) {
    return "too-long";
  }
  return hidesCharacter(address) ? "hidden" : null;
}

/**
 * The kind of a value typed by the user: with a name before an "@" it is an address,
 * anything else is a domain, also "@example.com".
 */
export function inferKind(raw: string): EntryKind {
  return raw.trim().lastIndexOf("@") > 0 ? "address" : "domain";
}

/**
 * An entry added by hand in settings. The scope is chosen explicitly. A domain is
 * stored as its registrable domain, because that is what senders are matched by.
 * Mistakes a user can make carry a code that the page translates. The domain of one of the user's own addresses
 * (`ownDomains`) is never put on the black list, and neither is one of those addresses (`ownAddresses`, normalized):
 * mail in the user's own name is only ever moved, as Block does with it.
 */
export function manualEntry(
  input: ManualEntryInput,
  accountIds: readonly string[],
  ownDomains: ReadonlySet<string> = new Set(),
  ownAddresses: ReadonlySet<string> = new Set(),
): NewEntry {
  const list = asOneOf(input.list, LIST_NAMES, "list");
  const raw = asString(input.value, "value");
  const kind = input.kind === undefined ? inferKind(raw) : asOneOf(input.kind, ENTRY_KINDS, "kind");
  const scope = asString(input.scope, "scope");
  if (scope !== SCOPE_ALL && !accountIds.includes(scope)) {
    throw new ValidationError("scope: unknown account", "account-unknown");
  }
  let value: string | null;
  if (kind === "address") {
    value = normalizeAddress(raw);
    if (value === null || unmatchableAddress(value) === "too-long") {
      throw new ValidationError("value: not an email address", "entry-invalid");
    }
    // The checks of incoming mail: an entry that holds an invisible character would look right and never match.
    if (hidesCharacter(value)) {
      throw new ValidationError("value: an invisible character in the address", "address-hidden");
    }
    if (list === "black" && ownAddresses.has(value)) {
      throw new ValidationError("value: one of your own addresses", "own-address");
    }
  } else {
    const domain = normalizeDomain(raw);
    if (domain === null) {
      throw new ValidationError("value: not a domain", "entry-invalid");
    }
    value = registrableDomain(domain);
    if (list === "black" && ownDomains.has(value)) {
      throw new ValidationError("value: the domain of one of your own addresses", "own-domain");
    }
  }
  return { list, kind, value, scope, source: "manual" };
}
