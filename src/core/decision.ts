// The decision for one incoming message (design section 5.2).

import { RELAY_BRANDS, RELAY_SERVICES } from "../data/relayServices";
import { addressLike, isPublic, normalizeAddress, parseSender, smartTarget } from "./address";
import { checkSender, explicitFailure, serverWord, trustFailure } from "./authResults";
import type { ServerWord } from "./authResults";
import { firstBack, isAvailable, runChain, verdictHolds } from "./chain";
import type { ChainResult, Verdict } from "./chain";
import { isTimeout } from "./diagnostics";
import { accountAsksAi, accountProtected, resolveProtectedFolders, resolveSentFolders } from "./folders";
import { isNetworkFailure } from "./diagnostics";
import { coAuthorsOf, forwardKeptAway, fromOfSeveral, resolveEffectiveSender } from "./forward";
import type { EffectiveSender, ForwardTexts } from "./forward";
import { authoredByUser, automatic, deliveredBy, fromAuthors, learnRecipientsOf, recipientsOf, SENT_HEADERS_MS, sentCopyByUser } from "./learning";
import { aiListedAnotherAddress, entryKey, keyOf, matchSender } from "./lists";
import type { EntryMap, NewEntry } from "./lists";
import { neverBlockedDomains } from "./commands";
import { logEntry } from "./log";
import { failedTrustedSender } from "./logAction";
import { processedId, processedIds, sameHeaders } from "./processed";
import { REASONS, UNREADABLE_TIMEOUT } from "./reasons";
import { MoveCancelled, moveMessages } from "./move";
import { buildPayload, MAX_BODY_MESSAGE_SIZE, NOT_SPAM_SAMPLE_PAYLOAD, SAMPLE_PAYLOAD } from "./payload";
import type { AiPort, MailPort, MimePart, SendGuard } from "./ports";
import { FolderNotFound, ReadTimedOut, sameFolder } from "./ports";
import { forwardResolution, NEXT_CHECK_MS, reserveThenCheck, ScoringPaused, SERVICE_PAUSE_MS, SERVICE_WAIT_MS, SOON_MS, UNREADABLE_TRIES } from "./recent";
import { mentionedIn } from "./mentioned";
import type { Mentioned } from "./mentioned";
import { sourceTexts } from "./rawText";
import type { ScoringPause, TryKind } from "./recent";
import { isSpam } from "./score";
import type { AppState } from "./state";
import type { AccessPoint, Action, Entry, FolderRef, LogEntry, MessageInfo, Outcome, Sender, Target } from "./types";

/** The From of the text sent to an AI service when no address can be read from it. */
const NO_READABLE_ADDRESS = "(no readable address)";

/**
 * Added to the prompt for mail in the name of a sender on the white list. The prompt says that senders whose mail the
 * recipient wants never reach the service, so their newsletters would be spam.
 */
const WANTED_SENDER = `One exception for this email: its From names a sender whose mail the recipient
wants, newsletters and marketing included, but the mail server could not
confirm that the sender is real. Call it spam only when it looks like a scam,
phishing or an email forged in the name of that sender.`;

/** The text sent to an AI service, or why it is never sent. */
interface Payload {
  text: string;
  /**
   * Null: the text may be sent. "encrypted": all of the text of the message is encrypted, and nothing is sent.
   * "unreadable": whether it is encrypted cannot be told, or Thunderbird did not give its text, and nothing is sent
   * either.
   */
  withheld: "encrypted" | "unreadable" | null;
  /**
   * True when Thunderbird did not give the text of a message without encrypted parts (an error, or not in time):
   * withheld, it waits; on the last try the text is left out, and a verdict on it lists nobody and trusts nobody.
   */
  textUnread?: true;
  /**
   * True, with textUnread, when the Content-Type headers of the message name different types: its text is never read
   * and left out at once, without waiting, and a verdict on it lists nobody.
   */
  untold?: true;
  /**
   * True, with textUnread, when the message is larger than 5 MB: its text is left out at once, without waiting, and a
   * verdict on it lists nobody, as for a text that could not be read.
   */
  large?: true;
  /**
   * True for mail of a sender on the white list whose From the account's server failed or could not be checked: the
   * question is then only whether the mail is a fraud, see WANTED_SENDER.
   */
  wanted?: true;
  /** The other add-ons are asked about these before it goes, see DecisionDeps.exclusion. */
  mentioned: () => Promise<Mentioned>;
}

/**
 * What the other add-ons of the owner say about a message whose addresses they were asked about, right before it goes
 * to an AI service: `excluded` by an entry of one of them; `silent`, one that is installed gave no answer; `unread`, one
 * is installed and nobody knows every address in the message (see Mentioned.partly). `elsewhere`: that add-on is not
 * installed here, and its record in the mailbox says so, or could not be read. Null: it may go.
 */
export type Barred = { is: "excluded"; by: string; entry: string; elsewhere?: true } | { is: "silent"; by: string; elsewhere?: true } | { is: "unread" } | null;

/** The first line of an OpenPGP message in ASCII armor, and its last line. */
const PGP_ARMOR = "-----BEGIN PGP MESSAGE-----";
const PGP_ARMOR_END = "-----END PGP MESSAGE-----";

/**
 * The text without the OpenPGP messages it holds: every block from the first line of an armor to its last line, or to
 * the end of the text when the last line is missing. One pass, so that many blocks cost no time.
 */
function withoutArmor(text: string): string {
  const kept: string[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(PGP_ARMOR, from);
    if (start < 0) {
      kept.push(text.slice(from));
      break;
    }
    kept.push(text.slice(from, start));
    const end = text.indexOf(PGP_ARMOR_END, start + PGP_ARMOR.length);
    if (end < 0) {
      break;
    }
    from = end + PGP_ARMOR_END.length;
  }
  return kept.join("");
}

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

/**
 * A file name with its RFC 2047 encoded words of the Q form decoded, byte by byte, which is enough to read its ending;
 * null when it holds one that is not read here (the B form, which a lowercased value no longer gives right).
 */
function decodedName(name: string): string | null {
  const decoded = name.replace(/=\?[^?\s]*\?q\?([^?\s]*)\?=/gi, (_all, text: string) =>
    text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
  );
  return decoded.includes("=?") ? null : decoded;
}

/** The name without the quotes, spaces and dots a sender can put after it. */
function nameEnd(name: string): string {
  return name.replace(/["'\s.]+$/, "");
}

/**
 * What the file names of an application/octet-stream part say: "encrypted" when one of them ends in ".p7m" (S/MIME
 * enveloped data, as some programs send it, "smime.p7m"); "unreadable" when one cannot be read or they give different
 * extensions, so that the name Thunderbird goes by may be another one; "plain" otherwise. Every name counts: the
 * name Thunderbird gives the part and those of every Content-Type and Content-Disposition value.
 */
function octetEncryption(names: readonly string[]): Encryption {
  const decoded = names.map(decodedName);
  if (decoded.some((name) => name !== null && nameEnd(name).endsWith(".p7m"))) {
    return "encrypted";
  }
  const extensions = new Set<string>();
  for (const name of decoded) {
    if (name === null) {
      return "unreadable";
    }
    const end = nameEnd(name);
    const dot = end.lastIndexOf(".");
    extensions.add(dot < 0 ? "" : end.slice(dot + 1).trim());
  }
  return extensions.size > 1 ? "unreadable" : "plain";
}

/**
 * What a Content-Type says: OpenPGP/MIME and S/MIME with enveloped data (or no smime-type) are encrypted, signed-only
 * S/MIME says so in its parsed parameters. An S/MIME part whose kind cannot be told (an unknown, repeated or
 * unreadable smime-type, or compressed data, which can hold anything) is unreadable. `names`: the file names of the
 * part, which decide for application/octet-stream (see octetEncryption).
 */
function typeEncryption(type: string, names: readonly string[] = []): Encryption {
  const media = mediaType(type);
  if (media === "multipart/encrypted" || media === "application/pgp-encrypted") {
    return "encrypted";
  }
  if (media === "application/octet-stream") {
    return octetEncryption([...names, ...fileNames(type)]);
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

/** The media type of a Content-Type value as types are compared: an "x-" type is its registered one ("application/x-pkcs7-mime"). */
const mediaKind = (type: string): string => mediaType(type).replace("/x-", "/");

/**
 * The Content-Type values that say something, lowercased: a value without parameters next to one of the same media
 * type with parameters is that value without its detail, as Thunderbird reports a type, and adds nothing.
 */
function tellingTypes(types: readonly string[]): string[] {
  const values = types.map((type) => type.trim().toLowerCase()).filter((type) => type !== "");
  const detailed = new Set(values.filter((type) => type.includes(";")).map(mediaKind));
  return values.filter((type) => type.includes(";") || !detailed.has(mediaKind(type)));
}

/**
 * True when Content-Type values name different media types (see tellingTypes). message/rfc822 next to another type is
 * the envelope of a message whose own header gives the other, and application/octet-stream next to another type is
 * that type unnamed: neither disagrees.
 */
function typesDisagree(types: readonly string[]): boolean {
  const media = new Set(tellingTypes(types).map(mediaKind));
  for (const generic of ["message/rfc822", "application/octet-stream"]) {
    if (media.size > 1) {
      media.delete(generic);
    }
  }
  return media.size > 1;
}

/**
 * What every Content-Type of one part says together (the values of its headers and the type Thunderbird parsed),
 * with its file names: "encrypted" when one of them says so; "unreadable" when one cannot be read or they name
 * different media types (see typesDisagree), so that a plain first value never hides an encrypted one; "plain"
 * otherwise. Each value is read, a generic one too, so that a .p7m file counts.
 */
function typesEncryption(types: readonly string[], names: readonly string[]): Encryption {
  let result: Encryption = "plain";
  for (const type of tellingTypes(types)) {
    const said = typeEncryption(type, names);
    if (said === "encrypted") {
      return "encrypted";
    }
    if (said === "unreadable") {
      result = "unreadable";
    }
  }
  return typesDisagree(types) ? "unreadable" : result;
}

/** The file names a part gives: Thunderbird's name of the part and the names of every Content-Disposition value. */
function partNames(part: Pick<MimePart, "filename" | "dispositions">): string[] {
  return [...(part.filename === undefined ? [] : [part.filename.toLowerCase()]), ...(part.dispositions ?? []).flatMap(fileNames)];
}

/**
 * What Thunderbird says of a message in which it found encrypted content and left it as the message carries it (an
 * OpenPGP armor in a text part, an encrypted part): the parts keep their types and the text its armor, which tell what
 * is encrypted, so that only the text outside them goes. The text is then read from the structure, never through a
 * read that may decrypt.
 */
const DECRYPTION_SKIPPED = "skipped";

/** Parts nested deeper than this are not looked at: they count as parts that may be encrypted. */
const MAX_STRUCTURE_DEPTH = 64;

/**
 * Whether a part may be encrypted, by what it says of itself: an encrypted type, a .p7m file, types or file names
 * that disagree or cannot be read, a part Thunderbird says it decrypted or failed to decrypt (not one where it skipped
 * decrypting, see DECRYPTION_SKIPPED), or a part where the structure was cut at its depth limit. Neither its text nor
 * that of a part inside it is ever read for an AI service.
 */
function sealedPart(part: MimePart, depth: number): boolean {
  if (depth >= MAX_STRUCTURE_DEPTH || part.truncated === true || (part.decryption !== undefined && part.decryption !== "none" && part.decryption !== DECRYPTION_SKIPPED)) {
    return true;
  }
  return typesEncryption([part.contentType, ...(part.otherTypes ?? [])], partNames(part)) !== "plain";
}

/**
 * True when a part at any depth may be encrypted (see sealedPart), a text part holds the armor of an OpenPGP message,
 * or Thunderbird found encrypted content it did not decrypt.
 */
function holdsSealed(part: MimePart, depth: number): boolean {
  if (sealedPart(part, depth) || part.decryption === DECRYPTION_SKIPPED || (part.body !== undefined && part.body.includes(PGP_ARMOR))) {
    return true;
  }
  return part.parts.some((inner) => holdsSealed(inner, depth + 1));
}

/**
 * True when the headers of a part make it a file: a file name in one of its Content-Type or Content-Disposition
 * values, or an attachment disposition. This is what tells a multipart attachment, whatever name Thunderbird gives it.
 */
function filedByHeaders(part: MimePart): boolean {
  const types = [part.contentType, ...(part.otherTypes ?? [])];
  return types.some((type) => fileNames(type).length > 0) || (part.dispositions ?? []).some((value) => mediaType(value) === "attachment" || fileNames(value).length > 0);
}

/** True when a part is a file: by its headers (see filedByHeaders), or by the name Thunderbird gives it. */
function filePart(part: MimePart): boolean {
  return part.filename !== undefined || filedByHeaders(part);
}

/** True when a part below the top is a file: a part with parts inside by its headers alone, any other part by its name too. */
const fileBelowTop = (part: MimePart): boolean => (part.parts.length > 0 ? filedByHeaders(part) : filePart(part));

/**
 * True when one of the types of a part is a message type: below the top, an attached message. Thunderbird can give
 * such a part the type message/rfc822 with the headers of the attached message, whose own Content-Type then stands
 * first (see toMimePart in tb/mail.ts).
 */
function messagePart(part: MimePart): boolean {
  return [part.contentType, ...(part.otherTypes ?? [])].some((type) => mediaType(type).startsWith("message/"));
}

/**
 * The text parts Thunderbird shows of a message, in order, outside every part that may be encrypted: text/plain and
 * text/html parts that are no file, never inside an attached message. A file or an attached message below the top is
 * left out with every part inside it before those are looked at, so that the plain or HTML text of a multipart
 * attachment never counts as text of the message.
 */
function shownParts(part: MimePart, depth: number, found: MimePart[]): void {
  if (sealedPart(part, depth) || (depth > 0 && (fileBelowTop(part) || messagePart(part)))) {
    return;
  }
  if (part.parts.length > 0) {
    for (const inner of part.parts) {
      shownParts(inner, depth + 1, found);
    }
    return;
  }
  const media = mediaType(part.contentType);
  if ((media === "text/plain" || media === "text/html") && part.body !== undefined && !filePart(part)) {
    found.push(part);
  }
}

/** Every text of a message as its parts hold it, HTML as it is written, also of files. */
function* writtenTexts(part: MimePart): Iterable<string> {
  if (part.body !== undefined) {
    yield part.body;
  }
  for (const inner of part.parts) {
    yield* writtenTexts(inner);
  }
}

/** The parts of a message that are called a message: attached ones, and reports (message/delivery-status). */
const messageParts = (part: MimePart): MimePart[] => part.parts.flatMap((inner) => (messagePart(inner) ? [inner] : messageParts(inner)));

/** The types that hold a whole message, which Thunderbird 153 gives as one of its own. */
const WHOLE_MESSAGES: ReadonlySet<string> = new Set(["message/rfc822", "message/global", "message/news"]);
const wholeMessage = (part: MimePart): boolean => [part.contentType, ...(part.otherTypes ?? [])].some((type) => WHOLE_MESSAGES.has(mediaType(type)));

/** How many attached messages are searched, at any depth. A message with more counts as one that could not be searched. */
const ATTACHED_LIMIT = 50;

/**
 * True when a multipart file below the top (a multipart attachment, see filedByHeaders) holds a plain or HTML part,
 * which Thunderbird's list of the inline text parts of a message may give with the text of the message. An attached
 * message is not looked into: that list leaves it out.
 */
function holdsFiledText(part: MimePart, depth: number, inFile = false): boolean {
  if (depth > 0 && messagePart(part)) {
    return false;
  }
  if (part.parts.length === 0) {
    const media = mediaType(part.contentType);
    return inFile && (media === "text/plain" || media === "text/html");
  }
  const file = inFile || (depth > 0 && filedByHeaders(part));
  return part.parts.some((inner) => holdsFiledText(inner, depth + 1, file));
}

/** What the structure says before any text of the message is read, see MessageReader.layout. */
interface Layout {
  /**
   * True when a part may be encrypted or a text holds an OpenPGP armor (see holdsSealed): the text is then read from
   * the structure, outside every such part and without the armor, and never through a read that may decrypt.
   */
  sealed: boolean;
  /**
   * True when a multipart attachment holds a plain or HTML part (see holdsFiledText): the text of a message without a
   * part that may be encrypted is then read from the structure too, outside the attachment.
   */
  filed?: true;
  /** The structure, or null when the headers of the message already say that the message as a whole may be encrypted. */
  structure: MimePart | null;
  /**
   * True when the Content-Type headers of the message itself name different types (see typesDisagree), so that which
   * of them Thunderbird goes by cannot be told: none of its text and nothing of its structure is read, and it is
   * scored on its headers alone.
   */
  untold?: true;
}

/**
 * The text of a message as read for an AI service: the text; "large" when the message is larger than 5 MB, so that its
 * text is left out; "encrypted" when all of it is encrypted; "unreadable" when the headers or the structure cannot be
 * read, or the text outside the parts that may be encrypted, so that whether it is all encrypted cannot be told;
 * "unread" when Thunderbird did not give the text of a message without such parts; "untold" when the type of the
 * message cannot be told (see Layout.untold), so that none of its text is read.
 */
type ShownText = { kind: "text"; text: string } | { kind: "large" } | { kind: "encrypted" } | { kind: "unreadable" } | { kind: "unread" } | { kind: "untold" };

/**
 * How often the decision waits for a reply whose lookup cannot be done or whose original message's recipients cannot be
 * read, or for another add-on that does not say whom it excludes: the fifth time it decides, two of them within seconds
 * (see SOON_MS). A reply whose original message is not found does not wait (see unfoundReplies). A message whose
 * encryption, sender or text cannot be read waits longer, over about a day (UNREADABLE_TRIES in core/recent.ts, the
 * checks wait between its tries). The tries are counted per message in the stored record of tries (see MessageTries in
 * core/recent.ts), by the identity of the message, so that a background page that is unloaded between the checks goes on
 * counting where it stopped.
 */
const CHECK_TRIES = 5;

/**
 * How many of the newest References of a reply are looked up, next to In-Reply-To. Older ones are not: counting them
 * as not checked would let any message with many references skip the filter. Few, because the sender writes them, each
 * costs a search in every account, and the message waits in the Inbox meanwhile.
 */
const REPLY_REFERENCES = 10;
/**
 * How many copies of one id that may be the user's own (see learnRepliedTo) are looked at: more are not read, and the
 * lookup counts as not checked.
 */
const REPLY_COPIES = 10;
/** How many copies of one id are gone through at most, candidates or not: the rest is not read, and nothing counts as unchecked for it. */
const REPLY_SCANNED = 1000;

/** What the lookup of the messages a reply names found, see learnRepliedTo. */
interface ReplyLookup {
  found: boolean;
  incomplete: boolean;
  unchecked: boolean;
  /** No message of the user's own, but one of a sender on the white list in the reply's account: a trusted conversation. */
  trusted: boolean;
}

/** The lookup of a message that names no other one. */
const NOT_A_REPLY: ReplyLookup = { found: false, incomplete: false, unchecked: false, trusted: false };

/**
 * Remembers that a message (`copy`, its identity) answers one of the user's own (`found`), and says whether it was
 * found now or at an earlier try, so that a later try whose lookup fails still knows it. Kept in the stored record of
 * tries, also after the message is decided, for a later test of it.
 */
function answersOwnMessage(state: AppState, copy: string, found: boolean, now: number): boolean {
  if (found) {
    state.tries.mark(copy, "own", now);
  }
  return found || state.tries.marked(copy, "own");
}

/** So long after each failed try to move a message it is tried again. */
const MOVE_WAITS_MS: readonly number[] = [500, 3_000, 10_000];

/**
 * The message as Thunderbird holds it in its folder now, or null when it is not there any more: the one that still has
 * its id, whatever its size became when it was loaded, else the one with its identity (see processedIds) or one of
 * `also`, the identities it got when it was loaded. One without a Message-ID is looked for by its exact Date.
 */
async function sameMessage(mail: MailPort, message: MessageInfo, also: readonly string[]): Promise<MessageInfo | null> {
  const { folder } = message;
  if (folder === null) {
    return message; // It cannot be looked up.
  }
  const copies = [...(await processedIds(message)), ...also];
  const second = Math.floor(message.date / 1000) * 1000;
  const pages = message.headerMessageId === "" ? mail.messagesSince(folder, second, second + 999) : mail.findByMessageId(message.accountId, message.headerMessageId, [folder]);
  /** The best so far: its place among the identities, the one the message had first. */
  let best: { found: MessageInfo; place: number } | null = null;
  for await (const page of pages) {
    for (const found of page) {
      if (!sameFolder(found.folder, folder)) {
        continue;
      }
      if (found.id === message.id && sameHeaders(found, message)) {
        return found;
      }
      const place = copies.indexOf(await processedId(found));
      if (place !== -1 && (best === null || place < best.place)) {
        best = { found, place };
      }
    }
  }
  return best?.found ?? null;
}

/**
 * Where a message is that left its folder while it was decided (the user filed or deleted it, or another program did):
 * seen "elsewhere" in Thunderbird, or "gone", when it was not found in its folder nor anywhere else.
 */
type Left = "elsewhere" | "gone";

/**
 * The message as it lies in its folder now, or how it left it. Thunderbird's id tells at once; only when that is gone
 * or another message's, or `byId` is false (a move by it just failed), is the message searched for. When Thunderbird
 * cannot say where it is, it counts as still there: a failure to look must not leave spam in the Inbox.
 */
async function whereNow(mail: MailPort, message: MessageInfo, also: readonly string[], byId: boolean): Promise<MessageInfo | Left> {
  if (message.folder === null) {
    return message;
  }
  const known = byId ? await mail.current(message.id).catch(() => null) : null;
  if (known !== null && sameHeaders({ ...known, accountId: message.accountId }, message)) {
    return sameFolder(known.folder, message.folder) ? known : "elsewhere";
  }
  try {
    const found = await sameMessage(mail, message, also);
    if (found !== null) {
      return found;
    }
  } catch (error) {
    if (!(error instanceof FolderNotFound)) {
      return message;
    }
  }
  if (message.headerMessageId === "") {
    return "gone"; // Nothing finds it in the other folders.
  }
  try {
    const copies = [...(await processedIds(message)), ...also];
    for await (const page of mail.findByMessageId(message.accountId, message.headerMessageId)) {
      for (const found of page) {
        if (copies.includes(await processedId(found))) {
          return "elsewhere";
        }
      }
    }
  } catch {
    // It is not in its folder, and where it is instead is not known.
  }
  return "gone";
}

/** The longest Message-ID that is read: the longest line RFC 5322 allows, since an id is never folded. */
const MESSAGE_ID_LIMIT = 998;

/** The ids in angle brackets of a text from its start, at most `count`: one pass that stops after them. */
function firstIds(text: string, count: number): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(new RegExp(`<([^<>\\s]{1,${MESSAGE_ID_LIMIT}})>`, "g"))) {
    ids.push(match[1] as string);
    if (ids.length >= count) {
      break;
    }
  }
  return ids;
}

/**
 * The ids in angle brackets of a text from its end, the newest first, at most `count`, as firstIds reads them: one
 * pass from the end that stops after them, so that neither a long header nor a long run of other text hides the
 * newest ones or costs time.
 */
function newestIds(text: string, count: number): string[] {
  const ids: string[] = [];
  /** Where the ">" of the id being read stands, or -1 outside one. */
  let end = -1;
  for (let index = text.length - 1; index >= 0 && ids.length < count; index -= 1) {
    const char = text.charAt(index);
    if (char === ">") {
      end = index;
    } else if (end < 0) {
      continue;
    } else if (char === "<") {
      if (end - index > 1) {
        ids.push(text.slice(index + 1, end));
      }
      end = -1;
    } else if (/\s/.test(char) || end - index > MESSAGE_ID_LIMIT) {
      end = -1;
    }
  }
  return ids;
}

/**
 * The Message-IDs a reply names, without angle brackets: In-Reply-To first, then the newest References, read from the
 * end of all its values, the newest first, at most one more than REPLY_REFERENCES in all, so that each message costs
 * a bounded number of lookups. Every id up to the longest line RFC 5322 allows is read.
 */
export function repliedIds(headers: Record<string, string[]>): string[] {
  const parents = firstIds((headers["in-reply-to"] ?? []).join(" "), REPLY_REFERENCES + 1);
  const references = newestIds((headers["references"] ?? []).join(" "), REPLY_REFERENCES);
  return [...new Set([...parents, ...references])].slice(0, REPLY_REFERENCES + 1);
}

/** Decisions that were not made: the message is left for the next check. See isDeferred. */
const deferredEntries = new WeakSet<LogEntry>();
/** Decisions about a sender the user may have written to all the same: none of the messages a reply names was found, or a Sent folder could not be read. See awaitsOriginal. */
const unfoundReplies = new WeakSet<LogEntry>();
/** The key of the black list entry an AI verdict names in the detail of its decision, see listedByVerdict. */
const verdictEntries = new WeakMap<LogEntry, string>();
/** The key of the black list entry that decided a blocked message, see blockingEntry. */
const blockedEntries = new WeakMap<LogEntry, string>();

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
 * The white list entry that the log entry of a decision brings along, to be stored in the same write: the address of
 * a sender whose mail passed, while the user trusts such senders (REASONS.aiBelowTrusted), in the scope of new
 * entries. Null for any other entry, and when the sender is on a list by now, observation mode came on, or no earlier
 * real message of the address passed under the same checks (the record of verified passes, read before this entry
 * joins it, no longer holds it): the entry is then logged as one that passed.
 */
export function trustOnPass(entry: LogEntry, state: Pick<AppState, "entries" | "newEntryScope" | "trustPasses">): NewEntry | null {
  if (entry.reason !== REASONS.aiBelowTrusted) {
    return null;
  }
  const sender = parseSender(entry.sender);
  if (
    sender === null ||
    entry.test ||
    entry.observed ||
    matchSender(state.entries, sender, entry.accountId) !== null ||
    !state.trustPasses.has({ kind: "address", value: sender.address })
  ) {
    entry.reason = REASONS.aiBelow;
    return null;
  }
  return { list: "white", kind: "address", value: sender.address, scope: state.newEntryScope(entry.accountId), source: "ai" };
}

/** The deferred entries of messages that wait for a service, and until when. */
const serviceEntries = new WeakMap<LogEntry, number>();

/** Until when the message of a deferred entry waits for an AI service that pauses for a moment or could not be reached. */
export function waitsForService(entry: LogEntry): number | undefined {
  return serviceEntries.get(entry);
}

/** The deferred entries of messages that were no longer in their folder when their decision was to be carried out. */
const leftEntries = new WeakMap<LogEntry, Left>();

/** How the message of a deferred entry left its folder while it was decided: nothing was listed or moved for it. Undefined when it did not. */
export function leftFolder(entry: LogEntry): Left | undefined {
  return leftEntries.get(entry);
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

/** The black list entry that moved the message away: the one its verdict made, or the one that was there. Null when there is none. */
export function blockingEntry(entry: LogEntry, entries: EntryMap): Entry | null {
  const key = entry.action !== "junk" || entry.observed ? undefined : entry.outcome === "blocked" ? blockedEntries.get(entry) : entry.reason === REASONS.aiAbove ? verdictEntries.get(entry) : undefined;
  const found = key === undefined ? undefined : entries.get(key);
  return found?.list === "black" ? found : null;
}

/**
 * True for an entry of a decision that moved a reply away by an AI verdict or the setting for mail without one, although
 * the message it answers was not found: it may be one of the user's own that Thunderbird has not loaded yet. The engine
 * looks for it for a while and brings the reply back (see Engine.restoreReplies). Not for a move by the lists.
 */
export function awaitsOriginal(entry: LogEntry): boolean {
  return unfoundReplies.has(entry) && (entry.outcome === "spam" || entry.outcome === "no-verdict") && (entry.action === "junk" || entry.action === "screening") && !entry.observed;
}

/** Reads the expensive parts of a message at most once. */
/** A read that runs at its first call, once: every later call gets the same promise. */
function once<T>(read: () => Promise<T>): () => Promise<T> {
  let promise: Promise<T> | null = null;
  return () => (promise ??= read());
}

export class MessageReader {
  private headersPromise: Promise<Record<string, string[]>> | null = null;
  /** The first read of the message that failed (its headers, its structure or its text), for the Log. */
  failure: { error: unknown } | null = null;

  constructor(
    private readonly mail: MailPort,
    readonly message: MessageInfo,
    /**
     * The domains the user named as the receiving server's own (AppState.serverDomains), as they are when the server's
     * word is asked: a domain the user removes while a message is scored no longer counts for it.
     */
    private readonly serverDomains: () => ReadonlySet<string>,
    /** The headers when they were read already, for example to tell when the message arrived. */
    headers?: Promise<Record<string, string[]>>,
    /** Thunderbird's parser of mailbox values, or the engine's cache of it (the screening sweep). */
    private readonly parse: (raw: string) => Promise<string[]> = (raw) => mail.parseAddresses(raw),
  ) {
    if (headers !== undefined) {
      this.headersPromise = headers;
      headers.catch((error: unknown) => this.failed(error));
    }
  }

  headers(): Promise<Record<string, string[]>> {
    if (this.headersPromise === null) {
      const read = this.mail.headers(this.message.id);
      read.catch((error: unknown) => this.failed(error));
      this.headersPromise = read;
    }
    return this.headersPromise;
  }

  /** Keeps the first read that failed. */
  private failed(error: unknown): void {
    this.failure ??= { error };
  }

  /** The server's word as it was last worked out, with the named domains it was worked out for. */
  private worded: { domains: ReadonlySet<string>; word: Promise<ServerWord> } | null = null;

  /**
   * The receiving server's word about the sender of the message (see serverWord in core/authResults.ts), worked out
   * once from its headers, whoever asks, and again when the set of the domains the user named as the server's own is
   * another one: AppState.refreshDerived makes a new set whenever settings are saved, so a domain the user removed
   * stops counting for a message that is being scored. Only the parsing is done again, the headers are read once.
   * Rejects when the headers cannot be read.
   */
  word(): Promise<ServerWord> {
    const domains = this.serverDomains();
    if (this.worded?.domains !== domains) {
      this.worded = { domains, word: this.headers().then((headers) => serverWord(headers, domains)) };
    }
    return this.worded.word;
  }

  /** The headers when they were read already (or are being read), or null: nothing is read for this. */
  headersIfRead(): Promise<Record<string, string[]>> | null {
    return this.headersPromise;
  }

  /**
   * The From the lists decide by. Thunderbird's author of a message keeps only the first mailbox of a From that names
   * several, so the From header itself is read: a From of several authors is seen as one (see fromOfSeveral). Thunderbird's
   * author stands for it when the headers cannot be read or hold no From.
   */
  private async fromValue(): Promise<string> {
    try {
      const values = ((await this.headers()).from ?? []).filter((value) => value.trim() !== "");
      return values.length > 0 ? values.join(", ") : this.message.author;
    } catch {
      return this.message.author;
    }
  }

  /**
   * The text the user sees as Thunderbird gives it, see MailPort.bodyText: read only for a message without a part that
   * may be encrypted, because Thunderbird can decrypt for that read, and without a multipart attachment that holds
   * text (see Layout.filed).
   */
  private readonly inlineText = once(() => this.mail.bodyText(this.message.id));

  /**
   * The texts a wrapped forward can name its original sender in, whatever the size of the message (only their start is
   * searched): see MailPort.forwardTexts, or, for a message with a part that may be encrypted or a multipart attachment
   * that holds text, the text outside them as the structure gives it. Rejects when they cannot be read, also when the
   * structure cannot.
   */
  readonly forwardTexts = once(() => this.readForwardTexts());

  private async readForwardTexts(): Promise<ForwardTexts> {
    const layout = await this.layout();
    if (layout === null) {
      throw new Error("The structure of the message could not be read");
    }
    if (layout.sealed || layout.filed === true) {
      if (layout.structure === null) {
        return { plain: null, html: null };
      }
      const { plain, html } = await this.textsOutside(layout.structure);
      return { plain: plain[0] ?? null, html };
    }
    return this.mail.forwardTexts(this.message.id);
  }

  /**
   * What the structure says before any text is read, read once: null when the headers or the structure cannot be
   * read. Thunderbird can decrypt such mail for add-ons, so encryption is told from what it reports without decrypting:
   * every Content-Type of the headers, and the structure (see holdsSealed).
   */
  readonly layout = once(() => this.readLayout());

  private async readLayout(): Promise<Layout | null> {
    let top: Encryption;
    try {
      // Every Content-Type of the message, not only the first one.
      const headers = await this.headers();
      const types = headers["content-type"] ?? [];
      if (typesDisagree(types)) {
        // A plain one can stand next to an encrypted one: nothing that may decrypt is read, and nothing of the text.
        return { sealed: true, structure: null, untold: true };
      }
      top = typesEncryption(types, (headers["content-disposition"] ?? []).flatMap(fileNames));
    } catch {
      return null;
    }
    if (top !== "plain") {
      // The message as a whole may be encrypted: nothing of it stands outside.
      return { sealed: true, structure: null };
    }
    let structure: MimePart;
    try {
      structure = await this.mail.structure(this.message.id);
    } catch (error) {
      this.failed(error);
      return null;
    }
    const layout: Layout = { sealed: holdsSealed(structure, 0), structure };
    if (holdsFiledText(structure, 0)) {
      layout.filed = true;
    }
    return layout;
  }

  /**
   * The text of the parts outside every part that may be encrypted, as Thunderbird shows them (see shownParts): the
   * HTML parts when one of them gives text, otherwise the plain parts, joined with a blank line.
   */
  private async textOutside(structure: MimePart): Promise<string> {
    const { plain, html } = await this.textsOutside(structure);
    return html ?? plain.join("\n\n");
  }

  /**
   * The plain parts there that give text, and the HTML parts converted to plain text and joined, null when none gives
   * text, each without its OpenPGP armor. Rejects when a conversion fails.
   */
  private async textsOutside(structure: MimePart): Promise<{ plain: string[]; html: string | null }> {
    const parts: MimePart[] = [];
    shownParts(structure, 0, parts);
    const plain: string[] = [];
    const html: string[] = [];
    for (const part of parts) {
      const text = withoutArmor(part.body ?? "");
      if (text.trim() === "") {
        continue;
      }
      (mediaType(part.contentType) === "text/html" ? html : plain).push(text);
    }
    const converted: string[] = [];
    for (const text of html) {
      const shown = withoutArmor(await this.mail.plainText(text));
      if (shown.trim() !== "") {
        converted.push(shown);
      }
    }
    return { plain, html: converted.length > 0 ? converted.join("\n\n") : null };
  }

  /** The text for an AI service, read once, see ShownText. */
  private readonly shownText = once(() => this.readShown());

  private async readShown(): Promise<ShownText> {
    const layout = await this.layout();
    if (layout === null) {
      return { kind: "unreadable" };
    }
    if (layout.untold === true) {
      return { kind: "untold" };
    }
    if (layout.sealed) {
      if (layout.structure === null) {
        return { kind: "encrypted" };
      }
      let text: string;
      try {
        text = await this.textOutside(layout.structure);
      } catch (error) {
        // Whether any text stands outside the encrypted parts cannot be told.
        this.failed(error);
        return { kind: "unreadable" };
      }
      if (text.trim() === "") {
        return { kind: "encrypted" };
      }
      // Read in full to tell whether it is all encrypted; only its text is left out.
      return this.message.size > MAX_BODY_MESSAGE_SIZE ? { kind: "large" } : { kind: "text", text };
    }
    if (this.message.size > MAX_BODY_MESSAGE_SIZE) {
      return { kind: "large" };
    }
    let text: string;
    try {
      // Thunderbird's list of inline text parts may give the text inside a multipart attachment with that of the
      // message: such a message is read from its structure, outside the attachment.
      text = layout.filed === true && layout.structure !== null ? await this.textOutside(layout.structure) : await this.inlineText();
    } catch (error) {
      this.failed(error);
      return { kind: "unread" };
    }
    // An armor the structure did not show stands in the text: it is cut as well, and without other text nothing goes.
    const cut = withoutArmor(text);
    return cut !== text && cut.trim() === "" ? { kind: "encrypted" } : { kind: "text", text: cut };
  }

  /**
   * The sender the lists decide about. For a sender on the white list it also says whether the account's server
   * failed the message (see failedVerification), so that a block command never lists a sender the user writes to
   * because somebody forged its address. `forgedToo`, for the commands: for any other sender too (`forged`), so that a
   * block command only moves such a message, and "Block anyway" says that it lists a sender whose From the server failed.
   * For the original sender of a wrapped forward that is the From of the forwarding mailbox, as for a sender on the white
   * list: a forward the server failed is not known to come from that mailbox, nor its original sender to be real.
   * `own`: the user's own addresses, when the caller knows them: next to other authors in From they are never the
   * sender (see resolveEffectiveSender).
   */
  async effectiveSender(state: AppState, forgedToo = false, own?: ReadonlySet<string>): Promise<EffectiveSender> {
    const effective = await resolveEffectiveSender(
      await this.fromValue(),
      state.forwardingMailboxes,
      state.settings.forwardLabels,
      {
        parseAddresses: this.parse,
        headers: () => this.headers(),
        attachedMessageFrom: () => this.mail.attachedMessageFrom(this.message.id, this.message.subject),
        bodyTexts: () => this.forwardTexts(),
      },
      own,
    );
    if (effective.sender === null) {
      return effective;
    }
    if (matchSender(state.entries, effective.sender, this.message.accountId)?.list !== "white") {
      if (!forgedToo) {
        return effective;
      }
      return (await this.failedVerification(effective))?.kind === "failed" ? { ...effective, forged: true } : effective;
    }
    const verification = await this.failedVerification(effective, true);
    if (verification === null) {
      return effective;
    }
    // Headers that cannot be read say nothing: the sender is not released and not listed by a block command either.
    return verification.kind === "failed" ? { ...effective, failed: verification.summary } : { ...effective, failed: "", unread: true };
  }

  /**
   * Whether the message is OpenPGP or S/MIME encrypted as a whole: "encrypted" when no text stands outside the parts
   * that may be encrypted (an encrypted part at any depth, see sealedPart) and the armor of OpenPGP messages; "plain"
   * when there is no such part, or text stands outside them, which goes as other text does (left out of a message
   * larger than 5 MB), or when its type cannot be told (see Layout.untold), which is scored on its headers alone;
   * "unreadable" when the headers or the structure cannot be read, or the text outside such parts, so that nothing can
   * be said.
   */
  async encryption(): Promise<Encryption> {
    const layout = await this.layout();
    if (layout === null) {
      return "unreadable";
    }
    if (!layout.sealed) {
      return "plain";
    }
    const shown = await this.shownText();
    return shown.kind === "text" || shown.kind === "large" || shown.kind === "untold" ? "plain" : shown.kind === "encrypted" ? "encrypted" : "unreadable";
  }

  /**
   * "failed", with the summary of the receiving server, when its own header says DMARC failed for the From domain of
   * the message: the white list then does not trust the sender. For a wrapped forward the headers describe the
   * forwarding mailbox, so its original sender is trusted only while the server does not fail the forwarding mailbox.
   * "unreadable" when the headers cannot be read, so that nothing can be said: the screening sweep does not release
   * such a message, and a block command only moves it. Null otherwise. A newest header of another server than the
   * receiving one (see receivingServer in core/authResults.ts) is taken at its word for a failure.
   * `whiteListed`: asked for a sender the white list would trust (see trustFailure in core/authResults.ts). Then an
   * SPF failure that DMARC did not judge and nothing vouched against counts as failed too: a From the white list holds
   * is worth forging. `byServer` says that the receiving server's own newest word failed the From: only such a
   * message is decided as mail of a sender on neither list and scored; any other failure only withholds trust. For any
   * other sender only the explicit failure counts, so that Block lists as before, and `byServer` is not asked.
   */
  async failedVerification(effective: EffectiveSender, whiteListed = false): Promise<{ kind: "failed"; summary: string; byServer: boolean; unchecked?: true } | { kind: "unreadable" } | null> {
    const checked = effective.forwarder !== null ? parseSender(effective.forwarder) : effective.source === "from" ? effective.sender : null;
    if (checked === null) {
      return null;
    }
    let word: ServerWord;
    try {
      word = await this.word();
    } catch {
      return { kind: "unreadable" };
    }
    if (whiteListed) {
      const failure = trustFailure(word.values, checked, word.serverId);
      return failure === null ? null : { kind: "failed", ...failure };
    }
    const summary = explicitFailure(word.values, checked, word.serverId);
    return summary === null ? null : { kind: "failed", summary, byServer: false };
  }

  /**
   * The failure for which the white list does not decide this message (see failedVerification), when `match` is the
   * entry of its sender there. Null for any other entry and for a From that was recovered from an unreadable value,
   * which is never trusted anyway. Asked for a decision and for a test by hand: both tell the service then that mail of
   * this sender is wanted (Payload.wanted).
   */
  async trustFailed(effective: EffectiveSender, match: Entry | null): ReturnType<MessageReader["failedVerification"]> {
    return match === null || match.list !== "white" || effective.recovered === true ? null : this.failedVerification(effective, true);
  }

  /**
   * True when the headers show that the message was carried for somebody else: a mailing list (List-Id or List-Post),
   * a Sender of another registrable domain than the From, or a Reply-To of another registrable domain: a booking site,
   * a contact form or a help desk sends in its own name and has the answer go to the person it carries. Every value
   * and every mailbox in it counts: one that cannot be read, or Sender values that name different addresses, count as
   * carried for others too.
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
    /** The addresses of every value of a header, or null when a value gives none or one of another domain. */
    const sameDomain = async (name: string): Promise<Set<string> | null> => {
      const found = new Set<string>();
      for (const value of (headers[name] ?? []).filter((item) => item.trim() !== "")) {
        const addresses = await this.addressesOf([value]);
        if (addresses.length === 0 || addresses.some((address) => parseSender(address)?.domain !== sender.domain)) {
          return null;
        }
        addresses.forEach((address) => found.add(address));
      }
      return found;
    };
    // A message has one Sender: several that differ say that it is not clear who sent it.
    const senders = await sameDomain("sender");
    return senders === null || senders.size > 1 || (await sameDomain("reply-to")) === null;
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
   * The text sent to the AI. A missing Reply-To never stops scoring. The text of a message with parts that may be
   * encrypted is the text outside them, without the armor of OpenPGP messages; mail whose text is all encrypted is
   * withheld, and so is mail whose encryption cannot be told. A text that Thunderbird did not give (an error, or not
   * in time: a message still being downloaded) is withheld too, so that the message waits for it; `lastTry` leaves it
   * out instead, and the payload says so (`textUnread`). The text of a message whose type cannot be told is left out
   * at once (`textUnread` and `untold`), and so is that of a message larger than 5 MB (`textUnread` and `large`).
   */
  async payload(effective: EffectiveSender, lastTry = false): Promise<Payload> {
    const mentioned = once(() => this.mentioned(effective));
    const shown = await this.shownText();
    if (shown.kind === "encrypted" || shown.kind === "unreadable") {
      return { text: "", withheld: shown.kind, mentioned };
    }
    if (shown.kind === "unread" && !lastTry) {
      return { text: "", withheld: "unreadable", textUnread: true, mentioned };
    }
    let replyTo: string[] = [];
    try {
      const value = (await this.headers())["reply-to"]?.[0];
      replyTo = value === undefined ? [] : await this.addressesOf([value]);
    } catch {
      replyTo = [];
    }
    const body = shown.kind === "text" ? shown.text : "";
    const text = buildPayload({
      // The sender found for the lists, also one found in a From that could not be parsed (see resolveEffectiveSender).
      from: effective.sender?.address ?? effective.forwarder ?? NO_READABLE_ADDRESS,
      replyTo: replyTo.length === 0 ? null : replyTo.join(", "),
      to: await this.addressesOf(this.message.recipients),
      subject: this.message.subject,
      date: this.message.date,
      body,
    });
    const payload = { text, withheld: null, mentioned };
    if (shown.kind === "text") {
      return payload;
    }
    if (shown.kind === "untold") {
      return { ...payload, textUnread: true, untold: true };
    }
    return shown.kind === "large" ? { ...payload, textUnread: true, large: true } : { ...payload, textUnread: true };
  }

  /**
   * The addresses in the message: of the original senders found, of the message as Thunderbird lists it (its author is the
   * forwarding mailbox of a forward), of its text and of every header, and of the messages attached to it: people forward
   * mail as an attachment.
   */
  async mentioned(effective: EffectiveSender): Promise<Mentioned> {
    let whole = true;
    const found = await mentionedIn(this.searchedTexts(effective, () => (whole = false)));
    return whole ? found : { ...found, partly: true };
  }

  /** `unread` is called when something cannot be read, also because it is encrypted. */
  private async *searchedTexts(effective: EffectiveSender, unread: () => void): AsyncGenerator<string> {
    const { author, recipients, ccList, bccList, subject } = this.message;
    const people = [effective.sender, ...(effective.originalAuthors ?? [])].map((sender) => sender?.address ?? "");
    yield [...people, author, ...recipients, ...ccList, ...bccList].join("\n");
    yield subject;
    const headers = await this.headers().catch(() => null);
    if (headers === null) {
      unread();
    } else {
      yield Object.values(headers).flat().join("\n");
    }
    const layout = await this.layout();
    if (layout === null || layout.sealed) {
      unread();
    }
    const structure = layout?.structure ?? null;
    if (structure !== null) {
      yield* writtenTexts(structure);
      yield* this.attachedTexts(structure, unread);
    }
    const shown = await this.searchedText();
    if (shown === null) {
      unread();
    } else {
      yield shown;
    }
  }

  /** The headers and texts of the messages attached to this one, at any depth. */
  private async *attachedTexts(top: MimePart, unread: () => void): AsyncGenerator<string> {
    const open = [{ id: this.message.id, structure: top }];
    let read = 0;
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      const parts = messageParts(next.structure);
      const expected = parts.filter(wholeMessage).length;
      const given = expected === 0 ? [] : await this.mail.attachedMessages(next.id).catch(() => []);
      const ids = given.length < expected ? [] : given;
      read += Math.max(parts.length, ids.length);
      if (read > ATTACHED_LIMIT) {
        unread();
        return;
      }
      for (const id of ids) {
        try {
          yield Object.values(await this.mail.headers(id)).flat().join("\n");
          const structure = await this.mail.structure(id);
          if (holdsSealed(structure, 0)) {
            unread();
          }
          yield* writtenTexts(structure);
          open.push({ id, structure });
        } catch {
          unread();
        }
      }
      // Reports are never given as messages, and next to one no attached message is (Thunderbird 153 fails to list them).
      for (const part of ids.length > 0 ? parts.filter((item) => !wholeMessage(item)) : parts) {
        const source = await this.mail.partSource(next.id, part.partName ?? "").catch(() => null);
        if (source !== null) {
          const { texts, whole } = sourceTexts(source);
          if (!whole) {
            unread();
          }
          yield* texts;
        } else if (wholeMessage(part)) {
          unread();
        }
      }
    }
  }

  /** The text as shown, for the search: also of a message larger than 5 MB, whose text no service gets. Null when it cannot be read. */
  private async searchedText(): Promise<string | null> {
    const shown = await this.shownText();
    if (shown.kind !== "large") {
      return shown.kind === "text" ? shown.text : null;
    }
    const structure = (await this.layout())?.structure ?? null;
    return structure === null ? null : this.textOutside(structure).catch(() => null);
  }
}

export interface DecisionDeps {
  state: AppState;
  mail: MailPort;
  ai: AiPort;
  /** True while the user's agreement covers the route a request of this service takes, see reserveThenCheck. */
  routeApproved(point: AccessPoint): boolean;
  now: () => number;
  /** Waits so many milliseconds. */
  pause(ms: number): Promise<void>;
  accountName(accountId: string): string;
  junkFolder(accountId: string): FolderRef | null;
  /** True when the last watch could not read every Sent folder of the account: its mail from unknown senders may come back from Spam. */
  sentUnread(accountId: string): boolean;
  /**
   * The user's own addresses, normalized, as the engine read them for this check. Without them they are looked up;
   * when that fails, whose domain is the user's own is not known, and an AI verdict lists the address only.
   */
  own?: ReadonlySet<string>;
  /**
   * Asks the other add-ons of the owner whether one of these addresses is excluded from AI there. The message is searched
   * for them only when one of the add-ons is installed that excludes anybody at all.
   */
  exclusion(mentioned: () => Promise<Mentioned>, accountId: string): Promise<Barred>;
  /** The Sent, Inbox and Junk folders of Thunderbird, as the engine read them for this check. */
  specialFolders: Readonly<Record<"sent" | "inbox" | "junk", readonly FolderRef[]>>;
}

/** What scoring gave. `withheld`: the payload was never sent, see Payload. `barred`: another add-on kept it from a service, which ended the chain. */
interface ScoreResult extends ChainResult {
  /** Services were asked, and the request found no connection to any of them. */
  unreached: boolean;
  withheld: Payload["withheld"];
  barred: Barred;
}

/**
 * Runs the chain with the current prompt and stores changed access point state.
 * The chain ends early when stop() turns true before an access point is asked. `beforeSend` is asked right before
 * every request that carries the payload, with the checks of the AI layer to await after its reservation (see
 * SendGuard), and answers with what takes the reservation back when the request is called off after all, or false; the
 * AI layer of the caller notes where the mail went (Engine.notingAi). `only`, when given, gives the
 * services of the chain from the services as they are now, in the order to ask them: every other one is left out. A
 * withheld payload is never sent. All text of a message that goes to a service goes through here, whoever asked for it,
 * so here the other add-ons are asked about its addresses, before every request: nothing goes when one of them excludes
 * one, or is installed and does not say.
 */
export async function scorePayload(
  deps: Pick<DecisionDeps, "state" | "ai" | "now" | "exclusion">,
  accountId: string,
  payload: Payload,
  stop: ((point: AccessPoint) => boolean) | undefined,
  beforeSend: (point: AccessPoint, checks: () => Promise<void>) => Promise<false | (() => Promise<void>)>,
  only?: (points: readonly AccessPoint[]) => AccessPoint[],
): Promise<ScoreResult> {
  const { state, ai, now } = deps;
  if (payload.withheld !== null) {
    return { verdict: null, available: state.accessPoints.some((point) => point.enabled), attempts: [], stateChanged: false, cancelled: false, cutOff: false, withheld: payload.withheld, barred: null, unreached: false };
  }
  let barred = null as Barred;
  /** The exact model each service was asked with last. */
  const models = new Map<string, string>();
  let answered = false;
  const asked = (point: AccessPoint): SendGuard => {
    /** Takes back what the request that was let go last reserved. */
    let release: false | (() => Promise<void>) = false;
    return {
      answered: () => void (answered = true),
      names: (model) => models.set(point.id, model),
      beforeSend: async (checks) => {
        barred = await deps.exclusion(payload.mentioned, accountId);
        release = barred === null && (await beforeSend(point, checks));
        return release !== false;
      },
      calledOff: async () => {
        if (release !== false) {
          const back = release;
          release = false;
          await back();
        }
      },
    };
  };
  const points = only === undefined ? state.accessPoints : only(state.accessPoints);
  const prompt = payload.wanted === true ? `${state.settings.prompt}\n\n${WANTED_SENDER}` : state.settings.prompt;
  const result = await runChain(points, (point) => ai.score(point, prompt, payload.text, asked(point)), now, {
    probe: (point) => ai.score(point, state.settings.prompt, SAMPLE_PAYLOAD),
    // A service whose answers were all above the cutoff for a while is checked with the sample that is not spam.
    notSpam: { cutoff: state.settings.cutoff, probe: (point) => ai.score(point, state.settings.prompt, NOT_SPAM_SAMPLE_PAYLOAD) },
    stop,
  });
  if (result.stateChanged) {
    await state.saveAccessPoints();
  }
  const model = models.get(result.verdict?.service ?? "");
  const verdict = result.verdict === null || model === undefined ? result.verdict : { ...result.verdict, model };
  return { ...result, verdict, withheld: null, barred, unreached: !answered && result.attempts.length > 0 && result.attempts.every((attempt) => isNetworkFailure(attempt.error)) };
}

function matchReason(entry: Entry): string {
  if (entry.list === "white") {
    return entry.kind === "address" ? REASONS.whiteAddress : REASONS.whiteDomain;
  }
  return entry.kind === "address" ? REASONS.blackAddress : REASONS.blackDomain;
}

/** The detail of a log entry that names a list entry: its value and its scope. */
export function entryDetail(entry: Pick<Entry, "value" | "scope">): string {
  return `${entry.value} [${entry.scope}]`;
}

/** What the entry of a score says when the service got no text of the message, and why. */
export function textLeftOut(payload: Pick<Payload, "textUnread" | "untold" | "large">): Pick<LogEntry, "withoutText"> {
  return payload.textUnread !== true ? {} : { withoutText: payload.untold === true ? "untold" : payload.large === true ? "large" : "unread" };
}

/** What the entry of a score says of the services that were given up after the waiting time before another one answered. */
export function gaveUp(result: Pick<ChainResult, "attempts">): Pick<LogEntry, "gaveUp"> {
  const slow = result.attempts.filter((attempt) => isTimeout(attempt.error));
  return slow.length === 0 ? {} : { gaveUp: slow };
}

/** The detail of a log entry without a verdict: what each service that was asked failed with. */
export function attemptsDetail(result: Pick<ChainResult, "attempts">): string {
  return result.attempts.map((attempt) => `${attempt.accessPoint}: ${attempt.error}`).join("; ");
}

/** The detail of a log entry of an excluded message: the entry of the exclusions, and whose they are. Empty when its text could not be searched. */
export function barredDetail(barred: Exclude<Barred, null>): string {
  if (barred.is === "unread") {
    return "";
  }
  return barred.is === "excluded" && barred.entry !== "" ? `${barred.entry} (${barred.by})` : barred.by;
}

/** The reason of such a log entry. */
export function barredReason(barred: Exclude<Barred, null>): string {
  if (barred.is === "excluded") {
    return barred.elsewhere ? REASONS.excludedElsewhere : REASONS.excluded;
  }
  return barred.is === "silent" && barred.elsewhere ? REASONS.exclusionUnread : REASONS.exclusionUnknown;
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
 * The message itself can leave its folder meanwhile, when the user files it for example: it is looked up at the same
 * moments (see whereNow), and one that left is given up the same way (see leftFolder). `also`: the identities it got
 * when it was loaded.
 */
export async function decideMessage(deps: DecisionDeps, message: MessageInfo, readAlready?: Promise<Record<string, string[]>>, also: readonly string[] = []): Promise<LogEntry> {
  const { state, mail, now } = deps;
  const reader = new MessageReader(mail, message, () => state.serverDomains, readAlready);
  // What tells who sent a forwarded message, as the sender is resolved: a request goes only while it holds.
  const resolvedWith = forwardResolution(state.settings);
  /** The user's own addresses, or null while they are not known. Without those of the check they are read for a From of several authors. */
  let ownAddresses: ReadonlySet<string> | null = deps.own ?? null;
  let effective = await reader.effectiveSender(state, false, deps.own);
  if (deps.own === undefined && effective.authors !== undefined) {
    ownAddresses = await mail.identities().then(
      (identities) => new Set(identities.map((identity) => normalizeAddress(identity.email) ?? "")),
      () => null,
    );
    if (ownAddresses !== null) {
      effective = await reader.effectiveSender(state, false, ownAddresses);
    }
  }
  // The identity of the message, by which its tries are counted and its requests noted.
  const copy = await processedId(message);
  /** Counts one more try of a kind for this message, and says whether it was the last one (see CHECK_TRIES). */
  const lastTry = (kind: TryKind): boolean => state.tries.last(copy, kind, kind === "unreadable" ? UNREADABLE_TRIES : CHECK_TRIES, now());
  const observing = (): boolean => state.settings.observation;
  // With the settings as they are when asked, the Inbox folders tell which folders are monitored.
  const inboxes = deps.specialFolders.inbox;
  /** Protection is on, the account still protected, and the message's own folder still one of its monitored folders. */
  const active = (): boolean =>
    state.settings.protection &&
    accountProtected(state.settings, message.accountId) &&
    resolveProtectedFolders(inboxes, state.settings).some((folder) => sameFolder(folder, message.folder));
  /**
   * What the receiving server found when it failed the From of a sender the white list holds (see checkTrusted), null
   * while it did not. By the owner's decision of 2026-12-01 the white list does not decide such a message: it is
   * decided as mail of a sender on neither list, by an AI service, and a verdict lists nobody for it.
   */
  let failedTrusted: string | null = null;
  /**
   * Whether the failure is the receiving server's own word (see TrustFailure.byServer). Only then is the message
   * scored. Any other sign of a failure (a header below the server's own, a newest header of another server, a verdict
   * on an ARC chain above more headers in the server's name) withholds trust and nothing more: the message is sent
   * nowhere and stays.
   */
  let failedByServer = false;
  /**
   * The server failed nothing, but its word about the sender cannot be read: it took the message in twice, or its own
   * header cannot be read as it wrote it (see TrustFailure.unchecked, owner decision of 2026-12-02): decided as a From
   * it failed, and logged under reasons of its own.
   */
  let failedUnchecked = false;
  /** The server's word was asked for the sender and failed nothing: it is not asked again for another white list entry. */
  let trustAsked = false;
  /** The entry that decides the sender. A white list entry decides nothing for a From the receiving server failed. */
  const listed = (): Entry | null => {
    const match = effective.sender === null ? null : matchSender(state.entries, effective.sender, message.accountId);
    return match !== null && match.list === "white" && failedTrusted !== null ? null : match;
  };

  const entry = logEntry(message, now(), deps.accountName(message.accountId), {
    sender: effective.sender?.address ?? "",
    via: effective.forwarder ?? "",
    // Block in the Log row of such a message only moves it: the address is what the From shows, not who sent it.
    ...(effective.sender !== null && effective.recovered === true ? { recovered: true } : {}),
  });
  const defer = (): LogEntry => {
    deferredEntries.add(entry);
    return entry;
  };
  let left = null as Left | null;
  /** The message as it lies in its folder now, or null when it left it, see whereNow. */
  const look = async (byId = true): Promise<MessageInfo | null> => {
    const place = await whereNow(mail, message, also, byId);
    left = typeof place === "string" ? place : null;
    return typeof place === "string" ? null : place;
  };
  const giveUp = (how: Left): LogEntry => {
    leftEntries.set(entry, how);
    return defer();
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
   * the Log's Block says what listing the sender does; for a wrapped forward, the From of the forwarding mailbox (see
   * failedVerification). Mail of a sender on the black list is decided without its headers, and its row offers no
   * Block: nothing more is read for it.
   */
  const markForged = async (): Promise<void> => {
    const checked = effective.forwarder !== null ? parseSender(effective.forwarder) : effective.source === "from" ? effective.sender : null;
    if (entry.forged === true || effective.sender === null || checked === null) {
      return;
    }
    const read = reader.headersIfRead() ?? (listed()?.list === "black" ? null : reader.headers());
    if (read === null) {
      return;
    }
    try {
      await read;
      const word = await reader.word();
      if (explicitFailure(word.values, checked, word.serverId) !== null) {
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

  /**
   * The other authors that count: those of the source that names the original sender of a wrapped forward. A From of
   * the message itself that names several authors goes to Spam before the lists are asked (see fromOfSeveral below),
   * unless all of them are the user's own. One of the user's own addresses never counts here: anybody can write the
   * address they send to next to their own. The sender is then the first author that is not the user's own (see
   * resolveEffectiveSender), and a verdict lists nobody. When the user's addresses cannot be read, every author counts.
   */
  const coAuthors = coAuthorsOf(effective).filter((author) => ownAddresses?.has(author.address) !== true);
  const coAuthorListed = (): boolean => coAuthors.some((author) => matchSender(state.entries, author, message.accountId) !== null);
  /**
   * True when another author does not agree with the entry that decides the sender (`decided`, null for a sender on
   * neither list): one is on a list while the sender is on none, or on the other list (one blocked, one trusted).
   * Whom the message is from is not clear then, in whatever order the source names them: it is not sent anywhere,
   * stays where it is, and nobody is listed. Asked again wherever the decision looks at the lists again.
   */
  const authorsDisagree = (decided: Entry | null): boolean =>
    coAuthors.some((author) => {
      const other = matchSender(state.entries, author, message.accountId);
      return other !== null && (decided === null || other.list !== decided.list);
    });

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
   * The decision rests on the shape of the message alone (a From of several authors, see fromOfSeveral): nothing the
   * lists say, or come to say while the message is moved, changes it.
   */
  let byShape = false;
  /**
   * True while the verdict still counts (see verdictHolds): its service is switched on, not held and unchanged. Asked
   * right before the decision lists, marks or moves on it; otherwise the message is decided again by a later check.
   */
  const counts = (): boolean => verdict === null || verdictHolds(verdict, state.accessPoints);
  /** The folder a decision moves the message to, as the settings say now. */
  const targetOf = (action: Action): FolderRef | null =>
    action === "junk" ? deps.junkFolder(message.accountId) : (state.settings.screeningFolders.find((folder) => folder.accountId === message.accountId) ?? null);
  /**
   * Moves the message from where it lies now, and again after a moment when that fails (see MOVE_WAITS_MS): otherwise
   * spam would stay in the Inbox for good. Thunderbird can hold the message under a new id by then ("Message not
   * found"), so it is looked up by its identity. Rejects with the last failure, and with MoveCancelled when `proceed`
   * says no or the message is no longer in its folder (`left`).
   */
  const moveAgain = async (target: FolderRef, read: boolean | null, proceed: () => boolean): Promise<Set<number>> => {
    for (let attempt = 0; ; attempt += 1) {
      const current = await look(attempt === 0);
      if (current === null) {
        throw new MoveCancelled();
      }
      let looked = true;
      try {
        return await moveMessages(mail, [current], target, read, async () => {
          // Setting the read state took a moment: where the message is, is asked again before the move.
          const there = looked || (await look()) !== null;
          looked = false;
          return there && proceed();
        });
      } catch (error) {
        const wait = MOVE_WAITS_MS[attempt];
        if (error instanceof MoveCancelled || wait === undefined) {
          throw error;
        }
        await deps.pause(wait);
      }
    }
  };
  const finish = async (outcome: Outcome, action: Action, reason: string, detail: string): Promise<LogEntry> => {
    if (failedTrusted !== null && outcome === "no-verdict") {
      // Whatever ended the decision of a From the white list holds and a check failed (the reply switches, encryption,
      // another author, no service, a read that failed): the Log says that the sender failed, with what the check
      // found, and the message stays where it is. Its row then only moves the message (see failedTrustedSender in
      // core/logAction.ts): under any other reason it would offer Block, which lists a sender the user writes to.
      reason = !failedByServer ? REASONS.senderFailedUnsure : failedUnchecked ? REASONS.senderUnchecked : REASONS.senderFailed;
      detail = failedTrusted;
      action = "none";
    }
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
    const target = targetOf(action);
    if (target === null) {
      entry.action = "none";
      // What the row offers still goes by the decision (see LogEntry.decided): a row that only moves its message
      // lists nobody because the account has no folder to move to.
      entry.decided = reason;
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
     * protection still on, the same entry (or none) deciding the sender, no other author that disagrees with it, the
     * verdict still counting, the same folder to move to.
     */
    const proceed = (): boolean => {
      if (byShape) {
        return !observing() && active() && sameFolder(targetOf(action), target);
      }
      const now = listed();
      const same = now === null || decidedBy === null ? now === decidedBy : keyOf(now) === keyOf(decidedBy) && now.list === decidedBy.list;
      return !observing() && active() && same && !authorsDisagree(decidedBy) && counts() && sameFolder(targetOf(action), target);
    };
    try {
      // Mail moved to Junk is marked read, when the user wants that.
      const marked = await moveAgain(target, action === "junk" && state.settings.markJunkRead ? true : null, proceed);
      if (marked.size > 0) {
        entry.markedRead = true;
      }
    } catch (error) {
      if (error instanceof MoveCancelled) {
        if (left !== null) {
          return giveUp(left);
        }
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
      entry.decided = reason;
      entry.reason = REASONS.moveFailed;
      if (failedTrustedSender({ reason })) {
        // The detail of such a row is what the check found: the Log shows it as that, and the message for the
        // sender's IT is written from it. Why the move failed stands apart.
        entry.moveError = errorText(error);
      } else {
        entry.detail = joinDetail(detail, errorText(error));
      }
    }
    return entry;
  };

  // A From without a readable mailbox is looked up by the address found in its raw value (`recovered`), or by none.
  // By the owner's decision such mail is mail from an unknown sender like any other: it is scored, or handled by the
  // setting for mail without a verdict, and an AI verdict lists nobody for it. A recovered address tells what the
  // From shows, not who sent the message, so it never makes a message trusted: when the white list holds it, the
  // message is not sent anywhere (it may be a real message of that sender) and stays where it is (see byList), and a
  // black list entry decides it as any other sender. A From that Thunderbird failed to parse decides nothing before
  // its last try (below).

  /** Several original authors of a wrapped forward, and whom it is from is not clear (see authorsDisagree): it stays, not sent, and nobody is listed. */
  const severalAuthors = (): Promise<LogEntry> => finish("no-verdict", "none", REASONS.severalAuthors, "");

  const byList = async (match: Entry): Promise<LogEntry> => {
    // Decided by the list now, also when an AI verdict came first.
    verdict = null;
    if (authorsDisagree(match)) {
      // Another author is on the other list, also when one of them was listed while the message was handled.
      return severalAuthors();
    }
    if (match.list === "white" && effective.recovered !== true && !trustAsked) {
      // Put on the white list while the message was scored or right before its move (a shortcut, sent mail): the
      // server's word was not asked for it yet. A From it failed is not trusted on the strength of the new entry: the
      // message is decided again by the next check, which takes the path of a failed sender from its start.
      await checkTrusted(match);
      if (failedTrusted !== null) {
        return defer();
      }
    }
    if (match.list === "white" && effective.recovered === true) {
      // The sender is only an address found in a From that holds no plain address (a quoted local part, a hidden
      // character, a value Thunderbird's parser gives no mailbox for): the white list holds what the From shows, which
      // anybody can write. The message is not trusted: it is not released from a screening folder and teaches nothing.
      // It may still be a real message of that sender, so it is not sent to an AI service and stays where it is,
      // whatever the setting for mail without a verdict; the detail names the entry.
      return finish("no-verdict", "none", REASONS.senderRecovered, entryDetail(match));
    }
    listedBy = match;
    if (match.list === "black") {
      blockedEntries.set(entry, keyOf(match));
    }
    return match.list === "white"
      ? finish("trusted", "none", matchReason(match), entryDetail(match))
      : finish("blocked", "junk", matchReason(match), entryDetail(match));
  };

  /** The other add-ons were asked about this message just now, and none of them excludes it. */
  let cleared = false;
  const exclusion: DecisionDeps["exclusion"] = async (mentioned, accountId) => {
    const barred = await deps.exclusion(mentioned, accountId);
    cleared = barred === null;
    if (barred?.is !== "silent" || barred.elsewhere !== true) {
      state.tries.waited(copy);
    }
    return barred;
  };
  /**
   * An excluded message stays where it is, whatever the setting for mail without a verdict: an exclusion must never
   * hide the mail of a client. An add-on that did not say may only be busy: the message waits for its next checks, and
   * stays as well at the last one. A record of another computer that is not read yet is waited for by time, and not by
   * checks: every new message brings one for all that wait.
   */
  const leaveBarred = async (barred: Exclude<Barred, null>): Promise<LogEntry> => {
    const waits = barred.is === "silent" && (barred.elsewhere === true ? state.tries.waits(copy, now()) : !lastTry("exclusion"));
    if (waits) {
      return defer();
    }
    if (failedTrusted !== null) {
      // The reason and the detail of the row are then what the server found, see finish.
      entry.excluded = { reason: barredReason(barred), detail: barredDetail(barred) };
    }
    return finish("no-verdict", "none", barredReason(barred), barredDetail(barred));
  };

  const noVerdict = async (reason: string, detail: string): Promise<LogEntry> => {
    // For a From the server failed although the white list holds it, finish leaves the message where it is whatever
    // this setting says: a sender the user writes to is never moved without a verdict. A real message of a client can
    // fail too, on a mailing list that changes it.
    const setting = state.settings.noVerdictAction;
    const action: Action = setting === "junk" ? "junk" : setting === "screening" ? "screening" : "none";
    if (action !== "none" && failedTrusted === null && !cleared) {
      // It went to no service, so nobody was asked about it yet (no service is on, or none is available).
      const barred = await exclusion(() => reader.mentioned(effective), message.accountId);
      if (barred !== null) {
        return leaveBarred(barred);
      }
    }
    return finish("no-verdict", action, reason, detail);
  };

  if (fromOfSeveral(effective, ownAddresses)) {
    // The From of the message itself names several authors (owner decision of 2026-12-02): mail programs write one,
    // so the message goes to Spam as it is, before the lists are asked and without an AI service. Nobody is listed:
    // whom it is from is not known, and any of the names may be borrowed. Its Log row moves it back (see
    // severalAuthorsSpam in core/logAction.ts). The From alone decides, so this comes before the exit for a wrapped
    // forward whose original sender cannot be read, and the row names an author of the From: the first that is not
    // the user's own, whatever the forward names as its original sender (nobody, or one of the user's addresses,
    // for which the row could not move the message back).
    const author = effective.authors?.find((item) => ownAddresses?.has(item.address) !== true);
    entry.sender = author?.address ?? entry.sender;
    entry.via = "";
    delete entry.recovered;
    byShape = true;
    return finish("spam", "junk", REASONS.severalAuthorsSpam, "");
  }

  if (effective.source === "unreadable") {
    // Thunderbird failed to parse the sender, or to read a part that names it: without a list lookup nothing is
    // decided, and nothing is sent. At its last try (see UNREADABLE_TRIES) the message is left where it is.
    return lastTry("unreadable") ? finish("no-verdict", "none", REASONS.unreadable, unreadableDetail(reader.failure)) : defer();
  }

  /**
   * Asks the receiving server's word about a sender the white list would trust (see trustFailure in
   * core/authResults.ts). The white list trusts a From that the server explicitly failed no more, nor one whose SPF
   * failed while DMARC did not judge and nothing vouched for it: from then on the message is one of a sender on neither
   * list (see failedTrusted), scored when the failure is the server's own word and left where it is otherwise (see
   * failedByServer). A From that was recovered from an unreadable value is never trusted anyway (see byList). Headers
   * that cannot be read say nothing. A word that failed nothing is asked once.
   */
  const checkTrusted = async (match: Entry | null): Promise<void> => {
    if (match === null || match.list !== "white" || effective.recovered === true || failedTrusted !== null || trustAsked) {
      return;
    }
    const failure = await reader.trustFailed(effective, match);
    if (failure?.kind === "failed") {
      failedTrusted = failure.summary;
      failedByServer = failure.byServer;
      failedUnchecked = failure.unchecked === true;
    } else if (failure === null) {
      trustAsked = true;
    }
  };
  /** A sign of a failure that is not the server's own word: the message is not trusted, not sent anywhere, and stays. */
  const doubted = (): boolean => failedTrusted !== null && !failedByServer;
  const leaveDoubted = (): Promise<LogEntry> => finish("no-verdict", "none", REASONS.senderFailedUnsure, failedTrusted ?? "");
  // Asked first, so that everything that keeps mail of a sender on neither list away from AI services (the switch for
  // replies, encryption, the account's switch) holds for such a message too.
  await checkTrusted(listed());
  if (doubted()) {
    return leaveDoubted();
  }

  // The source that names the original sender of a wrapped forward gives several authors, one of them on a list
  // although the sender is not, or one blocked and one trusted: whom the message is from is not clear, so it is not
  // sent anywhere, stays where it is, and nobody is listed.
  if (authorsDisagree(listed())) {
    return severalAuthors();
  }

  // A reply from an unknown sender to mail of the user's own: the user's message may not have been learned yet (sent
  // from a phone or webmail, a Sent folder not loaded). Its recipients are learned first, and the lists decide.
  /** The message answers one of the user's own messages, found now or at an earlier try of it. */
  let answersOwn = false;
  /** The message answers none of the user's own, but a message of a sender on the white list: a trusted conversation. */
  let inTrustedThread = false;
  /** Whether the message answers one of the user's own could not be checked: the lookup failed. */
  let replyUnchecked = false;
  /** The message names messages it answers, and none of them was found to be the user's own. */
  let unfound = false;
  /**
   * The message names messages it answers, and the lookup left out the messages of senders on the white list, because
   * the switch for replies was off: whether it is in a trusted conversation is not known.
   */
  let threadUnknown = false;
  /** The user keeps replies whose original message is not found away from AI services (off by default, and for settings stored before it). */
  // "Also keep replies whose original message is not found": a part of the switch for replies, so it counts only while
  // that switch is on.
  const keepsUnfound = (): boolean => state.settings.neverSendReplies && state.settings.keepUnfoundReplies;
  // Also for a From that gives no sender: its text can quote the user's own message all the same.
  if (listed() === null) {
    const headers = await readHeaders();
    const ids = headers === null ? [] : repliedIds(headers);
    // While the user keeps replies away from AI services, a reply in a conversation with a trusted sender is kept too.
    const trustedToo = state.settings.neverSendReplies;
    const lookup = ids.length > 0 ? await learnRepliedTo(deps, message, ids, true, trustedToo) : NOT_A_REPLY;
    answersOwn = answersOwnMessage(state, copy, lookup.found, now());
    inTrustedThread = lookup.trusted && !answersOwn;
    replyUnchecked = lookup.unchecked && !answersOwn && !inTrustedThread;
    threadUnknown = ids.length > 0 && !trustedToo;
    if (lookup.incomplete && listed() === null && !lastTry("reply-incomplete")) {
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
      if (inTrustedThread) {
        // A conversation with a sender on the white list: nothing is sent, nobody is learned, and the message stays.
        return finish("no-verdict", "none", REASONS.replyInTrustedThread, "");
      }
      if (threadUnknown) {
        // The switch came on while the lookup ran: the next check looks for a trusted conversation too.
        return defer();
      }
      if (replyUnchecked) {
        // Whether it answers the user's own message is not known: it waits, and the third time it stays, not sent.
        return lastTry("reply-check") ? finish("no-verdict", "none", REASONS.replyUnchecked, "") : defer();
      }
    }
    unfound = ids.length > 0 && !answersOwn;
    if (unfound) {
      unfoundReplies.add(entry);
    }
    // A message of the user's own sent from another device is found only once Thunderbird has loaded its Sent folder. The
    // decision does not wait for that (owner decision of 2027-01-01): spam that poses as a reply would lie in the Inbox
    // meanwhile. When it moves the message, the engine goes on looking for the original (see awaitsOriginal).
    if (unfound && listed() === null && keepsUnfound()) {
      // The user keeps such replies away from AI services too: nothing is sent, and the message stays.
      return finish("no-verdict", "none", REASONS.replyNotFound, "");
    }
  }
  /**
   * The user keeps replies to their own messages away from AI services, and this one is such a reply, one in a trusted
   * conversation, or may be (also because the switch came on after the lookup left out the messages of trusted
   * senders); or the user keeps replies whose original message is not found, and this one is such a reply.
   */
  const keptAsReply = (): boolean =>
    ((answersOwn || inTrustedThread || replyUnchecked || threadUnknown) && state.settings.neverSendReplies) || (unfound && keepsUnfound());

  // For a wrapped forward whose original sender is unknown, the forwarding
  // mailbox's own list status is never used: the sender is simply unknown.
  let match = listed();
  if (match !== null) {
    // Listed meanwhile, as by the recipients the lookup above learns: the server's word is asked for it as well.
    await checkTrusted(match);
    if (doubted()) {
      return leaveDoubted();
    }
    match = listed();
  }
  if (match !== null) {
    if (authorsDisagree(match)) {
      // Listed meanwhile, as by the recipients the lookup above learns: another author is on the other list.
      return severalAuthors();
    }
    return byList(match);
  }
  unlisted = true;
  if (deps.sentUnread(message.accountId)) {
    // A Sent folder of the account could not be read: someone the user wrote to may not be on the white list yet. The
    // message does not wait for that either: one that is moved comes back once its sender is on the white list.
    unfoundReplies.add(entry);
  }
  /** The user may have written to the sender: a copy in a Sent folder that waits for the server of its account names it. */
  const heldBySentCopy = (): boolean => effective.sender !== null && state.pendingSent.holds(effective.sender);
  if (heldBySentCopy()) {
    // Its recipients go on the white list only once the account's server verifies the copy: until then their mail is
    // sent nowhere and stays where it is, whatever the setting for mail without a verdict; the Log offers Block and Trust.
    return finish("no-verdict", "none", REASONS.sentCopyPending, "");
  }
  /**
   * Mail whose text is all encrypted stays where it is and is never sent; text outside its encrypted parts goes as
   * other text does. Mail whose encryption cannot be told (its headers, its structure, or the text outside its encrypted
   * parts cannot be read) waits for its next try; at the last one it is left where it is, not sent.
   */
  const unsafe = async (): Promise<LogEntry | null> => {
    const encryption = await reader.encryption();
    if (encryption === "encrypted") {
      return finish("no-verdict", "none", REASONS.encrypted, "");
    }
    if (encryption === "unreadable") {
      return lastTry("unreadable") ? finish("no-verdict", "none", REASONS.unreadable, unreadableDetail(reader.failure)) : defer();
    }
    return null;
  };
  /**
   * The setting for mail without a verdict: mail it would move is checked first, so that encrypted mail stays. Mail of
   * a failed sender of the white list stays anyway (see finish), so its structure is not read for nothing.
   */
  const withoutVerdict = async (reason: string): Promise<LogEntry> =>
    state.settings.noVerdictAction === "leave" || failedTrusted !== null ? noVerdict(reason, "") : ((await unsafe()) ?? noVerdict(reason, ""));

  if (forwardKeptAway(effective, state.settings)) {
    // The user keeps forwarded mail whose original sender cannot be found away from AI services: it stays where it is. Asked
    // before the switch of the account, so that switching AI services off for the account never moves such a forward.
    return finish("no-verdict", "none", REASONS.forwardUnresolved, "");
  }

  if (!accountAsksAi(state.settings, message.accountId)) {
    // The user keeps this account away from AI services: nothing of the message is sent, and mail the setting for
    // mail without a verdict would move is checked for encryption first, as on every other path without a verdict.
    return withoutVerdict(REASONS.aiOffAccount);
  }

  if (!state.accessPoints.some((point) => point.enabled)) {
    return withoutVerdict(REASONS.noAi);
  }
  /**
   * Puts the decision off for a service that is back in a moment (a limit per minute), until then, or that could not be
   * reached at all (`unreached`), as other short tries: the setting for mail without a verdict is for a service that
   * stays away. Null when it is not to wait, or waited long enough: `asked`, a request went for it, CHECK_TRIES times;
   * otherwise, while other messages get the places between two pauses, for SERVICE_WAIT_MS.
   */
  const putOff = (asked: boolean, unreached: boolean): LogEntry | null => {
    const back = firstBack(state.accessPoints, now());
    let until: number;
    if (back !== null && back - now() <= SERVICE_PAUSE_MS) {
      const since = state.tries.placeOf(copy)?.service?.since ?? now();
      if (asked ? lastTry("service") : lastTry("pause") && now() - since > SERVICE_WAIT_MS) {
        return null;
      }
      until = back;
    } else if (unreached) {
      const wait = SOON_MS[state.tries.count(copy, "service")] ?? NEXT_CHECK_MS;
      if (lastTry("service")) {
        return null;
      }
      until = now() + wait;
    } else {
      return null;
    }
    serviceEntries.set(entry, until);
    return defer();
  };
  // Every enabled access point cools down or needs attention: the chain would skip them all, so the text is not read
  // for nothing. Unless one is back in a moment, the setting for mail without a verdict applies.
  if (!state.accessPoints.some((point) => isAvailable(point, now()))) {
    return putOff(false, false) ?? withoutVerdict(REASONS.aiFailed);
  }
  const unsafeStop = await unsafe();
  if (unsafeStop !== null) {
    return unsafeStop;
  }
  const headers = await readHeaders();
  const overLimit = (pause: ScoringPause): Promise<LogEntry> => noVerdict(pause.limit === "day" ? REASONS.aiLimitDay : REASONS.aiLimit, "");
  const pause = state.ceiling.pause(now());
  if (pause !== null) {
    return overLimit(pause);
  }

  let payload = await reader.payload(effective);
  if (payload.withheld === "unreadable") {
    // Its encryption cannot be told, or Thunderbird did not give its text: the message waits for its next try.
    if (!lastTry("unreadable")) {
      return defer();
    }
    if (payload.textUnread !== true) {
      // At the last try its encryption still cannot be told: it is left where it is, not sent.
      return finish("no-verdict", "none", REASONS.unreadable, unreadableDetail(reader.failure));
    }
    // At the last try its text still cannot be read: it is scored without it, so that broken text never lets a message
    // skip the filter, and a verdict lists nobody.
    payload = await reader.payload(effective, true);
  }
  if (payload.withheld !== null) {
    return finish("no-verdict", "none", REASONS.encrypted, "");
  }
  if (failedTrusted !== null) {
    payload = { ...payload, wanted: true };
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
    !heldBySentCopy() &&
    !forwardKeptAway(effective, state.settings) &&
    forwardResolution(state.settings) === resolvedWith &&
    state.accessPoints.some((item) => item.id === point.id && item.enabled);
  // The message counts against the ceilings once, when its first request is reserved: a failure before that costs
  // nothing, and a request called off after it gives its place back. Messages decided at the same moment may have taken
  // the last places since the ceilings were asked above: then nothing is sent, and the message is over the limit.
  let counted = false;
  let full = null as ScoringPause | null;
  // Reserved first: the request is on the record, and the message counted at its first request, before anything goes.
  // Then consent and the grants, and then everything again: a change cancels, the note goes, and the message is decided
  // again by a later check.
  const reserve = async (point: AccessPoint): Promise<() => Promise<void>> => {
    const dispatch = { accountId: message.accountId, account: deps.accountName(message.accountId), copy, service: point.id, name: point.name, time: now(), test: false };
    const first = !counted;
    const release = await state.reserveDispatch(dispatch, first, now()).catch((error: unknown) => {
      full = error instanceof ScoringPaused ? error.pause : null;
      throw error;
    });
    counted = true;
    return async () => {
      counted = !first;
      await release();
    };
  };
  const result = await scorePayload({ ...deps, exclusion }, message.accountId, payload, (point) => !wanted(point), async (point, checks) => (await look()) !== null && reserveThenCheck(point, checks, wanted, reserve, state, deps.routeApproved, now));
  if (left !== null) {
    return giveUp(left); // It left its folder before a request went.
  }
  if (result.verdict !== null) {
    entry.score = result.verdict.score;
    entry.accessPoint = result.verdict.accessPoint;
    if (result.verdict.model !== undefined) {
      entry.model = result.verdict.model;
    }
  }
  if (result.verdict !== null) {
    Object.assign(entry, textLeftOut(payload), gaveUp(result));
  }

  // The lists may have changed while the body was read or the AI was working (a
  // shortcut, sent mail). A list entry outranks the AI and the "no AI verdict" setting.
  const later = listed();
  if (later !== null) {
    return byList(later);
  }
  if (coAuthorListed()) {
    return severalAuthors();
  }
  if (result.barred !== null && active() && accountAsksAi(state.settings, message.accountId)) {
    return leaveBarred(result.barred);
  }
  if (full !== null && active() && accountAsksAi(state.settings, message.accountId)) {
    return overLimit(full);
  }
  if (result.cancelled || !active() || !accountAsksAi(state.settings, message.accountId)) {
    // The account kept away from AI services meanwhile: the next check takes the path without a verdict.
    return defer();
  }
  if (result.verdict === null) {
    // An answer that was cut off went to no other service: the message has no verdict, and the reason says why.
    return (result.cutOff ? null : putOff(result.attempts.length > 0, result.unreached)) ?? noVerdict(result.cutOff ? REASONS.aiCutOff : REASONS.aiFailed, attemptsDetail(result));
  }
  // The answer of a service switched off, edited, removed or held while it answered decides nothing: the message is
  // decided again by a later check. Asked again right before the verdict lists, marks or moves.
  verdict = result.verdict;
  if (!counts()) {
    return defer();
  }

  if (!isSpam(result.verdict.score, state.settings.cutoff)) {
    if (failedTrusted !== null) {
      // The server failed a From the white list holds, and the AI service does not call the message spam: it stays
      // where it is. Such a pass never makes anybody trusted, and the detail keeps what the server found.
      return finish("passed", "none", failedUnchecked ? REASONS.senderUncheckedPassed : REASONS.senderFailedPassed, failedTrusted);
    }
    // With "Trust senders whose mail passed" on, a direct sender that the account's server verified on its newest
    // header goes on the white list by its address, never by its domain, with the log entry (see trustOnPass), on its
    // second passed message: an earlier real message of the address passed already under the same checks (the record
    // of verified passes, apart from the index of every sender whose mail passed), so that one message that only looks
    // harmless never makes its sender unchecked. Such a pass is marked on its entry while the switch is off too.
    const trusting = state.settings.trustPassedSenders;
    const sender = effective.sender;
    const word = headers === null ? null : await reader.word().catch(() => null);
    const verifiedPass =
      !observing() &&
      sender !== null &&
      effective.source === "from" &&
      effective.recovered !== true &&
      effective.authors === undefined &&
      effective.forwarder === null &&
      payload.textUnread !== true &&
      word !== null &&
      !isRelay(sender) &&
      !(await reader.carriedForOthers(sender)) &&
      checkSender(word.values, sender, true, word.serverId).kind === "verified";
    const direct = verifiedPass && trusting && state.trustPasses.has({ kind: "address", value: sender.address });
    if (verifiedPass) {
      entry.verifiedPass = true;
    }
    return finish("passed", "none", direct ? REASONS.aiBelowTrusted : REASONS.aiBelow, "");
  }
  if (failedTrusted !== null) {
    // The server failed a From the white list holds, and the AI service calls the message spam: it goes to Spam.
    // Nobody is listed: the address is one the user writes to, and the server says the message is not that sender's.
    return finish("spam", "junk", failedUnchecked ? REASONS.senderUncheckedSpam : REASONS.senderFailedSpam, failedTrusted);
  }
  if (payload.textUnread === true) {
    // Scored without its text, which Thunderbird did not give, which is never read for a message whose type cannot be
    // told, or which is left out of a message larger than 5 MB: the message goes to Spam, and nobody is listed.
    const why = payload.untold === true ? REASONS.aiTypeUntold : payload.large === true ? REASONS.aiTooLarge : REASONS.aiTextUnread;
    return finish("spam", "junk", why, "");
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
    // A From of several of the user's own addresses (any other From of several authors went to Spam above): nobody is listed.
    return finish("spam", "junk", REASONS.aiAbove, "");
  }
  if (isRelay(sender) || (await reader.carriedForOthers(sender))) {
    return finish("spam", "junk", REASONS.aiRelay, "");
  }
  let target: Target = smartTarget(sender, state.publicDomains);
  if (state.passed.has({ kind: "address", value: sender.address })) {
    return finish("spam", "junk", REASONS.aiPassedBefore, "");
  }
  // From is written by whoever sends the message, and so is any header. Only the account's own server can say that
  // the sender is real: without its word the message goes to Spam, but nobody is listed.
  if (headers === null) {
    return finish("spam", "junk", REASONS.aiUnread, "");
  }
  const word = await reader.word().catch(() => null);
  if (word === null) {
    return finish("spam", "junk", REASONS.aiUnread, "");
  }
  const check = checkSender(word.values, sender, true, word.serverId);
  if (check.kind === "unverified") {
    if (explicitFailure(word.values, sender, word.serverId) !== null) {
      // The server says the From was forged: the Log row moves the message back without trusting anybody.
      entry.forged = true;
    }
    return finish("spam", "junk", REASONS.aiUnverified, check.summary);
  }
  if (check.kind === "unknown") {
    const reasons = { "no-header": REASONS.aiNoHeader, unnamed: REASONS.aiUnnamed, foreign: REASONS.aiForeign } as const;
    return finish("spam", "junk", reasons[check.why], "");
  }
  if (target.kind === "domain" && !check.domain) {
    // The server established only a host below the registrable domain (news.example.com): the rest of the domain
    // may be run by others, so only the address is listed.
    target = { kind: "address", value: sender.address };
  }
  // The engine hands the user's addresses it read for this check; without them they are read here.
  const own: ReadonlySet<string> | null =
    deps.own ?? (await mail.identities().then((identities) => new Set(identities.map((identity) => normalizeAddress(identity.email) ?? "")), () => null));
  if (own?.has(sender.address) === true) {
    // One of the user's own addresses is never put on the black list, as Block never puts it there: somebody may have
    // forged it. Only the message moves.
    return finish("spam", "junk", REASONS.aiAbove, "");
  }
  if (target.kind === "domain" && !isPublic(sender, state.publicDomains)) {
    // The domain of one of the user's own addresses is never put on the black list: only the address is. When the
    // user's addresses cannot be read, whose domain this is is not known, and only the address is listed too.
    if (own === null || neverBlockedDomains(own, state.publicDomains, state.entries).has(target.value)) {
      target = { kind: "address", value: sender.address };
    }
  }
  if (target.kind === "domain" && (!aiListedAnotherAddress(state.entries, sender, message.accountId) || state.passed.has(target))) {
    // One verdict on one message lists the sender's address. The whole domain only once an AI verdict put another
    // address of it on the black list: an organization is never cut off for one message of one of its people, nor one
    // from which other mail passed.
    target = { kind: "address", value: sender.address };
  }
  const scope = state.newEntryScope(message.accountId);
  const detail = entryDetail({ value: target.value, scope });
  verdictEntries.set(entry, entryKey(target.kind, target.value, scope));
  if (!observing()) {
    await look();
    if (left !== null) {
      return giveUp(left);
    }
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
    const written = listed();
    listedBy = written;
    await state.saveEntriesOrPutBack(held);
    const decided = await finish("spam", "junk", REASONS.aiAbove, detail);
    if (left !== null && written !== null && state.entries.get(keyOf(written)) === written) {
      // It left its folder while the entry was stored: nobody is listed for it either.
      const before = held.get(keyOf(written));
      state.removeEntry(keyOf(written));
      if (before !== undefined) {
        state.restoreEntry(before);
      }
      await state.saveEntries();
    }
    return decided;
  }
  return finish("spam", "junk", REASONS.aiAbove, detail);
}

/** What the lookup of the messages a reply names needs. */
type ReplyDeps = Pick<DecisionDeps, "state" | "mail" | "now" | "own" | "specialFolders">;

/**
 * What a message answers, for a test of selected messages while the user keeps replies away from AI services: the
 * lookup of decideMessage in a form that only finds, so that no recipient is learned and no entry made, also of a
 * message of a sender on the white list in the reply's account. "none" when it names no other message, or when its
 * headers cannot be read (the text is then withheld anyway); "own" when it answers one of the user's (also one an
 * earlier decision found); "trusted" when it answers a message of a sender on the white list and none of the user's;
 * "unchecked" when the lookup failed; "missing" when none of the messages it names was found. With `learn` the recipients of
 * the user's own message are learned, as the decision learns them (see Engine.restoreReplies).
 */
export async function replyOf(deps: ReplyDeps, message: MessageInfo, headers: Promise<Record<string, string[]>>, learn = false): Promise<"none" | "own" | "trusted" | "unchecked" | "missing"> {
  let read: Record<string, string[]>;
  try {
    read = await headers;
  } catch {
    return "none";
  }
  const ids = repliedIds(read);
  if (ids.length === 0) {
    return "none";
  }
  if (!learn && (await processedIds(message)).some((id) => deps.state.tries.marked(id, "own"))) {
    return "own";
  }
  const lookup = await learnRepliedTo(deps, message, ids, learn, true);
  return lookup.found ? "own" : lookup.trusted ? "trusted" : lookup.unchecked ? "unchecked" : "missing";
}

/**
 * Whether a server received a message: its headers hold a Received line or a header a receiving server writes on
 * delivery (see deliveredBy). A copy of the user's own message outside a Sent folder holds none of them: one that
 * holds one, or whose headers cannot be read, arrived from somebody else.
 */
function receivedBy(headers: Record<string, string[]>): boolean {
  return (headers["received"] ?? []).some((value) => value.trim() !== "") || deliveredBy(headers);
}

/**
 * Looks up the messages a reply names and learns the recipients of each one that is the user's own: in the reply's
 * account, a copy kept in a Sent folder or never received; for an id not found there, a copy in a Sent folder of
 * another account. A copy in a Sent folder (one that the Sent watch reads) counts as the Sent watch and the scan count
 * it, by every author of its From (see sentByUser in core/learning.ts), with the server of the copy's own account: one
 * that a receiving server delivered counts only when that server verified its From. A From is written by whoever
 * sends a message, so a copy outside a Sent folder counts only when every author is one of the user's addresses and
 * it was never received: not in a folder that receives mail (an Inbox, a monitored folder, Spam, a screening folder),
 * never handled as incoming mail, and with headers that can be read and carry nothing a receiving server writes (see
 * receivedBy): a forged message filed in an archive, in the trash or by a server rule, also one older than the
 * record of handled mail, arrived like any other. Each id costs one query in the reply's account and one per Sent folder of the others. What it
 * found: `found` when one of the user's own was found, `incomplete` when a recipient of it could not be read (it is
 * the user's own all the same), and `unchecked` when the lookup failed somewhere (the folders or the user's addresses
 * could not be read, the copies of an id could not all be read or were too many, or the authors or the headers of a
 * copy could not be read where they decide), so that a message not found may still answer the user's own. With
 * `learn` false it only finds: no recipient is learned, and nothing is stored. With `trustedToo`, while none of the
 * user's own is found, a copy in any folder of the reply's account whose every author is on the white list (not a
 * forwarding mailbox, whose own list status is never used) and whose From the account's server did not explicitly
 * fail makes the reply one in a trusted conversation (`trusted`); nothing is learned from it.
 */
async function learnRepliedTo(deps: ReplyDeps, message: MessageInfo, ids: readonly string[], learn = true, trustedToo = false): Promise<ReplyLookup> {
  const { state, mail, now } = deps;
  const special = deps.specialFolders;
  // The Sent folders as the Sent watch and the scan read them: with the folders the user added, without those removed.
  const sent = resolveSentFolders(special.sent, state.settings);
  const receiving = [...special.inbox, ...special.junk, ...state.settings.monitoredFoldersAdded, ...state.settings.screeningFolders];
  let own: ReadonlySet<string> = new Set();
  try {
    own = deps.own ?? new Set((await mail.identities()).map((identity) => normalizeAddress(identity.email) ?? "").filter((address) => address !== ""));
  } catch {
    return { ...NOT_A_REPLY, unchecked: true };
  }
  const parse = (raw: string): Promise<string[]> => mail.parseAddresses(raw);
  /** An author the white list trusts in the reply's account, as it trusts new mail of the sender. */
  const trustedAuthor = (author: Sender | null): author is Sender =>
    author !== null && !state.forwardingMailboxes.has(author.address) && matchSender(state.entries, author, message.accountId)?.list === "white";
  const trustedAll = (authors: readonly (Sender | null)[]): authors is Sender[] => authors.length > 0 && authors.every(trustedAuthor);
  /**
   * Whether a copy in the reply's account is a message of senders on the white list: every author of its From header
   * (Thunderbird's author of it, which keeps only the first one, tells without a read that it is not), none of them
   * failed by the account's server as new mail of a sender on the white list is (see trustFailure); "unknown" when
   * its authors or its headers cannot be read.
   */
  const trustedCopy = async (copy: MessageInfo, headers: () => Promise<Record<string, string[]>>): Promise<boolean | "unknown"> => {
    try {
      if (!trustedAll(copy.author.trim() === "" ? [] : (await parse(copy.author)).map(parseSender))) {
        return false;
      }
      const read = await headers();
      const authors = await fromAuthors(read, copy.author, parse);
      const word = serverWord(read, state.serverDomains);
      return trustedAll(authors) && authors.every((author) => trustFailure(word.values, author, word.serverId) === null);
    } catch {
      return "unknown";
    }
  };
  /** A copy of the reply's account was found to be a message of senders on the white list. */
  let trusted = false;
  /** The other accounts that hold a Sent folder: an id not found in the reply's account is looked up in each of them. */
  const others = [...new Set(sent.map((folder) => folder.accountId))].filter((accountId) => accountId !== message.accountId);
  const inSent = (copy: MessageInfo): boolean => sent.some((folder) => sameFolder(folder, copy.folder));
  /**
   * Whether the folder of a copy lets it be the user's own: a Sent folder, or in the reply's account a folder that
   * receives no mail. Any other copy is no candidate, and nothing of it is read.
   */
  const candidate = (copy: MessageInfo): boolean =>
    inSent(copy) || (copy.accountId === message.accountId && !receiving.some((folder) => sameFolder(folder, copy.folder)) && namesOwn(copy.author));
  /**
   * Whether an author as Thunderbird gives it can be one of the user's addresses. Anybody can send messages with one
   * Message-ID that end in the trash or an archive: they are no candidates, so that they never fill up REPLY_COPIES.
   */
  const namesOwn = (author: string): boolean => {
    const text = author.toLowerCase();
    return text.trim() === "" || [...own].some((address) => text.includes(address));
  };
  /**
   * Whether a copy is the user's own; "unknown" when its authors or the headers that decide cannot be read. `headers`
   * reads them once.
   */
  const usersCopy = async (copy: MessageInfo, headers: () => Promise<Record<string, string[]>>): Promise<boolean | "unknown"> => {
    const kept = inSent(copy);
    if (!candidate(copy)) {
      return false;
    }
    if (kept) {
      // Headers that do not come in time leave it to the author alone, as for the watch of the Sent folders.
      return sentCopyByUser(state, own, copy.author, headers, parse)
        .catch(() => authoredByUser(state, own, copy.author, parse))
        .then(
          (mine) => mine === true,
          () => "unknown" as const,
        );
    }
    const ownAuthors = (authors: readonly (Sender | null)[]): boolean => authors.length > 0 && authors.every((author) => author !== null && own.has(author.address));
    try {
      // Thunderbird's author of the copy keeps only the first mailbox of its From: it tells without a read that the copy
      // is somebody else's, and every author of the From header decides that it is the user's.
      if (!ownAuthors(copy.author.trim() === "" ? [] : (await parse(copy.author)).map(parseSender)) || (await processedIds(copy)).some((id) => state.isProcessed("in", id))) {
        return false;
      }
      const read = await headers();
      // An automatic reply or a return receipt is no message the user wrote, and one that a server received arrived
      // from somebody else.
      return ownAuthors(await fromAuthors(read, copy.author, parse)) && !automatic(read) && !receivedBy(read);
    } catch {
      // Authors or headers that cannot be read say nothing of who wrote the copy or where it came from.
      return "unknown";
    }
  };
  let unchecked = false;
  /** Looks up one id in one account and learns from the user's own copies there. */
  const lookUp = async (accountId: string, id: string): Promise<{ found: boolean; incomplete: boolean }> => {
    const copies: MessageInfo[] = [];
    /** The copies of the reply's account that may be a message of senders on the white list, at most REPLY_COPIES. */
    const thread: MessageInfo[] = [];
    const inThread = trustedToo && !trusted && accountId === message.accountId;
    /** The headers already read of the copies that were looked at as the user's own. */
    const headersOf = new Map<MessageInfo, () => Promise<Record<string, string[]>>>();
    let scanned = 0;
    try {
      // The lookup pages; a handful of candidates is enough to find the user's own copy. Copies in folders that receive
      // mail, which anybody can fill with messages of that id, cost nothing and never make the lookup unchecked by their
      // number; while a trusted conversation is looked for, the first of them are read for it (see trustedCopy).
      for await (const page of mail.findByMessageId(accountId, id, accountId === message.accountId ? undefined : sent.filter((folder) => folder.accountId === accountId))) {
        copies.push(...page.filter(candidate));
        if (inThread) {
          thread.push(...page.filter((copy) => copy.id !== message.id && !candidate(copy)).slice(0, Math.max(0, REPLY_COPIES - thread.length)));
        }
        scanned += page.length;
        if (copies.length >= REPLY_COPIES) {
          // Pages left unread may hold the user's own copy.
          unchecked = true;
          break;
        }
        if (scanned >= REPLY_SCANNED) {
          // So many copies that nobody's own would be among the next: the rest is not read, as older references are not.
          break;
        }
      }
    } catch {
      unchecked = true;
      return { found: false, incomplete: false };
    }
    let found = false;
    let incomplete = false;
    /** Reads the headers of a copy once. */
    const reader = (copy: MessageInfo): (() => Promise<Record<string, string[]>>) => {
      let read: Promise<Record<string, string[]>> | null = null;
      return () => (read ??= mail.headers(copy.id, SENT_HEADERS_MS));
    };
    for (const copy of copies) {
      const headers = reader(copy);
      const mine = await usersCopy(copy, headers);
      if (mine !== true) {
        unchecked ||= mine === "unknown";
        if (inThread && copy.id !== message.id) {
          // Not the user's own: it may still be a message of a sender on the white list, its headers read once.
          thread.unshift(copy);
          headersOf.set(copy, headers);
        }
        continue;
      }
      found = true;
      if (!learn) {
        return { found, incomplete: false };
      }
      const { addresses, unreadable } = await recipientsOf(copy, (raw) => mail.parseAddresses(raw));
      // A recipient that cannot be parsed is not learned: the lookup is incomplete.
      incomplete ||= unreadable !== null;
      const { changed } = learnRecipientsOf(state, own, copy.accountId, "sent", now(), addresses);
      if (changed > 0) {
        state.whiteAdded = true;
        await state.saveEntries();
      }
    }
    if (!found && inThread) {
      // A conversation with a trusted sender: nothing of the copy is learned.
      for (const copy of thread) {
        const result = await trustedCopy(copy, headersOf.get(copy) ?? reader(copy));
        unchecked ||= result === "unknown";
        if (result === true) {
          trusted = true;
          break;
        }
      }
    }
    return { found, incomplete };
  };
  for (const id of ids) {
    // All accounts at once: the message waits in the Inbox meanwhile.
    const results = await Promise.all([message.accountId, ...others].map((accountId) => lookUp(accountId, id)));
    if (results.some((result) => result.found)) {
      return { found: true, incomplete: results.some((result) => result.incomplete), unchecked: false, trusted: false };
    }
  }
  return { found: false, incomplete: false, unchecked, trusted };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * What the Log keeps of why a message could not be read: UNREADABLE_TIMEOUT when Thunderbird did not give it in time,
 * otherwise what Thunderbird said, at most 200 characters; empty when no read of it failed (its sender could not be
 * parsed).
 */
export function unreadableDetail(failure: { error: unknown } | null): string {
  if (failure === null) {
    return "";
  }
  return failure.error instanceof ReadTimedOut ? UNREADABLE_TIMEOUT : errorText(failure.error).slice(0, 200);
}

function joinDetail(first: string, second: string): string {
  return first === "" ? second : `${first}; ${second}`;
}
