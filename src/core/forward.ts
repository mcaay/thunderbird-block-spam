// Effective sender resolution, including wrapped forwards.

import { addressLike, normalizeAddress, outsideQuotes, parseSender, withoutBracketedLocals, writtenLocals } from "./address";
import type { Sender, Settings } from "./types";

/** The default labels of earlier versions: settings that still hold exactly these get the labels of more languages. */
export const EARLIER_FORWARD_LABELS: readonly string[] = ["From:", "Od:", "Nadawca:"];

/**
 * The label of the sender in the header block of a forward, in the languages mail programs write it: English,
 * Polish, German, French, Spanish and Portuguese, Italian, Dutch, Swedish, Danish and Norwegian, Finnish, Hungarian,
 * Czech, Russian and Bulgarian, Ukrainian, Turkish.
 */
export const DEFAULT_FORWARD_LABELS: readonly string[] = [
  "From:",
  "Od:",
  "Nadawca:",
  "Von:",
  "Absender:",
  "De:",
  "Expéditeur:",
  "Da:",
  "Van:",
  "Från:",
  "Fra:",
  "Lähettäjä:",
  "Feladó:",
  "Odesílatel:",
  "От:",
  "Від:",
  "Kimden:",
];

/** How many characters of the body are searched for a forwarded-header label. */
const FORWARD_BODY_LIMIT = 20000;
/**
 * The longest line RFC 5322 allows. A line is cut to it before it is searched, which
 * keeps the address patterns fast on one long line written by a sender.
 */
export const FORWARD_LINE_LIMIT = 998;

/** A forward whose original sender cannot be found, which the user keeps away from AI services. */
export function forwardKeptAway(effective: Pick<EffectiveSender, "sender" | "forwarder">, settings: Pick<Settings, "forwardUnresolved">): boolean {
  return effective.sender === null && effective.forwarder !== null && settings.forwardUnresolved === "never";
}

/** "unreadable": Thunderbird's parser failed (an exception, not a malformed value), so the sender is not known now. */
type SenderSource = "from" | "x-original-from" | "x-original-sender" | "attachment" | "body" | "none" | "unreadable";

export interface EffectiveSender {
  /** The sender trust decisions are made about. Null when it could not be determined. */
  sender: Sender | null;
  /** Normalized address of the forwarding mailbox for a wrapped forward, otherwise null. */
  forwarder: string | null;
  source: SenderSource;
  /**
   * Every author From names that is an address, in order, when there is more than one; for a wrapped forward these
   * are the outer authors, kept apart from the original sender that was found.
   */
  authors?: readonly Sender[];
  /**
   * For a wrapped forward: every mailbox that the source naming its original sender gives (X-Original-From and
   * X-Original-Sender together, the labelled line of the forwarded text, the From of the attached message), in order,
   * when it gives more than one. The first is the sender; one of the others on a list makes whom the message is from
   * unclear.
   */
  originalAuthors?: readonly Sender[];
  /**
   * True when the sender is only an address found in a mailbox of From that is no address, or in the raw value when
   * no mailbox gives one, or, for a wrapped forward, when the original sender was found that way in the source that
   * names it: it is looked up on the lists, and it is never listed or learned. A recovered author next to the sender
   * stands in `authors`, which keeps it so too.
   */
  recovered?: boolean;
  /**
   * What the account's server found when it failed the From of a message whose sender is on the white list (for a
   * wrapped forward, the forwarding mailbox): the white list does not trust it, and a block command only moves it.
   * Empty, with `unread`, when the headers of such a message cannot be read. Set by MessageReader.effectiveSender.
   */
  failed?: string;
  /** True when the headers of a message whose sender is on the white list cannot be read: see `failed`. */
  unread?: true;
  /**
   * True when the account's server explicitly failed the From of a message whose sender is not on the white list (for a
   * wrapped forward, the forwarding mailbox): a block command only moves the message and says so; "Block anyway" lists
   * the sender. Set by MessageReader.effectiveSender for the commands only.
   */
  forged?: true;
}

/**
 * The other authors of a message: every author From names besides the sender, also the outer authors of a wrapped
 * forward, and every other mailbox of the source that names its original sender. Only this message's own forwarding
 * mailbox is left out, never every configured one: one of them on a list makes whom the message is from unclear.
 */
export function coAuthorsOf(effective: EffectiveSender): Sender[] {
  return [...(effective.authors ?? []), ...(effective.originalAuthors ?? [])].filter(
    (author) => author.address !== effective.sender?.address && author.address !== effective.forwarder,
  );
}

/**
 * Whether the From of the message itself names several authors: more than one address (see EffectiveSender.authors),
 * and not only addresses of the user's own. By the owner's decision of 2026-12-02 such a message is spam by its shape:
 * mail programs write one author, and a second one is a way to borrow somebody's name. `own`: the user's own
 * addresses, null while they are not known; every author counts then.
 */
export function fromOfSeveral(effective: Pick<EffectiveSender, "authors">, own: ReadonlySet<string> | null): boolean {
  return effective.authors !== undefined && effective.authors.some((author) => own?.has(author.address) !== true);
}

/** Lazy access to the parts of a message that only wrapped forwards need. */
export interface ForwardSources {
  /** The addresses of the mailboxes in a header value, in order. Rejects when Thunderbird's parser fails. */
  parseAddresses(raw: string): Promise<string[]>;
  /** All headers, keyed by lowercase name. */
  headers(): Promise<Record<string, string[]>>;
  /**
   * Raw From of the attached message of an attached-forward wrapper (see isForwardWrapper): every value of its From
   * header, joined, so that every author it names is seen; null when the message is none. Rejects when it cannot be read.
   */
  attachedMessageFrom(): Promise<string | null>;
  /** The texts a wrapped forward can name its original sender in, see MessageReader.forwardTexts. */
  bodyTexts(): Promise<ForwardTexts>;
}

/** The two versions of the text of a message, null for one it does not have. Thunderbird shows `html`, and an AI service gets it, when there is one. */
export interface ForwardTexts {
  /** The first plain part, where the header block of a forward stands as the forwarding mailbox wrote it. */
  plain: string | null;
  /** The HTML parts converted to plain text. */
  html: string | null;
}

/**
 * The subject without the prefixes of replies and forwards ("Fwd:", "FW:", "RE:", "PD:", "TR:", "WG:", "AW:"),
 * lowercased. Only its first 998 characters count, so that a subject of many prefixes costs no time.
 */
export function bareSubject(subject: string): string {
  let rest = subject.slice(0, FORWARD_LINE_LIMIT).trim().toLowerCase();
  for (;;) {
    const next = rest.replace(/^(fwd?|re|pd|odp|tr|wg|aw|sv|vs|rv|enc)\s*(\[\d+\])?\s*:\s*/u, "");
    if (next === rest) {
      return rest;
    }
    rest = next;
  }
}

/**
 * An attached-forward wrapper, the only message whose attachment may name the original sender: the attached
 * message is its only attachment, and it carries the subject of that message (with or without a prefix such as
 * "FW:"). An inline forward carries along whatever the original sender attached, so an attachment of any other
 * message never names its sender.
 */
export function isForwardWrapper(subject: string, attachments: readonly { message: boolean; subject: string }[]): boolean {
  const [only] = attachments;
  return attachments.length === 1 && only !== undefined && only.message && bareSubject(only.subject) === bareSubject(subject);
}

/**
 * The effective sender is the address in From, except when From is a forwarding
 * mailbox. Then it is the first of: X-Original-From, X-Original-Sender (both read
 * together, as one source), the address on the labelled line of the forwarded-header
 * block (see extractForwardedAddresses), the From of the attached message of an
 * attached-forward wrapper (see isForwardWrapper). The forwarding mailbox itself is
 * never the effective sender.
 *
 * The body line comes before the attachment because the forwarding mailbox writes it,
 * while an attached message is whatever the original sender attached: an inline
 * forward carries those attachments along, so an attached message from a trusted
 * address must not decide whom the forward is from. When the two versions of the text do not agree on the original
 * sender (see forwardedAddresses), nobody is named, by the attachment neither.
 */
export async function resolveEffectiveSender(
  rawFrom: string,
  forwardingMailboxes: ReadonlySet<string>,
  labels: readonly string[],
  sources: ForwardSources,
  /**
   * The user's own addresses, normalized, when they are known. In a From of several authors they do not count: the
   * sender is the first author that is not one of them, in whatever order From names them, so that the address a
   * stranger writes to never stands for the stranger. A From of the user's own addresses alone is the user's.
   */
  own?: ReadonlySet<string>,
): Promise<EffectiveSender> {
  let parsed: string[];
  try {
    parsed = await sources.parseAddresses(rawFrom);
  } catch {
    return { sender: null, forwarder: null, source: "unreadable" };
  }
  // From is resolved once, for the lists and for the text sent to an AI service: every mailbox, in order, and of one
  // that is no address the address found in it (see sourceSenders), as for the sources of a wrapped forward, so that
  // an author on a list is seen whichever mailbox hides it. Such a recovered author is looked up on the lists, and
  // never listed or learned: as the sender it is `recovered`, and next to another author it makes several.
  const { senders: authors, recovered } = sourceSenders(parsed);
  const from = (own === undefined ? undefined : authors.find((author) => !own.has(author.address))) ?? authors[0];
  if (from === undefined) {
    // No mailbox gives an address: an address found in the raw value is looked up, and nothing more.
    const found = addressLike(rawFrom);
    const fallback = found === null ? null : parseSender(found);
    return fallback === null ? { sender: null, forwarder: null, source: "from" } : { sender: fallback, forwarder: null, source: "from", recovered: true };
  }
  if (!forwardingMailboxes.has(from.address)) {
    return {
      sender: from,
      forwarder: null,
      source: "from",
      ...(authors.length > 1 ? { authors } : {}),
      ...(recovered.has(from.address) ? { recovered: true } : {}),
    };
  }

  // The outer authors stay with the result, so that every one of them is checked against the lists.
  const outer = authors.length > 1 ? { authors } : {};
  /**
   * The result for a source that names the original sender: its first mailbox that is no forwarding mailbox (and,
   * next to others, not one of the user's own addresses, as in From), and, when it gives several, every mailbox but
   * this message's own forwarding mailbox, the sender first, so that one of them on a list is seen, also one that is a
   * forwarding mailbox too.
   */
  const found = (values: readonly string[], source: SenderSource | ((sender: Sender) => SenderSource)): EffectiveSender | null => {
    const { senders: mailboxes, recovered } = sourceSenders(values);
    const candidates = mailboxes.filter((item) => !forwardingMailboxes.has(item.address));
    const sender = (own === undefined ? undefined : candidates.find((item) => !own.has(item.address))) ?? candidates[0];
    if (sender === undefined) {
      return null;
    }
    const others = mailboxes.filter((item) => item !== sender && item.address !== from.address);
    const named = typeof source === "string" ? source : source(sender);
    return {
      sender,
      forwarder: from.address,
      source: named,
      ...outer,
      ...(others.length > 0 ? { originalAuthors: [sender, ...others] } : {}),
      ...(recovered.has(sender.address) ? { recovered: true } : {}),
    };
  };

  try {
    // Both headers are one source: every mailbox of every value of either is kept, X-Original-From first, so that one
    // of them on a list is seen when they name different senders.
    const headers = await sources.headers();
    const named: Record<"x-original-from" | "x-original-sender", string[]> = { "x-original-from": [], "x-original-sender": [] };
    for (const name of ["x-original-from", "x-original-sender"] as const) {
      for (const value of headers[name] ?? []) {
        // A value the parser finds no mailbox in is kept as it is, for the address it may still hold.
        const mailboxes = await sources.parseAddresses(value);
        named[name].push(...(mailboxes.length > 0 ? mailboxes : [value]));
      }
    }
    const originalFrom = new Set(sourceSenders(named["x-original-from"]).senders.map((item) => item.address));
    const inHeaders = found([...named["x-original-from"], ...named["x-original-sender"]], (sender) =>
      originalFrom.has(sender.address) ? "x-original-from" : "x-original-sender",
    );
    if (inHeaders !== null) {
      return inHeaders;
    }
    const inTexts = forwardedAddresses(await sources.bodyTexts(), labels);
    if (inTexts === null) {
      return { sender: null, forwarder: from.address, source: "none", ...outer };
    }
    const inBody = found(inTexts, "body");
    if (inBody !== null) {
      return inBody;
    }
    const attachedFrom = await sources.attachedMessageFrom();
    if (attachedFrom !== null) {
      const addresses = await sources.parseAddresses(attachedFrom);
      const inAttachment = found(addresses.length > 0 ? addresses : [attachedFrom], "attachment");
      if (inAttachment !== null) {
        return inAttachment;
      }
    }
  } catch {
    // A read that failed is not an absent source: the sender is not known now, and the decision waits. So is
    // Thunderbird's parser failing, which is not a malformed value.
    return { sender: null, forwarder: from.address, source: "unreadable", ...outer };
  }
  return { sender: null, forwarder: from.address, source: "none", ...outer };
}

/**
 * The senders the mailboxes of a From, or of a source that names the original sender of a wrapped forward, give, in
 * order, each once (a Set keeps a long From linear). A value that is no address gives the address addressLike finds
 * in it, as for a From without a readable mailbox, and that sender is `recovered`: it is looked up on the lists, so
 * that one the parser refuses is still seen.
 */
function sourceSenders(values: readonly string[]): { senders: Sender[]; recovered: Set<string> } {
  const seen = new Set<string>();
  const senders: Sender[] = [];
  const recovered = new Set<string>();
  for (const raw of values) {
    let sender = parseSender(raw);
    const fallback = sender === null;
    if (fallback) {
      const address = addressLike(raw);
      sender = address === null ? null : parseSender(address);
    }
    if (sender !== null && !seen.has(sender.address)) {
      seen.add(sender.address);
      senders.push(sender);
      if (fallback) {
        recovered.add(sender.address);
      }
    }
  }
  return { senders, recovered };
}

/** A line of a forwarded-header block: a short label, a colon and a value ("Subject: Hello", "Wysłano: wtorek"). */
const HEADER_LINE = /^[\p{L}][\p{L}\p{M} .-]{0,30}[*_]*\s*:\s*\S/u;

/**
 * The line a mail program writes above the header block of a forward or of the message it answers: a text between
 * runs of dashes ("---------- Forwarded message ---------", "-------- Original Message --------", "-----Ursprüngliche
 * Nachricht-----"), the line of underscores Outlook writes, or Apple Mail's "Begin forwarded message:" and its
 * common translations.
 */
const FORWARD_MARKER = /^(?:-{2,}\s*[^-\s][^-]{0,60}?\s*-{2,}|_{10,}|begin forwarded message\s*:|początek przekazanej wiadomości\s*:|anfang der weitergeleiteten nachricht\s*:|début du message réexpédié\s*:|inicio del mensaje reenviado\s*:|inizio messaggio inoltrato\s*:|begin doorgestuurd bericht\s*:|vidarebefordrat brev\s*:)\s*$/iu;

/**
 * The addresses of the original sender, from the version of the text that is shown and sent: a message can name a client
 * in its plain version and show somebody else's text. Null when its two versions do not agree: they name different
 * senders, or the plain one alone names one. The conversion of the HTML can quote the header block (Apple Mail puts it
 * in a cited block) or show no line above it (Outlook writes none that is text), so for the HTML to agree with a block
 * of the plain version it is enough that its first labelled line with an address names the same sender.
 */
export function forwardedAddresses({ plain, html }: ForwardTexts, labels: readonly string[]): string[] | null {
  const inPlain = plain === null ? [] : extractForwardedAddresses(plain, labels);
  if (html === null) {
    return inPlain;
  }
  const inHtml = extractForwardedAddresses(html, labels);
  if (inPlain.length === 0) {
    return inHtml;
  }
  const shown = inHtml.length > 0 ? inHtml : firstLabelled(html, labels);
  // The others that either version names beside the sender stay, so that one of them on a list is seen.
  return shown[0] === inPlain[0] ? [...new Set([...shown, ...inPlain])] : null;
}

/** The addresses on the first labelled line that holds one, wherever it stands, also in quoted text. */
function firstLabelled(body: string, labels: readonly string[]): string[] {
  const wanted = labels.map(normalizeLabel).filter((label) => label !== "");
  for (const rawLine of body.slice(0, FORWARD_BODY_LIMIT).split(/\r?\n/)) {
    const rest = afterLabel(rawLine.slice(0, FORWARD_LINE_LIMIT).replace(/^[\s>*_]+/, ""), wanted);
    const addresses = rest === null ? [] : addressesInText(rest);
    if (addresses.length > 0) {
      return addresses;
    }
  }
  return [];
}

/** What follows one of the labels and its colon on a line, or null. */
function afterLabel(line: string, wanted: readonly string[]): string | null {
  const lower = line.toLowerCase();
  for (const label of wanted) {
    if (lower.startsWith(label)) {
      const rest = line.slice(label.length).replace(/^[*_]*\s*:/, "");
      if (rest !== line.slice(label.length)) {
        return rest; // otherwise the label is not followed by a colon, for example "Fromage"
      }
    }
  }
  return null;
}

/**
 * Every address on the labelled line of the forwarded-header block, the one that names the sender first: a forwarded
 * message of several authors names them all there. That block is the header block at the top of the forwarded part,
 * or the one right after the first forward marker (see FORWARD_MARKER), below the forwarding mailbox's own note. A
 * labelled line anywhere else, in prose, in quoted text or in the forwarded text itself, was written by somebody else
 * and never names the sender; nor does a block after a later marker.
 */
export function extractForwardedAddresses(body: string, labels: readonly string[]): string[] {
  const wanted = labels.map(normalizeLabel).filter((label) => label !== "");
  if (wanted.length === 0) {
    return [];
  }
  // The emphasis marks that HTML to text conversion leaves around bold labels. A quote marker is kept: quoted text is
  // never the forwarding mailbox's block.
  const lines = body
    .slice(0, FORWARD_BODY_LIMIT)
    .split(/\r?\n/)
    .map((rawLine) => rawLine.slice(0, FORWARD_LINE_LIMIT).replace(/^[\s*_]+(?=[^\s*_])/, "").trimEnd());
  const nextLine = (from: number): number => {
    let index = from;
    while (index < lines.length && (lines[index] as string).replace(/^[\s*_]+$/, "") === "") {
      index += 1;
    }
    return index;
  };
  let start = nextLine(0);
  if (start >= lines.length) {
    return [];
  }
  if (!HEADER_LINE.test(lines[start] as string)) {
    // Not at the top: only right after the first forward marker.
    const marker = lines.findIndex((line, index) => index >= start && FORWARD_MARKER.test(line.trim()));
    if (marker < 0) {
      return [];
    }
    start = nextLine(marker + 1);
  }
  for (let index = start; index < lines.length; index += 1) {
    const line = (lines[index] as string).replace(/^[\s*_]+/, "");
    if (line === "") {
      continue;
    }
    if (!HEADER_LINE.test(line)) {
      return []; // the block ended without a labelled line
    }
    const rest = afterLabel(line, wanted);
    if (rest !== null) {
      return addressesInText(rest);
    }
  }
  return [];
}

/** Label without its colon, lowercased: "From:" becomes "from". */
function normalizeLabel(label: string): string {
  return label.trim().replace(/:$/, "").trim().toLowerCase();
}

/** The shapes an address takes on a labelled line, in the order they name the sender. */
const ADDRESS_SHAPES: readonly RegExp[] = [
  /<\s*([^<>\s]+@[^<>\s]+)\s*>/g, // Name <address>
  /\[mailto:\s*([^\]\s]+@[^\]\s]+)\s*\]/gi, // Name [mailto:address]
  /([^\s<>()[\],;:"]+@[^\s<>()[\],;:"]+)/g, // bare address
];

/**
 * Every address in the text of a labelled line, each once: first the one that names the sender (the first of the
 * first shape found, as Name <address> before a bare address), then every other one in any shape. As in a From (see
 * addressLike), nothing written inside quotes is read as an address: a quoted name is no part of the address, and a
 * local part in quotes, or in angle brackets right before an "@", belongs to the host after it and is kept as
 * written, so that its address is recovered at that host. Only a line whose quotes hold all it has (a name that is
 * the address) is read as written.
 */
function addressesInText(text: string): string[] {
  const found = new Set<string>();
  /** Adds one that is an address; one that is none is kept as written when addressLike finds one in it: sourceSenders recovers it. */
  const add = (candidate: string): void => {
    const address = normalizeAddress(candidate) ?? (addressLike(candidate) === null ? null : candidate);
    if (address !== null) {
      found.add(address);
    }
  };
  const search = (source: string, locals: readonly string[]): void => {
    ADDRESS_SHAPES.forEach((pattern, index) => {
      if (index === 1) {
        // After the angle addresses, before the others: a local part in quotes or brackets with its host.
        locals.forEach(add);
      }
      for (const match of source.matchAll(pattern)) {
        if (match[1] !== undefined) {
          add(match[1].replace(/^mailto:/i, "").replace(/[.*_]+$/, ""));
        }
      }
    });
  };
  const locals = writtenLocals(text);
  search(withoutBracketedLocals(outsideQuotes(text)), locals);
  if (found.size === 0 && locals.length === 0) {
    search(text, []);
  }
  return [...found];
}
