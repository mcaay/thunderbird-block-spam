// White list learning from recipients and identities. Headers only, no AI.

import { isPublic, ownDomains, parseSender, smartTarget } from "./address";
import { checkSender } from "./authResults";
import { addEntry, entryKey, liftDeciding, senderEntries } from "./lists";
import type { EntryMap } from "./lists";
import type { KeyValueStore } from "./ports";
import type { AppState } from "./state";
import { SCOPE_ALL } from "./types";
import type { FolderRef, MessageInfo, Scope, Sender, Target } from "./types";

export interface LearnContext {
  entries: EntryMap;
  publicDomains: ReadonlySet<string>;
  /** The user's own addresses, normalized. */
  ownAddresses: ReadonlySet<string>;
  /** Account of the sent message. */
  accountId: string;
  /** Scope of new entries: "all" or the account id, from the "new entries" setting. */
  scope: Scope;
  source: "sent" | "scan";
  now: number;
}

type LearnStatus =
  | "added" // a new white list entry
  | "replaced" // a black list entry with the same key was replaced
  | "known" // the white list entry already existed
  | "own" // one of the user's own addresses
  | "manual-block" // a manual black list entry covers the recipient
  | "invalid"; // not an address

/**
 * Learns one recipient. A manual black list entry for the address or for its domain
 * (scoped to all or to the account) blocks learning. In every other case the smart
 * target is whitelisted.
 */
export function learnRecipient(ctx: LearnContext, rawAddress: string): LearnStatus {
  const recipient = parseSender(rawAddress);
  if (recipient === null) {
    return "invalid";
  }
  if (ctx.ownAddresses.has(recipient.address)) {
    return "own";
  }
  if ([...senderEntries(ctx.entries, recipient, ctx.accountId).values()].some((entry) => entry.list === "black" && entry.source === "manual")) {
    return "manual-block";
  }
  const target = smartTarget(recipient, ctx.publicDomains);
  const result = addEntry(
    ctx.entries,
    { list: "white", kind: target.kind, value: target.value, scope: ctx.scope, source: ctx.source },
    ctx.now,
  );
  // The user's own correspondence outranks an AI verdict, also one with another key
  // that would still decide this recipient: an account-scoped entry while new entries
  // are shared, or an address entry from when the domain was public. Manual blocks
  // were excluded above and are never touched.
  const removed = liftDeciding(ctx.entries, recipient, ctx.accountId, (entry) => entry.list !== "white" && entry.source === "ai").length > 0;
  if (result === "added") {
    return "added";
  }
  if (result === "moved" || removed) {
    return "replaced";
  }
  return "known";
}

interface LearnSummary {
  /** New or replaced white list entries. */
  changed: number;
}

/**
 * The addresses of the To, Cc and Bcc recipients of a sent message, by Thunderbird's parser (`parse`), and the first
 * failure of the parser (an exception, not a value that holds no address), or null.
 */
export async function recipientsOf(
  message: Pick<MessageInfo, "recipients" | "ccList" | "bccList">,
  parse: (raw: string) => Promise<string[]>,
): Promise<{ addresses: string[]; unreadable: { error: unknown } | null }> {
  const addresses: string[] = [];
  let unreadable: { error: unknown } | null = null;
  for (const raw of [...message.recipients, ...message.ccList, ...message.bccList]) {
    if (raw.trim() === "") {
      continue;
    }
    try {
      addresses.push(...(await parse(raw)));
    } catch (error) {
      unreadable ??= { error };
    }
  }
  return { addresses, unreadable };
}

/** learnRecipients for a message the user sent from an account, into the scope of new entries. */
export function learnRecipientsOf(
  state: Pick<AppState, "entries" | "publicDomains" | "newEntryScope">,
  own: ReadonlySet<string>,
  accountId: string,
  source: LearnContext["source"],
  now: number,
  addresses: readonly string[],
): LearnSummary {
  return learnRecipients({ entries: state.entries, publicDomains: state.publicDomains, ownAddresses: own, accountId, scope: state.newEntryScope(accountId), source, now }, addresses);
}

export function learnRecipients(ctx: LearnContext, rawAddresses: readonly string[]): LearnSummary {
  let changed = 0;
  for (const raw of rawAddresses) {
    const status = learnRecipient(ctx, raw);
    if (status === "added" || status === "replaced") {
      changed += 1;
    }
  }
  return { changed };
}

/**
 * The headers a receiving server writes when it delivers a message to a mailbox: the address it was delivered to, the
 * checks of the sender (also SPF alone and ARC) and the marks of a spam filter. The copy a mail program keeps of a
 * message it sent carries none of them; a copy that holds one came in from outside. Received lines are not among
 * them: many servers keep them on mail the user submitted.
 */
const DELIVERY_HEADERS = ["delivered-to", "x-original-to", "authentication-results", "received-spf", "arc-seal", "arc-authentication-results", "x-spam-status", "x-spam-flag"] as const;

/** Exchange's mark of a message it took in from outside without a sign-in, which it writes on delivery only. */
const EXCHANGE_AUTH_AS = "x-ms-exchange-organization-authas";

/** True when headers show that a receiving server delivered the message (see DELIVERY_HEADERS). */
export function deliveredBy(headers: Record<string, string[]>): boolean {
  return (
    DELIVERY_HEADERS.some((name) => (headers[name] ?? []).some((value) => value.trim() !== "")) ||
    (headers[EXCHANGE_AUTH_AS] ?? []).some((value) => value.trim().toLowerCase() === "anonymous")
  );
}

/**
 * True for a message that a mail program or a server wrote by itself: an automatic reply or notice (an Auto-Submitted
 * value other than "no", RFC 3834) or a return receipt (a multipart/report of report-type disposition-notification).
 * The user did not write it to its recipients, so it teaches nothing.
 */
export function automatic(headers: Record<string, string[]>): boolean {
  const submitted = (headers["auto-submitted"] ?? []).some((value) => {
    const keyword = (value.replace(/\([^()]*\)/g, " ").split(";")[0] ?? "").trim().toLowerCase();
    return keyword !== "" && keyword !== "no";
  });
  const receipt = (headers["content-type"] ?? []).some(
    (value) => /^\s*multipart\/report\s*(;|$)/i.test(value) && /;\s*report-type\s*=\s*"?disposition-notification"?\s*(;|$)/i.test(value),
  );
  return submitted || receipt;
}

/**
 * Every author of a message by its From header: the mailboxes of every value of From in its headers, by Thunderbird's
 * parser, or, when the headers hold no From, those of Thunderbird's author of the message (`author`). That author
 * keeps only the first mailbox of a From that names several, so it can tell that a message is not the user's, never
 * that it is. A value that names no mailbox is an author nobody can tell (null). Rejects when the parser fails.
 */
export async function fromAuthors(headers: Record<string, string[]>, author: string, parse: (raw: string) => Promise<string[]>): Promise<(Sender | null)[]> {
  const values = (headers["from"] ?? []).filter((value) => value.trim() !== "");
  const authors: (Sender | null)[] = [];
  for (const raw of values.length > 0 ? values : [author]) {
    if (raw.trim() === "") {
      continue;
    }
    const mailboxes = await parse(raw);
    authors.push(...(mailboxes.length > 0 ? mailboxes.map(parseSender) : [null]));
  }
  return authors;
}

/** What tells whether a copy in a Sent folder is the user's own. */
export interface SentCopyContext {
  /** The user's own addresses, normalized. */
  own: ReadonlySet<string>;
  publicDomains: ReadonlySet<string>;
  /** The server that writes the Authentication-Results of the copy's account (AuthServMemory.usual), and how many it usually writes. */
  usualId: string | null;
  usualCount: number;
}

/**
 * Whether a copy in a Sent folder counts as written by the user, so that its recipients may be learned: every author
 * is one of the user's addresses or at a domain of the user's own (not at a public provider), since a server rule or
 * an address with a tag can file someone else's mail there. A copy that a receiving server delivered (it carries one of
 * DELIVERY_HEADERS) came in from outside, where anybody can write a From: it counts only when every author is one of
 * the user's addresses and the account's own server verified it, so that a message forged in the user's name or a
 * colleague's mail filed in Sent teaches nothing. An automatic reply or a return receipt (see automatic) teaches
 * nothing either. `authors` are those Thunderbird's author of the copy gives; `every`, when given, reads every author
 * of its From from the headers (see fromAuthors), and those decide. `headers` is read only when the authors allow the
 * copy to count, and rejects when the headers cannot be read; `every` rejects when the parser fails.
 * "pending": a delivered copy of the user's own addresses while the account's server is not learned yet, whose header
 * can neither verify it nor refuse it now: it waits for the server (see PendingSentCopies).
 */
export async function sentByUser(
  authors: readonly (Sender | null)[],
  headers: () => Promise<Record<string, string[]>>,
  context: SentCopyContext,
  every?: (headers: Record<string, string[]>) => Promise<readonly (Sender | null)[]>,
): Promise<boolean | "pending"> {
  const { own } = context;
  const mine = usersSender(own, context.publicDomains);
  if (authors.length === 0 || !authors.every(mine)) {
    return false;
  }
  const read = await headers();
  const all = every === undefined ? authors : await every(read);
  if (all.length === 0 || !all.every(mine) || automatic(read)) {
    return false;
  }
  if (!deliveredBy(read)) {
    return true;
  }
  if (!all.every((author) => author !== null && own.has(author.address))) {
    return false;
  }
  if (context.usualId === null) {
    return "pending";
  }
  return all.every((author) => author !== null && checkSender(read["authentication-results"], author, true, context.usualId, context.usualCount).kind === "verified");
}

/**
 * sentByUser for a copy in a Sent folder of an account, with what is known now of the server of that account, by every
 * author of its From header (see fromAuthors): Thunderbird's author of the copy (`author`) only tells, without a read,
 * that it is not the user's. Rejects when the parser fails or the headers cannot be read. "pending" as for sentByUser.
 */
export async function sentCopyByUser(
  state: Pick<AppState, "publicDomains" | "authServ">,
  own: ReadonlySet<string>,
  accountId: string,
  author: string,
  headers: () => Promise<Record<string, string[]>>,
  parse: (raw: string) => Promise<string[]>,
): Promise<boolean | "pending"> {
  const first = author.trim() === "" ? [] : (await parse(author)).map(parseSender);
  return sentByUser(first, headers, { own, publicDomains: state.publicDomains, usualId: state.authServ.usual(accountId), usualCount: state.authServ.usualCount(accountId) }, (read) =>
    fromAuthors(read, author, parse),
  );
}

/**
 * Whether Thunderbird's author of a copy in a Sent folder names only the user: one of the user's addresses, or an
 * address at a domain of the user's own (not at a public provider). What Thunderbird holds of every copy without
 * asking the server of its account: no header is read. Rejects when the parser fails.
 */
export async function authoredByUser(
  state: Pick<AppState, "publicDomains">,
  own: ReadonlySet<string>,
  author: string,
  parse: (raw: string) => Promise<string[]>,
): Promise<boolean> {
  const authors = author.trim() === "" ? [] : (await parse(author)).map(parseSender);
  return authors.length > 0 && authors.every(usersSender(own, state.publicDomains));
}

/** Whether a sender is the user: one of the user's addresses, or an address at a domain of the user's own. */
function usersSender(own: ReadonlySet<string>, publicDomains: ReadonlySet<string>): (sender: Sender | null) => sender is Sender {
  const domains = ownDomainsOf(own, publicDomains);
  return (sender: Sender | null): sender is Sender => sender !== null && (own.has(sender.address) || (!isPublic(sender, publicDomains) && domains.has(sender.domain)));
}

/** ownDomains, kept per set of the user's addresses while the public domains stay the same: a scan asks for every message. */
const knownOwnDomains = new WeakMap<ReadonlySet<string>, { publicDomains: ReadonlySet<string>; domains: ReadonlySet<string> }>();

function ownDomainsOf(own: ReadonlySet<string>, publicDomains: ReadonlySet<string>): ReadonlySet<string> {
  const known = knownOwnDomains.get(own);
  if (known !== undefined && known.publicDomains === publicDomains) {
    return known.domains;
  }
  const domains = ownDomains(own, publicDomains);
  knownOwnDomains.set(own, { publicDomains, domains });
  return domains;
}

/**
 * Adds the user's own addresses as smart targets (source identity, scope all)
 * whenever no entry with that key exists yet in either list. Neither an own address nor the domain of an own address
 * at a domain of its own is ever on the black list: a black entry for it, of any scope (one written before this rule,
 * or imported), is removed and the identity entry takes its place, so that the user's own mail and the user's
 * colleagues and own devices are not cut off.
 */
export function syncIdentities(
  entries: EntryMap,
  ownAddresses: Iterable<string>,
  publicDomains: ReadonlySet<string>,
  now: number,
): number {
  let added = 0;
  for (const raw of ownAddresses) {
    const own = parseSender(raw);
    if (own === null) {
      continue;
    }
    const target = smartTarget(own, publicDomains);
    for (const [key, entry] of entries) {
      const blocksOwn = entry.kind === "address" ? entry.value === own.address : target.kind === "domain" && entry.value === target.value;
      if (entry.list === "black" && blocksOwn) {
        entries.delete(key);
        if (key !== entryKey(target.kind, target.value, SCOPE_ALL)) {
          added += 1;
        }
      }
    }
    if (entries.has(entryKey(target.kind, target.value, SCOPE_ALL))) {
      continue;
    }
    addEntry(
      entries,
      { list: "white", kind: target.kind, value: target.value, scope: SCOPE_ALL, source: "identity" },
      now,
    );
    added += 1;
  }
  return added;
}

/** How many Sent copies wait for the server of their account at most: the oldest goes first. */
export const PENDING_SENT_LIMIT = 200;
/** How many recipients of one waiting copy are held at most. */
const PENDING_TARGETS = 100;

/**
 * A copy in a Sent folder that waits for the server of its account (see sentByUser): what finds it again (as a log
 * entry does: account, Message-ID, its identity and folder) and digests of the smart targets of its recipients.
 */
export interface PendingSentCopy {
  accountId: string;
  messageId: string;
  /** Its identity (see processedId). */
  copy: string;
  folder: FolderRef | null;
  /** Digests of the smart targets of its recipients, by kind and value: the record holds no address itself. */
  targets: string[];
}

/** A digest of a smart target (two FNV-1a hashes, 64 bits). */
function targetDigest(kind: Target["kind"], value: string): string {
  const text = `${kind} ${value}`;
  let first = 0x811c9dc5;
  let second = 0x050c5d1f;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x01000193) >>> 0;
  }
  return first.toString(16).padStart(8, "0") + second.toString(16).padStart(8, "0");
}

const isText = (value: unknown, limit: number): value is string => typeof value === "string" && value.length <= limit;

function isPendingCopy(value: unknown): value is PendingSentCopy {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const item = value as Record<string, unknown>;
  const folder = item["folder"] as Record<string, unknown> | null | undefined;
  return (
    isText(item["accountId"], 255) &&
    isText(item["messageId"], 1000) &&
    isText(item["copy"], 1000) &&
    (folder === null || (typeof folder === "object" && !Array.isArray(folder) && isText(folder["accountId"], 255) && isText(folder["path"], 4096))) &&
    Array.isArray(item["targets"]) &&
    item["targets"].length <= PENDING_TARGETS &&
    item["targets"].every((target) => typeof target === "string" && /^[0-9a-f]{16}$/.test(target))
  );
}

/**
 * The Sent copies of the user's own addresses that a receiving server delivered while the server of their account was
 * not learned yet, so that its header could neither verify nor refuse them. Their recipients are not on the white
 * list, and their mail is not sent to AI services automatically (holds) until the copy is decided again once the
 * server is learned. At most PENDING_SENT_LIMIT copies, stored under their own key; "Learn the server again" clears
 * them. Stored data that does not validate is left out.
 */
export class PendingSentCopies {
  private copies: PendingSentCopy[];
  private held = new Set<string>();

  constructor(
    private readonly store: KeyValueStore | null,
    private readonly key: string,
    raw: unknown,
  ) {
    this.copies = Array.isArray(raw) ? raw.filter(isPendingCopy).slice(-PENDING_SENT_LIMIT) : [];
    this.refresh();
  }

  /** The copies that wait, oldest first. */
  all(): readonly PendingSentCopy[] {
    return this.copies;
  }

  /** Whether a copy that waits names the sender: its address, or its registrable domain, is the smart target of a recipient. */
  holds(sender: Sender): boolean {
    return this.held.size > 0 && (this.held.has(targetDigest("address", sender.address)) || this.held.has(targetDigest("domain", sender.domain)));
  }

  /** Keeps a copy that waits, with the smart targets of its recipients, in place of an earlier record of it. */
  async add(copy: Omit<PendingSentCopy, "targets">, targets: readonly Target[]): Promise<void> {
    const digests = [...new Set(targets.map((target) => targetDigest(target.kind, target.value)))].slice(0, PENDING_TARGETS);
    const kept = this.copies.filter((item) => item.copy !== copy.copy);
    const next = { accountId: copy.accountId, messageId: copy.messageId, copy: copy.copy, folder: copy.folder === null ? null : { ...copy.folder }, targets: digests };
    await this.save([...kept, next].slice(-PENDING_SENT_LIMIT));
  }

  /** Forgets the copies that were decided, by their identity. */
  async remove(copies: readonly string[]): Promise<void> {
    if (copies.length > 0) {
      await this.save(this.copies.filter((item) => !copies.includes(item.copy)));
    }
  }

  /** Forgets every copy ("Learn the server again"). */
  async clear(): Promise<void> {
    if (this.copies.length > 0) {
      await this.save([]);
    }
  }

  /**
   * Takes the copies in memory at once, then stores them: a scan and a watch can change the record at the same time,
   * and each write then carries every change made before it. A write that fails leaves the copies held in memory,
   * and the next change stores them.
   */
  private async save(copies: PendingSentCopy[]): Promise<void> {
    this.copies = copies;
    this.refresh();
    await this.store?.set({ [this.key]: copies });
  }

  private refresh(): void {
    this.held = new Set(this.copies.flatMap((item) => item.targets));
  }
}

/** The smart targets of the recipients of a copy that waits, without the user's own addresses. */
export function pendingTargets(addresses: readonly string[], own: ReadonlySet<string>, publicDomains: ReadonlySet<string>): Target[] {
  return addresses.flatMap((raw) => {
    const recipient = parseSender(raw);
    return recipient === null || own.has(recipient.address) ? [] : [smartTarget(recipient, publicDomains)];
  });
}
