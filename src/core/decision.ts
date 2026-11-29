// The decision for one incoming message (design section 5.2).

import { RELAY_BRANDS, RELAY_SERVICES } from "../data/relayServices";
import { addressLike, isPublic, normalizeAddress, parseSender, smartTarget } from "./address";
import { authSample, checkSender, explicitFailure } from "./authResults";
import { isAvailable, runChain, verdictHolds } from "./chain";
import type { ChainResult, Verdict } from "./chain";
import { accountAsksAi, accountProtected, resolveSentFolders } from "./folders";
import { forwardKeptAway, resolveEffectiveSender } from "./forward";
import type { EffectiveSender } from "./forward";
import { DELIVERY_HEADERS, learnRecipients, recipientsOf, sentByUser } from "./learning";
import type { SentCopyContext } from "./learning";
import { aiListedAnotherAddress, entryKey, keyOf, matchSender } from "./lists";
import type { EntryMap } from "./lists";
import { neverBlockedDomains } from "./logAction";
import { logEntry } from "./log";
import { processedId } from "./processed";
import { MoveCancelled, moveMessages } from "./move";
import { buildPayload, MAX_BODY_MESSAGE_SIZE, SAMPLE_PAYLOAD } from "./payload";
import type { AiPort, MailPort, MimePart, SendGuard } from "./ports";
import { ReadTimedOut, sameFolder } from "./ports";
import { forwardResolution, reserveThenCheck, TryCounter } from "./recent";
import { isSpam } from "./score";
import type { AppState } from "./state";
import type { AccessPoint, Action, Entry, FolderRef, LogEntry, MessageInfo, Outcome, Sender, Target } from "./types";

/** Reason codes written to the log. The settings page translates them. */
export const REASONS = {
  whiteAddress: "white-address",
  whiteDomain: "white-domain",
  blackAddress: "black-address",
  blackDomain: "black-domain",
  aiAbove: "ai-above",
  /** Scored as spam, but the receiving server could not verify the sender: nothing is put on the black list. */
  aiUnverified: "ai-unverified",
  /** Scored as spam, but the headers could not be read: nothing is put on the black list. */
  aiUnread: "ai-unread",
  /** Scored as spam, but no header of the account's server verifies senders: nothing is put on the black list. */
  aiNoHeader: "ai-no-header",
  /** Scored as spam, but the verification does not come from the account's server: nothing is put on the black list. */
  aiForeign: "ai-foreign",
  /** Scored as spam, but earlier mail of the sender passed: only the message is moved. */
  aiPassedBefore: "ai-passed-before",
  /** Scored as spam, but the sender carries messages of other people: only the message is moved. */
  aiRelay: "ai-relay",
  /** Scored as spam, but the original sender of a forwarded message cannot be verified: only the message is moved. */
  aiForward: "ai-forward",
  aiBelow: "ai-below",
  noAi: "no-ai",
  /** The user keeps the mail of this account away from AI services. */
  aiOffAccount: "ai-off-account",
  aiFailed: "ai-failed",
  /** Scoring is paused: the most messages an hour were sent already. */
  aiLimit: "ai-limit",
  /** The receiving server says the sender on the white list was forged: the message is not trusted and not sent. */
  senderFailed: "sender-failed",
  /** Encrypted mail is never sent to an AI service. */
  encrypted: "encrypted",
  /**
   * Whether the message is encrypted, or who sent it, could not be told three times, or its text could not be read in
   * time three times: it is left where it is and never sent.
   */
  unreadable: "unreadable",
  /** From names several authors, one of them on a list: the message is not sent, stays where it is, and nobody is listed. */
  severalAuthors: "several-authors",
  /** The original sender of a wrapped forward cannot be found, and the user keeps such mail from AI services. */
  forwardUnresolved: "forward-unresolved",
  /** A reply to a message of the user's own from a sender on neither list, and the user keeps such replies from AI services. */
  replyToOwn: "reply-to-own",
  /** Whether the message answers one of the user's own could not be checked three times, and the user keeps such replies from AI services. */
  replyUnchecked: "reply-unchecked",
  senderUnparsed: "sender-unparsed",
  noJunkFolder: "no-junk-folder",
  noScreeningFolder: "no-screening-folder",
  moveFailed: "move-failed",
  whitelisted: "whitelisted",
} as const;

/** The From of the text sent to an AI service when no address can be read from it. */
const NO_READABLE_ADDRESS = "(no readable address)";

/** The text sent to an AI service, or why it is never sent. */
interface Payload {
  text: string;
  /**
   * Null: the text may be sent. "encrypted": the message is encrypted, and nothing is sent. "unreadable": whether it
   * is encrypted cannot be told, or Thunderbird did not give its text in time, and nothing is sent either.
   */
  withheld: "encrypted" | "unreadable" | null;
}

/** The first line of an OpenPGP message in ASCII armor. */
const PGP_ARMOR = "-----BEGIN PGP MESSAGE-----";

type Encryption = "encrypted" | "plain" | "unreadable";

/**
 * The values of the parameters of a Content-Type value, by lowercased name, unquoted, read left to right in one pass.
 * Null when they cannot be read: an unterminated quote, a comment, text after a quoted value, or a parameter in the
 * split or encoded form of RFC 2231 ("smime-type*0=").
 */
function contentTypeParameters(type: string): Map<string, string[]> | null {
  const parameters = new Map<string, string[]>();
  const length = type.length;
  let index = type.indexOf(";");
  if (index < 0) {
    return parameters;
  }
  index += 1;
  while (index < length) {
    let name = "";
    while (index < length && type.charAt(index) !== "=" && type.charAt(index) !== ";") {
      const char = type.charAt(index);
      if (char === "(" || char === '"') {
        return null;
      }
      name += char;
      index += 1;
    }
    if (index >= length || type.charAt(index) === ";") {
      // A part without a value says nothing.
      index += 1;
      continue;
    }
    index += 1;
    name = name.trim().toLowerCase();
    if (name.includes("*")) {
      return null;
    }
    while (index < length && /\s/.test(type.charAt(index))) {
      index += 1;
    }
    let value = "";
    if (type.charAt(index) === '"') {
      index += 1;
      let closed = false;
      while (index < length) {
        const char = type.charAt(index);
        if (char === "\\" && index + 1 < length) {
          value += type.charAt(index + 1);
          index += 2;
        } else if (char === '"') {
          closed = true;
          index += 1;
          break;
        } else {
          value += char;
          index += 1;
        }
      }
      if (!closed) {
        return null;
      }
      for (; index < length && type.charAt(index) !== ";"; index += 1) {
        if (!/\s/.test(type.charAt(index))) {
          return null;
        }
      }
    } else {
      for (; index < length && type.charAt(index) !== ";"; index += 1) {
        const char = type.charAt(index);
        if (char === "(" || char === '"') {
          return null;
        }
        value += char;
      }
    }
    index += 1;
    const clean = value.trim().toLowerCase();
    const values = parameters.get(name);
    if (values === undefined) {
      parameters.set(name, [clean]);
    } else {
      values.push(clean);
    }
  }
  return parameters;
}

/** The media type of a Content-Type value, lowercased: "text/plain" of "text/plain; charset=utf-8". */
function mediaType(type: string): string {
  return (/^\s*([^;\s(]*)/.exec(type)?.[1] ?? "").toLowerCase();
}

/** The parameter of a file name, plain or in the forms of RFC 2231 (split with "*0=", encoded with "*="). */
const FILE_NAME_PARAMETER = /(?:^|;)\s*((?:file)?name)(?:\*(\d{1,3}))?(\*)?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/gi;

/**
 * The file names a Content-Type ("name") or Content-Disposition ("filename") value gives, lowercased, read
 * leniently: quoted or not, split and encoded as RFC 2231 allows. Nothing is refused, so that an ordinary attachment
 * with an encoded name is never taken for one that cannot be read.
 */
function fileNames(value: string): string[] {
  const names = new Map<string, Map<number, string>>();
  for (const match of value.slice(0, 20000).matchAll(FILE_NAME_PARAMETER)) {
    const base = (match[1] ?? "").toLowerCase();
    const part = match[2] === undefined ? -1 : Number(match[2]);
    let text = match[4] === undefined ? (match[5] ?? "").trim() : match[4].replace(/\\(.)/g, "$1");
    if (match[3] !== undefined) {
      // charset'language'percent-encoded, the charset and the language only on the first part.
      if (part <= 0) {
        text = text.replace(/^[^']*'[^']*'/, "");
      }
      text = text.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    }
    // "filename*=" stands next to a plain "filename=" as a name of its own; the parts of a split name join.
    const key = part < 0 && match[3] !== undefined ? `${base}*` : base;
    const parts = names.get(key) ?? new Map<number, string>();
    if (!parts.has(part)) {
      parts.set(part, text);
    }
    names.set(key, parts);
  }
  return [...names.values()].map((parts) => [...parts].sort(([a], [b]) => a - b).map(([, text]) => text).join("").trim().toLowerCase());
}

/** A file of S/MIME enveloped data, as some programs send it: application/octet-stream named "smime.p7m". */
function namesP7m(names: readonly string[]): boolean {
  return names.some((name) => name.replace(/["'\s.]+$/, "").endsWith(".p7m"));
}

/**
 * What a Content-Type says: OpenPGP/MIME and S/MIME with enveloped data (or no smime-type) are encrypted, signed-only
 * S/MIME says so in its parsed parameters. An S/MIME part whose kind cannot be told (an unknown, repeated or
 * unreadable smime-type, or compressed data, which can hold anything) is unreadable. `names`: the file names of the
 * part, of which one ending in ".p7m" makes application/octet-stream encrypted.
 */
function typeEncryption(type: string, names: readonly string[] = []): Encryption {
  const media = mediaType(type);
  if (media === "multipart/encrypted" || media === "application/pgp-encrypted") {
    return "encrypted";
  }
  if (media === "application/octet-stream") {
    return namesP7m([...names, ...fileNames(type)]) ? "encrypted" : "plain";
  }
  if (media !== "application/pkcs7-mime" && media !== "application/x-pkcs7-mime") {
    return "plain";
  }
  const parameters = contentTypeParameters(type);
  if (parameters === null) {
    return "unreadable";
  }
  const kinds = new Set(parameters.get("smime-type") ?? []);
  if (kinds.size === 0) {
    // Without an smime-type the content is taken to be enveloped.
    return "encrypted";
  }
  const [kind] = kinds;
  if (kinds.size > 1) {
    return "unreadable";
  }
  if (kind === "enveloped-data" || kind === "authenveloped-data") {
    return "encrypted";
  }
  return kind === "signed-data" || kind === "certs-only" ? "plain" : "unreadable";
}

/**
 * What every Content-Type of one part says together (the values of its headers and the type Thunderbird parsed),
 * with its file names: "encrypted" when one of them says so; "unreadable" when one cannot be read or they name
 * different media types, so that a plain first value never hides an encrypted one; "plain" otherwise. A value
 * without parameters next to one of the same media type with parameters is that value without its detail, as
 * Thunderbird reports a type, and adds nothing; message/rfc822 next to another type is the envelope of a message
 * whose own header gives the other, and application/octet-stream next to another type is that type unnamed (each is
 * still read, so that a .p7m file counts). An "x-" type is its registered one ("application/x-pkcs7-mime").
 */
function typesEncryption(types: readonly string[], names: readonly string[]): Encryption {
  const values = types.map((type) => type.trim().toLowerCase()).filter((type) => type !== "");
  const kind = (type: string): string => mediaType(type).replace("/x-", "/");
  const detailed = new Set(values.filter((type) => type.includes(";")).map(kind));
  const telling = values.filter((type) => type.includes(";") || !detailed.has(kind(type)));
  let result: Encryption = "plain";
  for (const type of telling) {
    const said = typeEncryption(type, names);
    if (said === "encrypted") {
      return "encrypted";
    }
    if (said === "unreadable") {
      result = "unreadable";
    }
  }
  const media = new Set(telling.map(kind));
  for (const generic of ["message/rfc822", "application/octet-stream"]) {
    if (media.size > 1) {
      media.delete(generic);
    }
  }
  return media.size > 1 ? "unreadable" : result;
}

/** The file names a part gives: Thunderbird's name of the part and the names of its Content-Disposition. */
function partNames(part: Pick<MimePart, "filename" | "disposition">): string[] {
  return [...(part.filename === undefined ? [] : [part.filename.toLowerCase()]), ...fileNames(part.disposition ?? "")];
}

/** Parts nested deeper than this are not looked at: the structure counts as unreadable. */
const MAX_STRUCTURE_DEPTH = 64;

/**
 * An encrypted part at any depth, a part Thunderbird says it decrypted, or the armor of an OpenPGP message in a text
 * part: "encrypted". A structure that was cut at its depth limit, an S/MIME part whose kind cannot be told, or a part
 * whose Content-Types disagree: "unreadable", unless an encrypted part was found.
 */
function structureEncryption(part: MimePart, depth: number): Encryption {
  const own = typesEncryption([part.contentType, ...(part.otherTypes ?? [])], partNames(part));
  if (own === "encrypted" || (part.decryption !== undefined && part.decryption !== "none")) {
    return "encrypted";
  }
  if (part.body !== undefined && part.body.includes(PGP_ARMOR)) {
    return "encrypted";
  }
  let found: Encryption = own === "unreadable" || part.truncated === true ? "unreadable" : "plain";
  for (const inner of part.parts) {
    const result = depth + 1 >= MAX_STRUCTURE_DEPTH ? "unreadable" : structureEncryption(inner, depth + 1);
    if (result === "encrypted") {
      return "encrypted";
    }
    if (result === "unreadable") {
      found = "unreadable";
    }
  }
  return found;
}

/** How often the decision waits for a message whose encryption, sender or text cannot be read: the third time it decides. */
const UNREADABLE_TRIES = 3;

/** Memory of the decisions, kept per state in memory: a new state starts with none, and a restart only means more tries. */
function perState<T>(make: () => T): (state: AppState) => T {
  const all = new WeakMap<AppState, T>();
  return (state) => {
    let value = all.get(state);
    if (value === undefined) {
      value = make();
      all.set(state, value);
    }
    return value;
  };
}

/** The tries so far per message; lastUnreadableTry counts one more and says whether it was the last one. */
const unreadableTries = perState(() => new TryCounter(UNREADABLE_TRIES));
const lastUnreadableTry = (state: AppState, key: string): boolean => unreadableTries(state).last(key);

/** How many of the ids a reply names (In-Reply-To first, then the newest References) are looked up. */
const REPLY_LOOKUPS = 5;
/** How many copies of one id are looked at: more are not read, and the lookup counts as not checked. */
const REPLY_COPIES = 10;

/** What the lookup of the messages a reply names found, see learnRepliedTo. */
interface ReplyLookup {
  found: boolean;
  incomplete: boolean;
  unchecked: boolean;
}

/** The messages whose replied-to mail was not found once: the next check scores them. In memory, like the tries above. */
const replyWaits = perState(() => new TryCounter(2));
/** True the first time a reply's own message is not found: the decision waits once, for a Sent folder still loading. */
const firstReplyWait = (state: AppState, key: string): boolean => !replyWaits(state).last(key);

/** The messages found to answer one of the user's own, so that a later try whose lookup fails still knows it. In memory. */
const confirmedReplies = perState(() => new Set<string>());

/** Remembers that a message answers one of the user's own (`found`), and says whether it was found now or before. */
function answersOwnMessage(state: AppState, key: string, found: boolean): boolean {
  const confirmed = confirmedReplies(state);
  if (!found) {
    return confirmed.has(key);
  }
  if (!confirmed.has(key) && confirmed.size >= 1000) {
    const oldest = confirmed.values().next().value;
    if (oldest !== undefined) {
      confirmed.delete(oldest);
    }
  }
  confirmed.add(key);
  return true;
}

/** The Message-IDs a reply names, without angle brackets: In-Reply-To first, then References from the newest. */
function repliedIds(headers: Record<string, string[]>): string[] {
  const ids = (values: readonly string[] | undefined): string[] =>
    [...(values ?? []).join(" ").slice(0, 20000).matchAll(/<([^<>\s]{1,250})>/g)].map((match) => match[1] as string);
  const all = [...ids(headers["in-reply-to"]), ...ids(headers["references"]).reverse()];
  return [...new Set(all)].slice(0, REPLY_LOOKUPS);
}

/** Decisions that were not made: the message is left for the next check. See isDeferred. */
const deferredEntries = new WeakSet<LogEntry>();
/** The key of the black list entry an AI verdict names in the detail of its decision, see listedByVerdict. */
const verdictEntries = new WeakMap<LogEntry, string>();

/**
 * Whether a decision that was called off had already put its sender on the black list by an AI verdict: the entry
 * the verdict named is on the black list as one the AI added.
 */
export function listedByVerdict(entry: LogEntry, entries: EntryMap): boolean {
  const key = entry.outcome === "spam" && entry.reason === REASONS.aiAbove ? verdictEntries.get(entry) : undefined;
  const listed = key === undefined ? undefined : entries.get(key);
  return listed?.list === "black" && listed.source === "ai";
}

/**
 * True for an entry of a decision that was not made, because something changed while the message was handled
 * (protection paused, the account switched off, the lists or the folder right before a move), or because Thunderbird
 * could not parse the sender or read what tells who sent the message or whether it is encrypted. It is never logged,
 * and the message is not recorded as processed, so that the next check decides it by the state then.
 */
export function isDeferred(entry: LogEntry): boolean {
  return deferredEntries.has(entry);
}

/** Reads the expensive parts of a message at most once. */
export class MessageReader {
  private headersPromise: Promise<Record<string, string[]>> | null = null;
  private bodyPromise: Promise<string> | null = null;
  private forwardPromise: Promise<string> | null = null;

  constructor(
    private readonly mail: MailPort,
    readonly message: MessageInfo,
    /** The headers when they were read already, for example to tell when the message arrived. */
    headers?: Promise<Record<string, string[]>>,
    /** Thunderbird's parser of mailbox values, or the engine's cache of it (the screening sweep). */
    private readonly parse: (raw: string) => Promise<string[]> = (raw) => mail.parseAddresses(raw),
  ) {
    this.headersPromise = headers ?? null;
  }

  headers(): Promise<Record<string, string[]>> {
    this.headersPromise ??= this.mail.headers(this.message.id);
    return this.headersPromise;
  }

  /** The headers when they were read already (or are being read), or null: nothing is read for this. */
  headersIfRead(): Promise<Record<string, string[]>> | null {
    return this.headersPromise;
  }

  /** The text the user sees, see MailPort.bodyText. Empty for messages over 5 MB. */
  bodyText(): Promise<string> {
    this.bodyPromise ??=
      this.message.size > MAX_BODY_MESSAGE_SIZE ? Promise.resolve("") : this.mail.bodyText(this.message.id);
    return this.bodyPromise;
  }

  /** The text a wrapped forward names its original sender in, see MailPort.forwardText. Empty for messages over 5 MB. */
  forwardText(): Promise<string> {
    this.forwardPromise ??=
      this.mail.forwardText === undefined
        ? this.bodyText()
        : this.message.size > MAX_BODY_MESSAGE_SIZE
          ? Promise.resolve("")
          : this.mail.forwardText(this.message.id);
    return this.forwardPromise;
  }

  /**
   * The sender the lists decide about. For a sender on the white list it also says whether the account's server
   * failed the message (see failedVerification), so that a block command never lists a sender the user writes to
   * because somebody forged its address. `forgedToo`, for the commands: for any other sender too, so that a block
   * command says that it lists a sender whose From the server failed (`forged`).
   */
  async effectiveSender(state: AppState, forgedToo = false): Promise<EffectiveSender> {
    const effective = await resolveEffectiveSender(this.message.author, state.forwardingMailboxes, state.settings.forwardLabels, {
      parseAddresses: this.parse,
      headers: () => this.headers(),
      attachedMessageFrom: () => this.mail.attachedMessageFrom(this.message.id, this.message.subject),
      bodyText: () => this.forwardText(),
    });
    if (effective.sender === null) {
      return effective;
    }
    if (matchSender(state.entries, effective.sender, this.message.accountId)?.list !== "white") {
      if (!forgedToo || effective.forwarder !== null) {
        return effective;
      }
      return (await this.failedVerification(state, effective))?.kind === "failed" ? { ...effective, forged: true } : effective;
    }
    const verification = await this.failedVerification(state, effective);
    if (verification === null) {
      return effective;
    }
    // Headers that cannot be read say nothing: the sender is not released and not listed by a block command either.
    return verification.kind === "failed" ? { ...effective, failed: verification.summary } : { ...effective, failed: "", unread: true };
  }

  /**
   * Whether the message is OpenPGP or S/MIME encrypted: "encrypted", "plain", or "unreadable" when the headers or the
   * structure cannot be read, so that nothing can be said. Thunderbird can decrypt such mail for add-ons, so it is
   * recognized from what Thunderbird reports without decrypting: an encrypted part at any depth (multipart/encrypted,
   * application/pgp-encrypted, enveloped application/pkcs7-mime) or the armor of an OpenPGP message anywhere in a text.
   */
  async encryption(): Promise<"encrypted" | "plain" | "unreadable"> {
    this.encryptionPromise ??= this.readEncryption();
    return this.encryptionPromise;
  }

  private encryptionPromise: Promise<"encrypted" | "plain" | "unreadable"> | null = null;

  private async readEncryption(): Promise<"encrypted" | "plain" | "unreadable"> {
    let top: Encryption;
    try {
      // Every Content-Type of the message, not only the first one.
      const headers = await this.headers();
      top = typesEncryption(headers["content-type"] ?? [], (headers["content-disposition"] ?? []).flatMap(fileNames));
    } catch {
      return "unreadable";
    }
    if (top === "encrypted") {
      return "encrypted";
    }
    let structure: MimePart;
    try {
      structure = await this.mail.structure(this.message.id);
    } catch {
      return "unreadable";
    }
    const inside = structureEncryption(structure, 0);
    return inside === "plain" ? top : inside;
  }

  /**
   * "failed", with the summary of the receiving server, when its own header says DMARC failed for the From domain of
   * the message: the white list then does not trust the sender. For a wrapped forward the headers describe the
   * forwarding mailbox, so its original sender is trusted only while the server does not fail the forwarding mailbox.
   * "unreadable" when the headers cannot be read, so that nothing can be said: the screening sweep does not release
   * such a message, and a block command only moves it. Null otherwise, also while the account's server is not known.
   */
  async failedVerification(
    state: AppState,
    effective: EffectiveSender,
    usualId = state.authServ.usual(this.message.accountId),
  ): Promise<{ kind: "failed"; summary: string } | { kind: "unreadable" } | null> {
    const checked = effective.forwarder !== null ? parseSender(effective.forwarder) : effective.source === "from" ? effective.sender : null;
    if (checked === null) {
      return null;
    }
    let headers: Record<string, string[]>;
    try {
      headers = await this.headers();
    } catch {
      return { kind: "unreadable" };
    }
    const summary = explicitFailure(headers["authentication-results"], checked, usualId);
    return summary === null ? null : { kind: "failed", summary };
  }

  /**
   * True when the headers show that the message was carried for somebody else: a mailing list (List-Id or List-Post),
   * a Sender of another registrable domain than the From, also one that cannot be read, or a Reply-To of another
   * registrable domain, also one that cannot be read: a booking site, a contact form or a help desk sends in its own
   * name and has the answer go to the person it carries.
   */
  async carriedForOthers(sender: Sender): Promise<boolean> {
    let headers: Record<string, string[]>;
    try {
      headers = await this.headers();
    } catch {
      return false;
    }
    const present = (name: string): boolean => (headers[name] ?? []).some((value) => value.trim() !== "");
    if (present("list-id") || present("list-post")) {
      return true;
    }
    const value = (headers["sender"] ?? []).find((item) => item.trim() !== "");
    if (value !== undefined) {
      const [first] = await this.addressesOf([value]);
      if (first === undefined || parseSender(first)?.domain !== sender.domain) {
        return true;
      }
    }
    const replyTo = (headers["reply-to"] ?? []).filter((item) => item.trim() !== "");
    if (replyTo.length === 0) {
      return false;
    }
    const answers = await this.addressesOf(replyTo);
    return answers.length === 0 || answers.some((address) => parseSender(address)?.domain !== sender.domain);
  }

  /**
   * The addresses in mailbox header values, normalized, without names or comments, as the sender's is. A value
   * that cannot be parsed gives only an address it holds, or nothing.
   */
  private async addressesOf(values: readonly string[]): Promise<string[]> {
    const addresses: string[] = [];
    for (const value of values) {
      if (value.trim() === "") {
        continue;
      }
      let parsed: string[];
      try {
        parsed = await this.parse(value);
      } catch {
        parsed = [value];
      }
      for (const item of parsed) {
        const address = parseSender(item)?.address ?? addressLike(item);
        if (address !== null) {
          addresses.push(address);
        }
      }
    }
    return addresses;
  }

  /**
   * The text sent to the AI. A missing body or Reply-To never stops scoring. Encrypted mail is withheld, and so is
   * mail whose encryption cannot be told or whose text Thunderbird did not give in time (a message still being
   * downloaded), so that it is not sent without its text.
   */
  async payload(effective: EffectiveSender): Promise<Payload> {
    const encryption = await this.encryption();
    if (encryption !== "plain") {
      return { text: "", withheld: encryption };
    }
    let replyTo: string[] = [];
    try {
      const value = (await this.headers())["reply-to"]?.[0];
      replyTo = value === undefined ? [] : await this.addressesOf([value]);
    } catch {
      replyTo = [];
    }
    let body = "";
    try {
      body = await this.bodyText();
    } catch (error) {
      if (error instanceof ReadTimedOut) {
        return { text: "", withheld: "unreadable" };
      }
      body = "";
    }
    if (body.includes(PGP_ARMOR)) {
      // The text to be sent holds an OpenPGP message, wherever it stands.
      return { text: "", withheld: "encrypted" };
    }
    const text = buildPayload({
      // The sender found for the lists, also one found in a From that could not be parsed (see resolveEffectiveSender).
      from: effective.sender?.address ?? effective.forwarder ?? NO_READABLE_ADDRESS,
      replyTo: replyTo.length === 0 ? null : replyTo.join(", "),
      to: await this.addressesOf(this.message.recipients),
      subject: this.message.subject,
      date: this.message.date,
      body,
    });
    return { text, withheld: null };
  }
}

export interface DecisionDeps {
  state: AppState;
  mail: MailPort;
  ai: AiPort;
  /** True while the user's agreement covers the route a request of this service takes, see reserveThenCheck. */
  routeApproved(point: AccessPoint): boolean;
  now: () => number;
  accountName(accountId: string): string;
  junkFolder(accountId: string): Promise<FolderRef | null>;
  /** True when the last watch could not read every Sent folder of the account: its mail from unknown senders waits. */
  sentUnread?(accountId: string): boolean;
  /**
   * The user's own addresses, normalized, as the engine read them for this check. Without them they are looked up;
   * when that fails, whose domain is the user's own is not known, and an AI verdict lists the address only.
   */
  own?: ReadonlySet<string>;
  /** The Sent, Inbox and Junk folders of Thunderbird, as the engine read them for this check. Without them they are looked up. */
  specialFolders?: Readonly<Record<"sent" | "inbox" | "junk", readonly FolderRef[]>>;
}

/** What scoring gave. `withheld`: the payload was never sent, see Payload. */
interface ScoreResult extends ChainResult {
  withheld: Payload["withheld"];
}

/**
 * Runs the chain with the current prompt and stores changed access point state.
 * The chain ends early when stop() turns true before an access point is asked. `beforeSend` is asked right before
 * every request that carries the payload, with the checks of the AI layer to await after its reservation (see
 * SendGuard); the AI layer of the caller notes where the mail went (Engine.notingAi). `only`, when given, leaves every
 * other service out of the chain. A withheld payload is never sent.
 */
export async function scorePayload(
  deps: Pick<DecisionDeps, "state" | "ai" | "now">,
  payload: Payload,
  stop?: (point: AccessPoint) => boolean,
  beforeSend?: (point: AccessPoint, checks: () => Promise<void>) => Promise<boolean>,
  only?: (point: AccessPoint) => boolean,
): Promise<ScoreResult> {
  const { state, ai, now } = deps;
  if (payload.withheld !== null) {
    return { verdict: null, available: state.accessPoints.some((point) => point.enabled), attempts: [], stateChanged: false, cancelled: false, withheld: payload.withheld };
  }
  const asked = (point: AccessPoint): SendGuard | undefined => (beforeSend === undefined ? undefined : { beforeSend: (checks) => beforeSend(point, checks) });
  const points = only === undefined ? state.accessPoints : state.accessPoints.filter(only);
  const result = await runChain(points, (point) => ai.score(point, state.settings.prompt, payload.text, asked(point)), now, {
    probe: (point) => ai.score(point, state.settings.prompt, SAMPLE_PAYLOAD),
    stop,
  });
  if (result.stateChanged) {
    await state.saveAccessPoints();
  }
  return { ...result, withheld: null };
}

function matchReason(entry: Entry): string {
  if (entry.list === "white") {
    return entry.kind === "address" ? REASONS.whiteAddress : REASONS.whiteDomain;
  }
  return entry.kind === "address" ? REASONS.blackAddress : REASONS.blackDomain;
}

function matchDetail(entry: Entry): string {
  return `${entry.value} [${entry.scope}]`;
}

const RELAYS: ReadonlySet<string> = new Set(RELAY_SERVICES);
const RELAY_NAMES: ReadonlySet<string> = new Set(RELAY_BRANDS);

/**
 * The sender carries messages of other people: its host or its registrable domain is a relay service, or its
 * registrable domain is one of the country domains of a brand that is one (amazon.de, ebay.co.uk, paypal.fr).
 */
function isRelay(sender: Sender): boolean {
  return RELAYS.has(sender.host) || RELAYS.has(sender.domain) || RELAY_NAMES.has(sender.domain.split(".")[0] ?? "");
}

/**
 * Decides one message and carries the decision out: writes the black list entry
 * first, then moves. In observation mode nothing is moved and no entry is written.
 * A failed move leaves the message where it is. Returns the log entry.
 *
 * Reading the body and asking the AI take time, during which the user can trust the
 * sender, switch observation mode on or pause protection. So the lists and settings
 * are read when they are used, never kept from the start. Right before each service gets the mail, and right before
 * the message is moved or a list entry written, the decision must still be wanted: protection on, the account still
 * protected, the sender on neither list, the service still switched on. When that changed, nothing more is sent,
 * moved or listed, and the decision is deferred (see isDeferred). `readAlready`: the headers, when they were read already.
 */
export async function decideMessage(deps: DecisionDeps, message: MessageInfo, readAlready?: Promise<Record<string, string[]>>): Promise<LogEntry> {
  const { state, mail, now } = deps;
  const reader = new MessageReader(mail, message, readAlready);
  // The server the account's mail usually comes from, as known before this message.
  const usualId = state.authServ.usual(message.accountId);
  // What tells who sent a forwarded message, as the sender is resolved: a request goes only while it holds.
  const resolvedWith = forwardResolution(state.settings);
  const effective = await reader.effectiveSender(state);
  const observing = (): boolean => state.settings.observation;
  /** Protection is on and the account still protected. */
  const active = (): boolean => state.settings.protection && accountProtected(state.settings, message.accountId);
  const listed = (): Entry | null =>
    effective.sender === null ? null : matchSender(state.entries, effective.sender, message.accountId);

  const entry = logEntry(message, now(), deps.accountName(message.accountId), {
    sender: effective.sender?.address ?? "",
    via: effective.forwarder ?? "",
  });
  const defer = (): LogEntry => {
    deferredEntries.add(entry);
    return entry;
  };

  /** The headers, or null when they cannot be read. */
  const readHeaders = async (): Promise<Record<string, string[]> | null> => {
    try {
      return await reader.headers();
    } catch {
      return null;
    }
  };

  /**
   * Whatever the outcome, the entry says when the account's server explicitly failed the From of the message, so that
   * the Log's Block says what listing the sender does. Mail of a sender on the black list is decided without its
   * headers, and its row offers no Block: nothing more is read for it.
   */
  const markForged = async (): Promise<void> => {
    if (entry.forged === true || effective.source !== "from" || effective.sender === null) {
      return;
    }
    const read = reader.headersIfRead() ?? (listed()?.list === "black" ? null : reader.headers());
    if (read === null) {
      return;
    }
    try {
      if (explicitFailure((await read)["authentication-results"], effective.sender, usualId) !== null) {
        entry.forged = true;
      }
    } catch {
      // Headers that cannot be read say nothing.
    }
  };
  if (effective.unread === true) {
    // The headers of a message from a sender on the white list cannot be read: whether its From is forged is not
    // known, so its Log row only moves the message, as Block does.
    entry.unread = true;
  }

  /** The decision is about a sender on neither list: one that is listed by the time of the move is decided by the list. */
  let unlisted = false;
  /**
   * The list entry the decision rests on, as it decided: the one a list decision matched, or the one an AI verdict
   * wrote. The move checks against it, never against an entry that a change while it was stored put in its place.
   */
  let listedBy: Entry | null = null;
  /** The AI verdict the decision rests on, null for a decision by the lists or without a verdict. */
  let verdict: Verdict | null = null;
  /**
   * True while the verdict still counts (see verdictHolds): its service is switched on, not held and unchanged. Asked
   * right before the decision lists, marks or moves on it; otherwise the message is decided again by a later check.
   */
  const counts = (): boolean => verdict === null || verdictHolds(verdict, state.accessPoints);
  /** The folder a decision moves the message to, as the settings say now. */
  const targetOf = async (action: Action): Promise<FolderRef | null> =>
    action === "junk"
      ? await deps.junkFolder(message.accountId)
      : (state.settings.screeningFolders.find((folder) => folder.accountId === message.accountId) ?? null);
  const finish = async (outcome: Outcome, action: Action, reason: string, detail: string): Promise<LogEntry> => {
    entry.outcome = outcome;
    entry.reason = reason;
    entry.detail = detail;
    entry.action = action;
    entry.observed = observing();
    await markForged();
    if (!active() || !counts()) {
      return defer();
    }
    if (action === "none" || entry.observed) {
      return entry;
    }
    // The entry that decides the sender as the decision is made: none for a sender on neither list.
    const decidedBy = unlisted ? null : (listedBy ?? listed());
    const target = await targetOf(action);
    if (target === null) {
      entry.action = "none";
      entry.reason = action === "junk" ? REASONS.noJunkFolder : REASONS.noScreeningFolder;
      return entry;
    }
    if (sameFolder(message.folder, target)) {
      entry.action = "none";
      return entry;
    }
    if (!active()) {
      return defer();
    }
    const listedMeanwhile = unlisted ? listed() : null;
    if (listedMeanwhile !== null) {
      unlisted = false;
      return byList(listedMeanwhile);
    }
    /**
     * Asked right before each change to the message (the read state, the move): observation mode still off,
     * protection still on, the same entry (or none) deciding the sender, the verdict still counting, the same folder
     * to move to.
     */
    const proceed = async (): Promise<boolean> => {
      const now = listed();
      const same = now === null || decidedBy === null ? now === decidedBy : keyOf(now) === keyOf(decidedBy) && now.list === decidedBy.list;
      return !observing() && active() && same && counts() && sameFolder(await targetOf(action), target);
    };
    try {
      // Mail moved to Junk is marked read, when the user wants that.
      const marked = await moveMessages(mail, [message], target, action === "junk" && state.settings.markJunkRead ? true : null, proceed);
      if (marked.size > 0) {
        entry.markedRead = true;
      }
    } catch (error) {
      if (error instanceof MoveCancelled) {
        // Something changed right before the move: the decision as it stands then.
        if (active() && observing() && counts()) {
          entry.observed = true;
          return entry;
        }
        const now = unlisted ? listed() : null;
        if (active() && now !== null) {
          unlisted = false;
          return byList(now);
        }
        return defer();
      }
      entry.action = "none";
      entry.reason = REASONS.moveFailed;
      entry.detail = joinDetail(detail, errorText(error));
    }
    return entry;
  };

  // A From without a readable mailbox is looked up by the address found in its raw value (`recovered`), or by none.
  // By the owner's decision such mail is mail from an unknown sender like any other: it is scored, or handled by the
  // setting for mail without a verdict, and an AI verdict lists nobody for it. A From that Thunderbird failed to
  // parse decides nothing before the third try (below).

  const byList = (match: Entry): Promise<LogEntry> => {
    // Decided by the list now, also when an AI verdict came first.
    verdict = null;
    listedBy = match;
    return match.list === "white"
      ? finish("trusted", "none", matchReason(match), matchDetail(match))
      : finish("blocked", "junk", matchReason(match), matchDetail(match));
  };

  const noVerdict = (reason: string, detail: string): Promise<LogEntry> => {
    const setting = state.settings.noVerdictAction;
    const action: Action = setting === "junk" ? "junk" : setting === "screening" ? "screening" : "none";
    return finish("no-verdict", action, reason, detail);
  };

  if (effective.source === "unreadable") {
    // Thunderbird failed to parse the sender, or to read a part that names it: without a list lookup nothing is
    // decided, and nothing is sent. The third time the message is left where it is.
    return lastUnreadableTry(state, `${message.accountId} ${message.id}`) ? finish("no-verdict", "none", REASONS.unreadable, "") : defer();
  }

  /**
   * The other authors From names: every outer author but the sender, also of a wrapped forward, and every other
   * mailbox of the source that names the original sender of a wrapped forward. Only this message's own forwarding
   * mailbox is left out, never every configured one: one of them on a list makes whom the message is from unclear.
   */
  const coAuthors = [...(effective.authors ?? []), ...(effective.originalAuthors ?? [])].filter(
    (author) => author.address !== effective.sender?.address && author.address !== effective.forwarder,
  );
  const coAuthorListed = (): boolean => coAuthors.some((author) => matchSender(state.entries, author, message.accountId) !== null);
  // Several authors in From, one of them on a list although the sender is not: whom the message is from is not clear,
  // so it is not sent anywhere, stays where it is, and nobody is listed.
  if (listed() === null && coAuthorListed()) {
    return finish("no-verdict", "none", REASONS.severalAuthors, "");
  }

  // A reply from an unknown sender to mail of the user's own: the user's message may not have been learned yet (sent
  // from a phone or webmail, a Sent folder not loaded). Its recipients are learned first, and the lists decide.
  /** The message answers one of the user's own messages, found now or at an earlier try of it. */
  let answersOwn = false;
  /** Whether the message answers one of the user's own could not be checked: the lookup failed. */
  let replyUnchecked = false;
  if (listed() === null && effective.sender !== null) {
    const headers = await readHeaders();
    const ids = headers === null ? [] : repliedIds(headers);
    const lookup = ids.length > 0 ? await learnRepliedTo(deps, message, ids) : { found: false, incomplete: false, unchecked: false };
    const key = `${message.accountId} ${message.id}`;
    answersOwn = answersOwnMessage(state, key, lookup.found);
    replyUnchecked = lookup.unchecked && !answersOwn;
    if (lookup.incomplete && listed() === null && !lastUnreadableTry(state, `reply ${key}`)) {
      // The user's message was found, but a recipient of it could not be read, and it may be this sender: the decision
      // waits, at most three times, as for a sent message of a Sent folder whose recipients cannot be read. The
      // message answers the user's own all the same.
      return defer();
    }
    if (listed() === null && state.settings.neverSendReplies) {
      if (answersOwn) {
        // The user keeps replies to their own messages away from AI services: nothing is sent, and the message stays.
        return finish("no-verdict", "none", REASONS.replyToOwn, "");
      }
      if (replyUnchecked) {
        // Whether it answers the user's own message is not known: it waits, and the third time it stays, not sent.
        return lastUnreadableTry(state, `reply-check ${key}`) ? finish("no-verdict", "none", REASONS.replyUnchecked, "") : defer();
      }
    }
    if (ids.length > 0 && !answersOwn && listed() === null && firstReplyWait(state, key)) {
      // None of them is the user's own message yet: the decision waits once, then scores as before.
      return defer();
    }
  }
  /** The user keeps replies to their own messages away from AI services, and this one is such a reply or may be. */
  const keptAsReply = (): boolean => (answersOwn || replyUnchecked) && state.settings.neverSendReplies;

  // For a wrapped forward whose original sender is unknown, the forwarding
  // mailbox's own list status is never used: the sender is simply unknown.
  const match = listed();
  if (match !== null) {
    if (match.list === "white") {
      // The white list trusts a From that the account's server explicitly failed no more: it is not sent anywhere.
      // It is left where it is, whatever the setting for mail without a verdict, because a sender the user writes
      // to is never moved to Spam: a real message of a client can fail too, on a mailing list that changes it.
      const failure = await reader.failedVerification(state, effective, usualId);
      if (failure?.kind === "failed") {
        return finish("no-verdict", "none", REASONS.senderFailed, failure.summary);
      }
      // Only direct mail of a sender the user writes to teaches which server writes the account's headers: mail from
      // unknown senders, which anybody can send in bulk, never does. Nor does mail from the user's own addresses and
      // domains, which often stays inside the user's own server and carries no such header, nor a From that was
      // recovered from an unreadable value or names several authors. It is recorded after the failure check.
      const headers = await readHeaders();
      if (headers !== null && effective.source === "from" && effective.sender !== null && effective.recovered !== true && effective.authors === undefined && match.source !== "identity") {
        // A header that names a server teaches only when one of the receiving server's own hops names it.
        const sample = authSample(headers["authentication-results"], headers["received"]);
        if (sample !== null) {
          await state.authServ.record(message.accountId, { ...sample, domain: effective.sender.domain, time: now() });
        }
      }
    }
    return byList(match);
  }
  unlisted = true;
  if (deps.sentUnread?.(message.accountId) === true) {
    // A Sent folder of the account could not be read: someone the user wrote to from another device may not be on the
    // white list yet. Mail from unknown senders waits, neither sent nor moved, until the Sent folders are read.
    return defer();
  }
  /**
   * Encrypted mail stays where it is and is never sent. Mail whose encryption cannot be told (its headers or its
   * structure cannot be read) waits for the next check; the third time it is left where it is, not sent.
   */
  const unsafe = async (): Promise<LogEntry | null> => {
    const encryption = await reader.encryption();
    if (encryption === "encrypted") {
      return finish("no-verdict", "none", REASONS.encrypted, "");
    }
    if (encryption === "unreadable") {
      return lastUnreadableTry(state, `${message.accountId} ${message.id}`) ? finish("no-verdict", "none", REASONS.unreadable, "") : defer();
    }
    return null;
  };
  /** The setting for mail without a verdict: mail it would move is checked first, so that encrypted mail stays. */
  const withoutVerdict = async (reason: string): Promise<LogEntry> =>
    state.settings.noVerdictAction === "leave" ? noVerdict(reason, "") : ((await unsafe()) ?? noVerdict(reason, ""));

  if (!accountAsksAi(state.settings, message.accountId)) {
    // The user keeps this account away from AI services: nothing of the message is sent, and mail the setting for
    // mail without a verdict would move is checked for encryption first, as on every other path without a verdict.
    return withoutVerdict(REASONS.aiOffAccount);
  }

  if (forwardKeptAway(effective, state.settings)) {
    // The user keeps forwarded mail whose original sender cannot be found away from AI services.
    return finish("no-verdict", "none", REASONS.forwardUnresolved, "");
  }

  if (!state.accessPoints.some((point) => point.enabled)) {
    return withoutVerdict(REASONS.noAi);
  }
  // Every enabled access point cools down or needs attention: the chain would skip
  // them all, so headers and body are not read for nothing.
  if (!state.accessPoints.some((point) => isAvailable(point, now()))) {
    return withoutVerdict(REASONS.aiFailed);
  }
  const unsafeStop = await unsafe();
  if (unsafeStop !== null) {
    return unsafeStop;
  }
  const headers = await readHeaders();
  if (state.ceiling.pausedUntil(now()) !== null) {
    return noVerdict(REASONS.aiLimit, "");
  }

  const payload = await reader.payload(effective);
  if (payload.withheld === "unreadable") {
    // Its text did not come in time: the message waits for the next check, and the third time it is left where it
    // is, not sent, as when its encryption cannot be told.
    return lastUnreadableTry(state, `${message.accountId} ${message.id}`) ? finish("no-verdict", "none", REASONS.unreadable, "") : defer();
  }
  if (payload.withheld !== null) {
    return finish("no-verdict", "none", REASONS.encrypted, "");
  }
  /**
   * Still to be scored by this service: nothing changed that would decide the message otherwise. Protection, the
   * account's switch for AI services, the sender and every other author, the switch for replies to the user's own
   * messages, the forwarding mailboxes with their labels and the choice for forwards whose original sender cannot be
   * found, and the service are checked right before every request.
   */
  const wanted = (point: AccessPoint): boolean =>
    active() &&
    accountAsksAi(state.settings, message.accountId) &&
    listed() === null &&
    !coAuthorListed() &&
    !keptAsReply() &&
    !forwardKeptAway(effective, state.settings) &&
    forwardResolution(state.settings) === resolvedWith &&
    state.accessPoints.some((item) => item.id === point.id && item.enabled);
  // The message counts against the hourly ceiling once, when its first request is reserved: a failure before that
  // costs nothing, and a request called off after it still counts, which errs on the side of sending less.
  let counted = false;
  // Reserved first: the request is on the record, and the message counted at its first request, before anything goes.
  // Then consent and the grants, and then everything again: a change cancels, the note goes, and the message is decided
  // again by a later check.
  const reserve = async (point: AccessPoint): Promise<() => Promise<void>> => {
    const dispatch = { accountId: message.accountId, account: deps.accountName(message.accountId), copy: await processedId(message), service: point.id, name: point.name, time: now(), test: false };
    const release = await state.reserveDispatch(dispatch, !counted, now());
    counted = true;
    return release;
  };
  const result = await scorePayload(deps, payload, (point) => !wanted(point), (point, checks) => reserveThenCheck(point, checks, wanted, reserve, state, deps.routeApproved, now));
  if (result.verdict !== null) {
    entry.score = result.verdict.score;
    entry.accessPoint = result.verdict.accessPoint;
  }

  // The lists may have changed while the body was read or the AI was working (a
  // shortcut, sent mail). A list entry outranks the AI and the "no AI verdict" setting.
  const later = listed();
  if (later !== null) {
    return byList(later);
  }
  if (coAuthorListed()) {
    return finish("no-verdict", "none", REASONS.severalAuthors, "");
  }
  if (result.cancelled || !active() || !accountAsksAi(state.settings, message.accountId)) {
    // The account kept away from AI services meanwhile: the next check takes the path without a verdict.
    return defer();
  }
  if (result.verdict === null) {
    return noVerdict(REASONS.aiFailed, result.attempts.map((attempt) => `${attempt.accessPoint}: ${attempt.error}`).join("; "));
  }
  // The answer of a service switched off, edited, removed or held while it answered decides nothing: the message is
  // decided again by a later check. Asked again right before the verdict lists, marks or moves.
  verdict = result.verdict;
  if (!counts()) {
    return defer();
  }

  if (!isSpam(result.verdict.score, state.settings.cutoff)) {
    return finish("passed", "none", REASONS.aiBelow, "");
  }

  const sender = effective.sender;
  if (sender === null || effective.recovered === true) {
    // No sender, or only an address found in a From that could not be parsed: nobody is listed.
    return finish("spam", "junk", REASONS.aiAbove, "");
  }
  if (effective.forwarder !== null) {
    // The Authentication-Results describe the forwarding mailbox, never the original sender.
    return finish("spam", "junk", REASONS.aiForward, "");
  }
  if (effective.authors !== undefined) {
    // A From of several authors: whom the message is from is not clear, so nobody is listed.
    return finish("spam", "junk", REASONS.aiAbove, "");
  }
  if (isRelay(sender) || (await reader.carriedForOthers(sender))) {
    return finish("spam", "junk", REASONS.aiRelay, "");
  }
  let target: Target = smartTarget(sender, state.publicDomains);
  if (state.passed.has(target)) {
    return finish("spam", "junk", REASONS.aiPassedBefore, "");
  }
  // From is written by whoever sends the message, and so is any header. Only the account's own server can say that
  // the sender is real: without its word the message goes to Spam, but nobody is listed.
  if (headers === null) {
    return finish("spam", "junk", REASONS.aiUnread, "");
  }
  const check = checkSender(headers["authentication-results"], sender, true, usualId, state.authServ.usualCount(message.accountId));
  if (check.kind === "unverified") {
    if (explicitFailure(headers["authentication-results"], sender, usualId) !== null) {
      // The server says the From was forged: the Log row moves the message back without trusting anybody.
      entry.forged = true;
    }
    return finish("spam", "junk", REASONS.aiUnverified, check.summary);
  }
  if (check.kind === "unknown") {
    return finish("spam", "junk", check.why === "no-header" ? REASONS.aiNoHeader : REASONS.aiForeign, "");
  }
  if (target.kind === "domain" && !check.domain) {
    // The server established only a host below the registrable domain (news.example.com): the rest of the domain
    // may be run by others, so only the address is listed.
    target = { kind: "address", value: sender.address };
  }
  if (target.kind === "domain" && !isPublic(sender, state.publicDomains)) {
    // The domain of one of the user's own addresses is never put on the black list: only the address is. The engine
    // hands the addresses it read for this check; when they cannot be read, whose domain this is is not known, and
    // only the address is listed too.
    const own = deps.own ?? (await mail.identities().then((identities) => identities.map((identity) => normalizeAddress(identity.email) ?? ""), () => null));
    if (own === null || neverBlockedDomains(own, state.publicDomains, state.entries).has(target.value)) {
      target = { kind: "address", value: sender.address };
    }
  }
  if (target.kind === "domain" && !aiListedAnotherAddress(state.entries, sender, message.accountId)) {
    // One verdict on one message lists the sender's address. The whole domain only once an AI verdict put another
    // address of it on the black list: an organization is never cut off for one message of one of its people.
    target = { kind: "address", value: sender.address };
  }
  const scope = state.newEntryScope(message.accountId);
  const detail = `${target.value} [${scope}]`;
  verdictEntries.set(entry, entryKey(target.kind, target.value, scope));
  if (!observing()) {
    if (!active()) {
      return defer();
    }
    if (listed() !== null) {
      return byList(listed() as Entry);
    }
    if (!counts()) {
      return defer();
    }
    // The black list entry is always written before the move. One that cannot be stored is put back, and the message
    // is not moved. The move checks against the entry as written: a trust while it is stored calls the move off.
    unlisted = false;
    const held = state.entriesAt([entryKey(target.kind, target.value, scope)]);
    state.addEntry({ list: "black", kind: target.kind, value: target.value, scope, source: "ai" }, now());
    listedBy = listed();
    await state.saveEntriesOrPutBack(held);
  }
  return finish("spam", "junk", REASONS.aiAbove, detail);
}

/**
 * The headers a server writes when it receives a message. A copy of the user's own message outside a Sent folder
 * holds none of them: one that holds one, or whose headers cannot be read, arrived from somebody else.
 */
const RECEIVED_HEADERS = ["received", ...DELIVERY_HEADERS] as const;

/**
 * Looks up the messages a reply names in its account and learns the recipients of each one that is the user's own:
 * written by one of the user's addresses, and kept in a Sent folder or never received. A copy in a Sent folder (one
 * that the Sent watch reads) counts as the Sent watch counts it (see sentByUser in core/learning.ts): one that a
 * receiving server delivered counts only when the account's server verified its From. A From is written by whoever sends a message, so a copy outside a Sent
 * folder counts only when it was never received: not in a folder that receives mail (an Inbox, a monitored folder,
 * Spam, a screening folder), never handled as incoming mail, and with headers that can be read and carry nothing a
 * receiving server writes (Received, Authentication-Results, Delivered-To, X-Original-To): a forged message filed in
 * an archive, in the trash or by a server rule, also one older than the record of handled mail, arrived like any
 * other. What it found: `found` when one of the user's own was found, `incomplete` when a recipient of it could not be
 * read (it is the user's own all the same), and `unchecked` when the lookup failed somewhere (the folders or the
 * user's addresses could not be read, the copies of an id could not all be read or were too many, or the headers of a
 * copy could not be read where they decide), so that a message not found may still answer the user's own.
 */
async function learnRepliedTo(deps: DecisionDeps, message: MessageInfo, ids: readonly string[]): Promise<ReplyLookup> {
  const { state, mail, now } = deps;
  let sent: FolderRef[] = [];
  let receiving: FolderRef[] = [];
  let own: ReadonlySet<string> = new Set();
  const special = async (use: "sent" | "inbox" | "junk"): Promise<readonly FolderRef[]> => deps.specialFolders?.[use] ?? mail.specialFolders(use);
  try {
    // The Sent folders as the Sent watch and the scan read them: with the folders the user added, without those removed.
    sent = resolveSentFolders(await special("sent"), state.settings);
    receiving = [...(await special("inbox")), ...(await special("junk")), ...state.settings.monitoredFoldersAdded, ...state.settings.screeningFolders];
    own = deps.own ?? new Set((await mail.identities()).map((identity) => normalizeAddress(identity.email) ?? "").filter((address) => address !== ""));
  } catch {
    return { found: false, incomplete: false, unchecked: true };
  }
  const sentCopy: SentCopyContext = { own, publicDomains: state.publicDomains, usualId: state.authServ.usual(message.accountId), usualCount: state.authServ.usualCount(message.accountId) };
  /**
   * Whether a copy by one of the user's addresses is the user's own; "unknown" when its headers decide and cannot be
   * read. `headers` reads them once.
   */
  const usersCopy = async (copy: MessageInfo, author: Sender, headers: () => Promise<Record<string, string[]>>): Promise<boolean | "unknown"> => {
    if (sent.some((folder) => sameFolder(folder, copy.folder))) {
      return sentByUser([author], headers, sentCopy).catch(() => "unknown" as const);
    }
    if (receiving.some((folder) => sameFolder(folder, copy.folder)) || state.isProcessed("in", await processedId(copy))) {
      return false;
    }
    try {
      const read = await headers();
      return !RECEIVED_HEADERS.some((name) => (read[name] ?? []).some((value) => value.trim() !== ""));
    } catch {
      // Headers that cannot be read say nothing of where the copy came from: it counts as received.
      return "unknown";
    }
  };
  let found = false;
  let incomplete = false;
  let unchecked = false;
  for (const id of ids) {
    const copies: MessageInfo[] = [];
    try {
      // The lookup pages; a handful of copies is enough to find the user's own one.
      for await (const page of mail.findByMessageId(message.accountId, id)) {
        copies.push(...page);
        if (copies.length >= REPLY_COPIES) {
          // Pages left unread may hold the user's own copy.
          unchecked = true;
          break;
        }
      }
    } catch {
      unchecked = true;
      continue;
    }
    for (const copy of copies) {
      const author = parseSender(copy.author) ?? parseSender(addressLike(copy.author) ?? "");
      let read: Promise<Record<string, string[]>> | null = null;
      const headers = (): Promise<Record<string, string[]>> => (read ??= mail.headers(copy.id));
      // Written by one of the user's addresses, and either kept in a Sent folder as the user's or never received.
      const mine = author !== null && own.has(author.address) ? await usersCopy(copy, author, headers) : false;
      if (mine !== true) {
        unchecked ||= mine === "unknown";
        continue;
      }
      found = true;
      const { addresses, unreadable } = await recipientsOf(copy, (raw) => mail.parseAddresses(raw));
      // A recipient that cannot be parsed is not learned: the lookup is incomplete.
      incomplete ||= unreadable !== null;
      const { changed } = learnRecipients(
        { entries: state.entries, publicDomains: state.publicDomains, ownAddresses: own, accountId: copy.accountId, scope: state.newEntryScope(copy.accountId), source: "sent", now: now() },
        addresses,
      );
      if (changed > 0) {
        state.whiteAdded = true;
        await state.saveEntries();
      }
    }
    if (found) {
      return { found, incomplete, unchecked: false };
    }
  }
  return { found: false, incomplete: false, unchecked };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function joinDetail(first: string, second: string): string {
  return first === "" ? second : `${first}; ${second}`;
}
