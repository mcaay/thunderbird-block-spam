// The addresses that stand in a message, for the question to the other add-ons whether one of them is excluded from AI
// (see docs/together.md). It finds rather too many than too few: an address found wrongly costs nothing unless it is on
// a list of exclusions, one that is missed would let such mail go.

import { parse } from "tldts";
import { normalizeAddress } from "./address";
import { textOfBytes } from "./bytes";
import { decodedWords } from "./encodedWords";

/** The addresses that stand in a message. */
export interface Mentioned {
  /**
   * Of the headers, of the whole text as shown, and of the text parts as they are written: an HTML link can hold an
   * address that is not shown. The sender's first.
   */
  addresses: readonly string[];
  /** Not everything could be searched, so that others may stand in it. */
  partly?: true;
}

/**
 * How much of one message is looked at: how many readings of places with an "@" (one place can be read in several ways)
 * and encoded words, and how many characters. Far more than a letter holds. A message with more counts as one that
 * could not be searched, so that no address can be hidden behind them, and no message can hold up the others.
 */
export const PLACES_LIMIT = 10_000;
export const TEXT_LIMIT = 10_000_000;
/**
 * Stands for the part before the "@" where none can be read. A company is excluded with its whole domain, so the
 * domain alone says enough; nobody has this address.
 */
export const UNREADABLE_LOCAL = "unreadable-address";
/** RFC 5321 allows a local part of 64 characters and a domain of 255. */
const LOCAL_REACH = 128;
const DOMAIN_REACH = 256;
/** How many words glued to a domain by a dot are taken off, and up to which one a new sentence is looked for. */
const GLUED_WORDS = 3;
const SENTENCE_REACH = 8;
/** Longer than any top-level domain. */
const LONGEST_TLD = 24;

/** What can stand right before an "@": everything but white space, brackets, quotes and what separates addresses. */
const LOCAL = /[^\s<>()[\]{},;:"\u201c\u201d\u201e\u00ab\u00bb]+$/u;
/** The same without the marks of a link or of written emphasis: ?to=jan@, *jan@, _jan@. */
const PLAIN_LOCAL = /[\p{L}\p{N}](?:[\p{L}\p{N}.%+'-]|_(?=[\p{L}\p{N}]))*$/u;
const QUOTED_LOCAL = /"((?:[^"\\\r\n]|\\.){1,64})"$/u;
/** A comment right before the "@", which is no part of the address: jan(biuro)@firma.pl. */
const COMMENT = /\s{0,2}\([^()]{0,100}\)$/u;
const DOMAIN = /^@\s{0,2}(?:\([^()]{0,100}\)\s{0,2})?((?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,62}[\p{L}\p{N}_])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)/u;

/** Characters that are not seen, which a sender can put inside an address. */
const UNSEEN = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufe00-\ufe0f\ufeff]/gu;

/**
 * A text with every address written plainly: what a link (also one inside another) or HTML encodes, other shapes of
 * letters, and the signs people write in words to keep programs from reading them: jan [at] firma [dot] pl.
 */
function plainly(text: string): string {
  return text
    .replace(/&#(?:x([0-9a-f]{1,6})|([0-9]{1,7}));?/giu, (_match, hex: string | undefined, decimal: string | undefined) => {
      const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&commat;/giu, "@")
    .replace(/&period;/giu, ".")
    .normalize("NFKC")
    .replace(UNSEEN, "")
    .replace(/(?:%(?:25)*[0-9a-f]{2})+/giu, (run) => {
      // A letter that is not plain ASCII is several bytes.
      const bytes = run.replace(/%(?:25)*([0-9a-f]{2})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
      return (textOfBytes(bytes)?.normalize("NFKC").replace(UNSEEN, "") ?? bytes.replace(/[\x80-\xff]/g, " ")).replace(/[^\p{L}\p{M}\p{N}_.+@-]/gu, " ");
    })
    .replace(/\s{0,2}[([{<]\s{0,2}(?:at|ma[łl]pa|@)\s{0,2}[)\]}>]\s{0,2}/giu, "@")
    .replace(/\s{0,2}[([{<]\s{0,2}(?:dot|kropka|\.)\s{0,2}[)\]}>]\s{0,2}/giu, ".");
}

/** Whether a word is a top-level domain of the Internet. */
const isTld = (word: string): boolean => parse(`x.${word}`).isIcann === true;

/**
 * The top-level domains a word may begin with that has other text glued to it, as after a missing space or line break:
 * plTel, pl600100200, pl-Zapraszam. A word that is one itself is cut only where the writing changes (plAy).
 */
function cutTlds(word: string): string[] {
  const cuts: string[] = [];
  const whole = isTld(word);
  for (let end = Math.min(word.length - 1, LONGEST_TLD); end >= 2; end -= 1) {
    const changes = /\p{Ll}[^\p{Ll}]/u.test(word.slice(end - 1, end + 1));
    if ((!whole || changes) && isTld(word.slice(0, end))) {
      cuts.push(word.slice(0, end));
    }
  }
  return cuts;
}

/** A domain, and without the text that follows it when a space is missing: firma.pl.Zapraszam, firma.plTel. */
function domainsOf(domain: string): string[] {
  const labels = domain.split(".");
  const all = [domain];
  for (let glued = 0; glued <= GLUED_WORDS && labels.length > 1; glued += 1) {
    const last = labels.pop() ?? "";
    if (glued > 0) {
      all.push([...labels, last].join("."));
    }
    all.push(...cutTlds(last).map((tld) => [...labels, tld].join(".")));
    if (isTld(last)) {
      break;
    }
  }
  // A new sentence, whose words can be top-level domains too: firma.pl.Zapraszam.do.nas.
  const words = domain.split(".");
  for (let start = 2; start < Math.min(words.length, SENTENCE_REACH); start += 1) {
    if (/^\p{Lu}\p{Ll}/u.test(words[start] ?? "") && isTld(words[start - 1] ?? "")) {
      all.push(words.slice(0, start).join("."));
    }
  }
  return all;
}

/** What may stand before the "@" as the local part, in the ways it can be written. */
function localsOf(text: string): string[] {
  let before = text.trimEnd();
  for (let bare = before.replace(COMMENT, ""); bare !== before; bare = before.replace(COMMENT, "")) {
    before = bare;
  }
  const locals = [LOCAL.exec(before)?.[0], PLAIN_LOCAL.exec(before)?.[0], QUOTED_LOCAL.exec(before)?.[1]];
  return [...new Set(locals.flatMap((local) => (local === undefined ? [] : [local.replace(/^['`]+/u, "")])))];
}

/**
 * The addresses in the texts of a message, each once, normalized, in the order they stand in. The texts are read one
 * after the other, and no further once the limits are reached.
 */
export async function mentionedIn(texts: AsyncIterable<string> | Iterable<string>): Promise<Mentioned> {
  const found = new Set<string>();
  /** The readings of each domain written in these texts, normalized: a text can hold the same one thousands of times. */
  const known = new Map<string, string[]>();
  const hostsOf = (domain: string): string[] => {
    let hosts = known.get(domain);
    if (hosts === undefined) {
      hosts = domainsOf(domain).flatMap((host) => normalizeAddress(`x@${host}`)?.slice(2) ?? []);
      known.set(domain, hosts);
    }
    return hosts;
  };
  let places = PLACES_LIMIT;
  let characters = TEXT_LIMIT;
  /** False when the limits are reached. */
  const search = (text: string): boolean => {
    // Looks only around each "@", so that a long text costs no more than reading it.
    for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
      const domain = DOMAIN.exec(text.slice(at, at + DOMAIN_REACH))?.[1];
      if (domain === undefined) {
        continue;
      }
      if (places <= 0) {
        return false;
      }
      const hosts = hostsOf(domain);
      const locals = localsOf(text.slice(Math.max(0, at - LOCAL_REACH), at));
      places -= Math.max(1, hosts.length * locals.length);
      const addresses = locals.flatMap((local) => hosts.flatMap((host) => normalizeAddress(`${local}@${host}`) ?? []));
      (addresses.length > 0 ? addresses : hosts.map((host) => `${UNREADABLE_LOCAL}@${host}`)).forEach((address) => found.add(address));
    }
    return true;
  };
  for await (const written of texts) {
    const words = written.split("=?").length - 1;
    characters -= written.length;
    places -= words;
    // Encoded words are read as well as what is written: one can hold a whole address, or only the name next to one.
    if (characters < 0 || places < 0 || !search(plainly(written)) || (words > 0 && !search(plainly(decodedWords(written))))) {
      return { addresses: [...found], partly: true };
    }
  }
  return { addresses: [...found] };
}
