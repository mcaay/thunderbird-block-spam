// The only text an AI access point ever receives about a message.

import { parse } from "tldts";

export const BODY_LIMIT = 20000;
export const MAX_BODY_MESSAGE_SIZE = 5 * 1024 * 1024;
/** The longest line a header may have by RFC 5322: a longer subject is cut there. */
const SUBJECT_LIMIT = 998;
/** To and Reply-To name at most this many addresses, then how many more there are. */
const ADDRESS_LIMIT = 20;

interface PayloadInput {
  /** Effective sender, or the forwarding mailbox when the original sender was not found. */
  from: string;
  /** The addresses of the Reply-To header, without names, separated by commas. */
  replyTo: string | null;
  /** The addresses of the recipients, without names. */
  to: readonly string[];
  subject: string;
  /** Epoch milliseconds, 0 when unknown. */
  date: number;
  body: string;
}

/**
 * The text sent to the AI. A hostile message cannot make it much larger than its body: the subject is cut at 998
 * characters, and To and Reply-To name their first 20 addresses and how many more there are. The subject and the text
 * go without what can be a secret (see withoutSecrets), removed before they are cut; the address lines go as they are.
 */
export function buildPayload(input: PayloadInput): string {
  const lines = [`From: ${oneLine(input.from)}`];
  if (input.replyTo !== null && input.replyTo.trim() !== "") {
    lines.push(`Reply-To: ${addressLine(oneLine(input.replyTo).split(",").map((address) => address.trim()))}`);
  }
  lines.push(`To: ${addressLine(input.to.map((address) => oneLine(address)))}`);
  lines.push(`Subject: ${cut(withoutSecrets(beginning(oneLine(input.subject), SUBJECT_LIMIT * SOURCE_FACTOR)), SUBJECT_LIMIT)}`);
  lines.push(`Date: ${input.date > 0 ? new Date(input.date).toISOString() : ""}`);
  return `${lines.join("\n")}\n\n${truncateBody(withoutSecrets(beginning(input.body, BODY_LIMIT * SOURCE_FACTOR)))}`;
}

// ---------------------------------------------------------------------------
// Secrets in the subject and the text: one-time codes, the tokens of reset and sign-in links, and strings that look
// random. They are removed here, locally and always the same way, so that they never leave this computer; what is left
// is what tells spam from mail.

/** What stands in place of a removed secret, and of a removed number. */
const REMOVED = "[removed]";
const NUMBER = "[number]";
/**
 * How much more of a text than is sent is read for secrets, because removing them makes it shorter or longer. Read up
 * to a white space, so that nothing that is a secret is cut into a shorter part that passes.
 */
const SOURCE_FACTOR = 4;

/** The first characters of a text, ending before the last white space when it is cut, so that no word is cut in half. */
function beginning(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const part = cut(text, limit);
  const space = part.search(/\s\S*$/u);
  return space > 0 ? part.slice(0, space) : part;
}

/** A link in the text: http or https, up to white space, angle brackets or quotes. */
const LINK = /\bhttps?:\/\/[^\s<>"'`\u201c\u201d\u201e\u2018\u2019\u00ab\u00bb]+/giu;
/**
 * A link stands in the text as these private characters while the text around it is looked at: HOLD, its number
 * written with the 26 characters after HOLD, and HOLD again. They are neither letters nor digits, so that a held link
 * is never taken for a word or a number. The input loses every such character first.
 */
const HOLD = 0xe000;
const HOLD_ANY = /[\ue000-\ue01a]/gu;
const HELD = /\ue000([\ue001-\ue01a]+)\ue000/gu;
/** A string that can be a token: letters, digits and -_.=+/ (also a JWT, base64 and hex). */
const TOKEN_RUN = /[A-Za-z0-9\-_.=+/]{20,}/gu;
/** A run of digits, not part of a word. */
const DIGITS = /(?<![\p{L}\p{N}])\d{4,}(?![\p{L}\p{N}])/gu;
/**
 * A word that names a code, a password or a check, in English, Polish and some other languages, in its usual forms:
 * code, passcode, PIN, OTP, token, password, verification, kod, hasło, weryfikacja, jednorazowy, autoryzacja.
 */
const CODE_WORD =
  /^(?:\p{L}*code[sn]?|\p{L}*kode[rn]?|pins?|otp|tokens?|passwor[dt]s?|kennwort|verif\p{L}*|kod|kodu|kodem|kody|kodów|kodzie|has[łl]\p{L}*|weryfik\p{L}*|jednorazow\p{L}*|autoryz\p{L}*|uwierzyteln\p{L}*|c[oó]digo|codice|contrase[ñn]a|senha)$/iu;
/** How many words may stand between a code word and the number of 4 or 5 digits it names. */
const CODE_WORD_REACH = 4;

/**
 * The subject or the text of a message without what can be a secret. Every link keeps its scheme, host and path; a
 * user name and password before its host, a path segment that looks random and everything from ? or # are removed, and
 * the marker names the host of a link that the removed part leads on to (an open redirect). A run of 6 or more digits,
 * or of 4 or 5 close to a word such as "code" or "kod", becomes [number], unless it is part of a number written with
 * separators (an amount, a date, a phone number in groups). A string of 20 or more letters, digits and -_.=+/ with a
 * letter and a digit becomes [removed]. Deterministic: the same text always gives the same result.
 */
export function withoutSecrets(text: string): string {
  const links: string[] = [];
  const held = text
    .replace(HOLD_ANY, "\uFFFD")
    .replace(LINK, (match) => {
      const [link, after] = trailing(match);
      links.push(linkWithoutSecrets(link));
      return `${String.fromCharCode(HOLD)}${heldNumber(links.length - 1)}${String.fromCharCode(HOLD)}${after}`;
    });
  const tokensOut = held.replace(TOKEN_RUN, (run) => (/[A-Za-z]/u.test(run) && /\d/u.test(run) ? REMOVED : run));
  const numbersOut = tokensOut.replace(DIGITS, (digits, offset: number, whole: string) =>
    inGroupedNumber(whole, offset, digits.length) || (digits.length < 6 && !nearCodeWord(whole, offset, digits.length)) ? digits : NUMBER,
  );
  return numbersOut.replace(HELD, (_match, index: string) => links[[...index].reduce((total, char) => total * 26 + char.charCodeAt(0) - HOLD - 1, 0)] ?? "");
}

/**
 * A link without the punctuation that ends the sentence around it, and that punctuation: a closing bracket stays when
 * the link opened it, as in an article's address. The brackets are counted once, so that a long run of them costs no
 * more than reading it.
 */
function trailing(match: string): [string, string] {
  const pairs: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };
  const count = (char: string): number => match.split(char).length - 1;
  const opened = new Map(Object.values(pairs).map((char) => [char, count(char)]));
  const closed = new Map(Object.keys(pairs).map((char) => [char, count(char)]));
  let end = match.length;
  while (end > 0) {
    const char = match[end - 1] ?? "";
    const open = pairs[char];
    if (/[.,;:!?'"*\u2026]/u.test(char)) {
      end -= 1;
    } else if (open !== undefined && (opened.get(open) ?? 0) < (closed.get(char) ?? 0)) {
      closed.set(char, (closed.get(char) ?? 0) - 1);
      end -= 1;
    } else {
      break;
    }
  }
  return [match.slice(0, end), match.slice(end)];
}

/** The number of a held link in the private characters after HOLD, see HELD. */
function heldNumber(index: number): string {
  let text = "";
  let rest = index;
  do {
    text = String.fromCharCode(HOLD + 1 + (rest % 26)) + text;
    rest = Math.floor(rest / 26);
  } while (rest > 0);
  return text;
}

/** See withoutSecrets: scheme, host and path stay, with a random-looking segment removed. */
function linkWithoutSecrets(link: string): string {
  const scheme = /^https?:\/\//iu.exec(link)?.[0] ?? "";
  const rest = link.slice(scheme.length);
  const end = rest.search(/[?#]/u);
  const before = end === -1 ? rest : rest.slice(0, end);
  const removed = end === -1 ? "" : rest.slice(end);
  const slash = before.indexOf("/");
  const authority = slash === -1 ? before : before.slice(0, slash);
  const at = authority.lastIndexOf("@");
  const host = at === -1 ? authority : `${REMOVED}@${authority.slice(at + 1)}`;
  const path = slash === -1 ? "" : before.slice(slash);
  const segments = path.split("/").map((segment) => (looksRandom(segment) ? REMOVED : /^\d{6,}$/u.test(segment) ? NUMBER : segment));
  if (removed.length <= 1) {
    return `${scheme}${host}${segments.join("/")}${removed}`;
  }
  const target = linkedHost(removed.slice(1));
  return `${scheme}${host}${segments.join("/")}${removed[0] ?? "?"}${target === null ? REMOVED : `[removed, link to ${target}]`}`;
}

/**
 * True for a path segment that looks random: 16 or more letters and digits in a row with both, 24 or more hex digits
 * (hyphens aside, as in an UUID), or 24 or more base64 characters with an upper and a lower case letter and a digit.
 * Words joined by hyphens, as in an article's address, do not.
 */
function looksRandom(segment: string): boolean {
  if ([...segment.matchAll(/[A-Za-z0-9]{16,}/gu)].some(([run]) => /[A-Za-z]/u.test(run) && /\d/u.test(run))) {
    return true;
  }
  const hex = segment.replace(/-/gu, "");
  if (hex.length >= 24 && /^[0-9A-Fa-f]+$/u.test(hex) && /\d/u.test(hex) && /[A-Fa-f]/u.test(hex)) {
    return true;
  }
  return /^[A-Za-z0-9+=_-]{24,}$/u.test(segment) && /[A-Z]/u.test(segment) && /[a-z]/u.test(segment) && /\d/u.test(segment);
}

/** The name of a host: labels of letters, digits and hyphens, the last one of two or more characters. */
const HOST_NAME = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}\p{N}-]{2,63}$/u;

/** The host a removed query or fragment leads on to: of a link in it, or of a domain it names, also when encoded. */
function linkedHost(removed: string): string | null {
  let decoded = removed.replace(/\+/gu, " ");
  for (let round = 0; round < 3 && /%[0-9A-Fa-f]{2}/u.test(decoded); round += 1) {
    decoded = decoded.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded;
      }
    });
  }
  const link = /https?:\/\/([^\s/?#&\\]+)/iu.exec(decoded)?.[1];
  if (link !== undefined) {
    const host = link.slice(link.lastIndexOf("@") + 1).replace(/:\d*$/u, "").toLowerCase();
    // Only a name a host can have is named: never other text that a message put after the scheme.
    if (host.length <= 253 && (HOST_NAME.test(host) || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host))) {
      return host;
    }
  }
  for (const [name] of decoded.matchAll(/(?<![\p{L}\p{N}@.-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?![\p{L}\p{N}-])/giu)) {
    const parsed = parse(name);
    if (parsed.isIcann === true && parsed.domain !== null) {
      return name.toLowerCase();
    }
  }
  return null;
}

/** True when the digits at `offset` are part of a number written with separators: 1.234,56, 1 250,00 or 29.11.2026. */
function inGroupedNumber(text: string, offset: number, length: number): boolean {
  const before = text.slice(Math.max(0, offset - 2), offset);
  const after = text.slice(offset + length, offset + length + 2);
  return /\d[.,]$/u.test(before) || /^[.,]\d/u.test(after);
}

/** True when a code word stands at most a few words before the digits at `offset`, or right after them, in the same sentence. */
function nearCodeWord(text: string, offset: number, length: number): boolean {
  const words = (part: string): string[] => part.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "");
  // A sentence end (".", "!" or "?" before a space or a line end, or a new line) closes the reach, so that a year in the
  // next sentence is not taken for the code of the one before.
  const sentences = (part: string): string[] => part.split(/[.!?](?:\s|$)|\n/u);
  const before = words(sentences(text.slice(Math.max(0, offset - 120), offset)).at(-1) ?? "").slice(-(CODE_WORD_REACH + 1));
  const after = words(sentences(text.slice(offset + length, offset + length + 120))[0] ?? "").slice(0, CODE_WORD_REACH);
  return [...before, ...after].some((word) => CODE_WORD.test(word));
}

/** The first 20 addresses, then "(and N more)". */
function addressLine(addresses: readonly string[]): string {
  const present = addresses.filter((address) => address !== "");
  const shown = present.slice(0, ADDRESS_LIMIT).join(", ");
  return present.length > ADDRESS_LIMIT ? `${shown} (and ${present.length - ADDRESS_LIMIT} more)` : shown;
}

/** First 20,000 characters, never ending in half of a surrogate pair. */
export function truncateBody(body: string): string {
  return cut(body, BODY_LIMIT);
}

/** The first characters of a text, never ending in half of a surrogate pair. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const part = text.slice(0, limit);
  const last = part.charCodeAt(part.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? part.slice(0, -1) : part;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/** Built-in sample spam email scored by the Test button of an access point, and after a failure of a message. */
export const SAMPLE_PAYLOAD = buildPayload({
  from: "growth@rankboost-agency.example",
  replyTo: null,
  to: ["office@example.org"],
  subject: "Quick question about your website traffic",
  date: Date.UTC(2026, 0, 15, 9, 30),
  body: [
    "Hi there,",
    "",
    "I came across your website and noticed it is not ranking on the first page of Google",
    "for your main keywords. We are an SEO and link-building agency that has helped more",
    "than 300 companies triple their organic traffic in 90 days.",
    "",
    "Can I send you a free audit and our pricing? We also offer lead generation and",
    "outsourced web development at very competitive rates.",
    "",
    "Best regards,",
    "Mike",
    "Senior Growth Consultant",
  ].join("\n"),
});

/**
 * Built-in sample email that is not spam under the default prompt: a customer asks about an order and its invoice.
 * The Test button scores it after the sample spam email, and so does the check of a service whose answers were all
 * above the cutoff for a while: a service that scores it above the cutoff too would send real mail to Spam.
 */
export const NOT_SPAM_SAMPLE_PAYLOAD = buildPayload({
  from: "anna.nowak@example.net",
  replyTo: null,
  to: ["office@example.org"],
  subject: "Invoice for my order from last week",
  date: Date.UTC(2026, 0, 15, 10, 5),
  body: [
    "Hello,",
    "",
    "last week I ordered two office chairs in your online shop and they arrived yesterday, thank you.",
    "Could you send me the invoice for this order, made out to my company? The company details are",
    "the same as on the order.",
    "",
    "Also, could you tell me whether the chairs come with a warranty, and for how long?",
    "",
    "Kind regards,",
    "Anna Nowak",
  ].join("\n"),
});
