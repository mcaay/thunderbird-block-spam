// The only text an AI access point ever receives about a message.

import { parse } from "tldts";
import { NUMBER, withoutAccounts, withoutLongNumbers } from "./longNumbers";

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
 * go without what can be a secret (see withoutSecrets): the limit is set on them as written (see beginning), and only
 * what it keeps loses its secrets, so that the room a removed secret frees is never filled with later text. A marker
 * longer than what it replaces never makes them longer than the limit either. The address lines go as they are.
 */
export function buildPayload(input: PayloadInput): string {
  const lines = [`From: ${oneLine(input.from)}`];
  if (input.replyTo !== null && input.replyTo.trim() !== "") {
    lines.push(`Reply-To: ${addressLine(oneLine(input.replyTo).split(",").map((address) => address.trim()))}`);
  }
  lines.push(`To: ${addressLine(input.to.map((address) => oneLine(address)))}`);
  lines.push(`Subject: ${cut(withoutSecrets(beginning(oneLine(input.subject), SUBJECT_LIMIT)), SUBJECT_LIMIT)}`);
  lines.push(`Date: ${input.date > 0 ? new Date(input.date).toISOString() : ""}`);
  return `${lines.join("\n")}\n\n${truncateBody(withoutSecrets(beginning(input.body, BODY_LIMIT)))}`;
}

// ---------------------------------------------------------------------------
// Secrets in the subject and the text: one-time codes, passwords after their label, the tokens of reset and sign-in
// links, and strings that look random. They are removed here, locally and always the same way, so that they never leave
// this computer; what is left is what tells spam from mail.

/** What stands in place of a removed secret. */
const REMOVED = "[removed]";

/**
 * The first characters of a text as written. When the limit falls inside a run of characters that a link, a code or a
 * token can hold (printable ASCII), that run is left out whole, so that no secret is cut into a shorter part that
 * passes; a word of other letters may be cut. A text that is one such run is cut: what is left is far longer than any
 * secret the rules look for, and they see it whole.
 */
function beginning(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const part = cut(text, limit);
  if (!/\S/u.test(text.charAt(part.length))) {
    return part;
  }
  const kept = part.replace(/[\x21-\x7e]+$/u, "");
  return kept.trim() === "" ? part : kept;
}

/**
 * A link in the text: of any scheme (https, also an app's own such as myapp://), or a host that starts with www.
 * without one, up to white space, angle brackets or quotes.
 */
const LINK = /(?:\b[a-z][a-z0-9+.-]{0,30}:\/\/|(?<![\p{L}\p{N}\p{M}@.\/\\-])www\.)[^\s<>"'`\u201c\u201d\u201e\u2018\u2019\u00ab\u00bb]+/giu;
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
/** How many words may stand between a code word and the code it names. */
const CODE_WORD_REACH = 4;
/** "is" and its words in the languages of CODE_WORD, as in "Your password is ..." or "Twoje hasło to ...". */
const COPULA = "(?:is|jest|ist|to|est|es|é)(?![\\p{L}\\p{N}])";
const COPULA_WORD = new RegExp(`^${COPULA}$`, "iu");
const COPULA_NEXT = new RegExp(`^\\s+${COPULA}`, "iu");
/** A word at the end of a text, and what stands between it and the text that follows. */
const LABEL_BEFORE = new RegExp(`([\\p{L}\\p{N}]+)(\\s*[:=]\\s*|\\s+(?:${COPULA}\\s+)?)$`, "iu");
/**
 * A password after its label: password, Passwort, Kennwort, hasło, contraseña, senha or mot de passe, then ":" or "="
 * or "is" (or one of its words in those languages), then the next 4 to 64 characters that are no white space. The short
 * labels (see SHORT_PASSWORD) have a rule of their own.
 */
const PASSWORD = new RegExp(
  `(?<![\\p{L}\\p{N}])((?:passwor[dt]s?|kennw[öo]rt(?:e[rs]?)?|has[łl]\\p{L}*|contrase[ñn]as?|senhas?|mot\\s+de\\s+passe)(?:\\s*[:=]|\\s+${COPULA}(?:\\s*[:=])?)\\s*)([^\\s\\ue000-\\ue01a]{4,64})(?![^\\s\\ue000-\\ue01a])`,
  "giu",
);
/**
 * A password after a short label (passwd, passphrase, pwd, pw, mdp, pass) and ":" or "=". "pass" is also a ticket, so
 * after it only what holds both a letter and a digit goes: "pass: Kot123", and not "Ski pass: from 20 EUR".
 */
const SHORT_PASSWORD = /(?<![\p{L}\p{N}])((?:passwd|passphrase|pwd|pw|mdp|(pass))\s{0,3}[:=]\s{0,3})([^\s\ue000-\ue01a]{4,64})(?![^\s\ue000-\ue01a])/giu;
/** Words of letters and digits joined by one hyphen or one space, set apart from addresses, hosts, paths and tokens. */
const PHRASE = /(?<![\p{L}\p{N}\p{M}_@.\/\\+=-])[A-Za-z0-9]+(?:[- ][A-Za-z0-9]+)*(?![\p{L}\p{N}\p{M}_@\/\\+=-]|\.[\p{L}\p{N}])/gu;

/**
 * The subject or the text of a message without what can be a secret. Every link keeps its scheme, host and path; a
 * user name and password before its host, a path segment that looks random, is a mail address or a code after a word such
 * as "reset", and everything from ? or # are removed, and
 * the marker names the host of a link that the removed part leads on to (an open redirect). A password after its label
 * becomes [removed]. A bank account, a card, a phone number and any other number of 9 or more digits in groups becomes
 * [number] (see longNumbers.ts), and so does a run of 6 or more digits, or of 4 or 5 close to a word such as "code" or
 * "kod", unless it is part of an amount or a date; close to such a word, so do fewer digits in groups and single digits
 * set apart, and a code of letters and digits becomes [removed] (see codesIn). A string of 20 or more letters, digits and -_.=+/ with a letter and a digit becomes
 * [removed]. Deterministic: the same text always gives the same result.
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
  // After ":" or "=" whatever follows goes; after "is" and the like an ordinary word in small letters stays, as in
  // "Your password is about to expire".
  const passwordsOut = withoutAccounts(held)
    .replace(PASSWORD, (match, label: string, token: string) => (!/[:=]/u.test(label) && /^\p{Ll}+[.,;:!?]*$/u.test(token) ? match : `${label}${REMOVED}`))
    .replace(SHORT_PASSWORD, (match, label: string, pass: string | undefined, token: string) =>
      pass !== undefined && !(/\p{L}/u.test(token) && /\d/u.test(token)) ? match : `${label}${REMOVED}`,
    );
  const tokensOut = passwordsOut.replace(TOKEN_RUN, (run) => (/[A-Za-z]/u.test(run) && /\d/u.test(run) ? REMOVED : run));
  // After the tokens, so that a number inside one never splits it into parts that pass.
  const codesOut = withoutLongNumbers(tokensOut).replace(PHRASE, (phrase, offset: number, whole: string) => codesIn(phrase, offset, whole));
  const numbersOut = codesOut.replace(DIGITS, (digits, offset: number, whole: string) =>
    inGroupedNumber(whole, offset, digits.length) || (digits.length < 6 && !nearCodeWord(whole, offset, digits.length)) ? digits : NUMBER,
  );
  return numbersOut.replace(HELD, (_match, index: string) => links[[...index].reduce((total, char) => total * 26 + char.charCodeAt(0) - HOLD - 1, 0)] ?? "");
}

interface Atom {
  text: string;
  /** Where it starts in the whole text. */
  start: number;
}

/** True for a part of a phrase that can be part of a code: digits, letters with a digit, or two or more capitals. */
function codeLike(atom: string): boolean {
  if (/^\d+$/u.test(atom)) {
    return true;
  }
  if (CODE_WORD.test(atom) || COPULA_WORD.test(atom)) {
    return false;
  }
  return /\d/u.test(atom) || (atom.length >= 2 && !/[a-z]/u.test(atom));
}

/**
 * The codes in a phrase (see PHRASE) that stand close to a code word. Parts that can be part of a code form one code
 * when a hyphen joins them, or a space joins two parts of at most 6 characters of which one holds a digit (QXZ-4ML,
 * QXZ 4ML, 483 920, 4 8 3 9 2 0). Digits in groups (6 or more in all) and 4 or more single digits set apart become
 * [number]; 4 or more letters and digits with a digit become [removed], and so do 4 or more capitals right next to
 * their label (see labelled), up to 12 when a space joins parts (a longer such run is looked at part by part). A part
 * alone that is only digits is left to DIGITS.
 */
function codesIn(phrase: string, offset: number, whole: string): string {
  let result = "";
  let done = offset;
  let run: Atom[] = [];
  const flush = (): void => {
    const first = run[0];
    const last = run.at(-1);
    if (first !== undefined && last !== undefined) {
      const end = last.start + last.text.length;
      const replaced = codeOf(run, whole);
      if (replaced !== null) {
        result += whole.slice(done, first.start) + replaced;
        done = end;
      }
    }
    run = [];
  };
  for (const match of phrase.matchAll(/[A-Za-z0-9]+/gu)) {
    const atom = { text: match[0], start: offset + match.index };
    const previous = run.at(-1);
    if (!codeLike(atom.text)) {
      flush();
      continue;
    }
    if (previous !== undefined) {
      const between = whole.slice(previous.start + previous.text.length, atom.start);
      const joined = between === "-" || (previous.text.length <= 6 && atom.text.length <= 6 && /\d/u.test(previous.text + atom.text));
      if (!joined) {
        flush();
      }
    }
    run.push(atom);
  }
  flush();
  return result + whole.slice(done, offset + phrase.length);
}

/** What a run of parts of a code becomes (see codesIn), or null when it stays. */
function codeOf(run: readonly Atom[], whole: string): string | null {
  const first = run[0];
  const last = run.at(-1);
  if (first === undefined || last === undefined) {
    return null;
  }
  const start = first.start;
  const length = last.start + last.text.length - start;
  const characters = run.reduce((total, atom) => total + atom.text.length, 0);
  if (run.every((atom) => /^\d+$/u.test(atom.text))) {
    if (run.length === 1) {
      return null;
    }
    const enough = run.every((atom) => atom.text.length === 1) ? run.length >= 4 : characters >= 6;
    return enough && !inGroupedNumber(whole, start, length) && nearCodeWord(whole, start, length) ? NUMBER : null;
  }
  if (characters > 12 && run.some((atom) => whole.charAt(atom.start - 1) === " " && atom !== first)) {
    // Too long for one code with a space in it, so possibly words: each part is looked at alone. Parts joined by
    // hyphens alone stay one code however long, as a key (ABCD-EFGH-IJKL-MNOP).
    let text = "";
    let at = start;
    for (const atom of run) {
      text += whole.slice(at, atom.start) + (codeOf([atom], whole) ?? atom.text);
      at = atom.start + atom.text.length;
    }
    return text;
  }
  if (characters < 4) {
    return null;
  }
  if (run.some((atom) => /\d/u.test(atom.text))) {
    return nearCodeWord(whole, start, length) ? REMOVED : null;
  }
  return labelled(whole, start, length) ? REMOVED : null;
}

/** The words of a text: runs of letters and digits. */
function words(part: string): string[] {
  return part.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== "");
}

/**
 * A text in sentences: a sentence ends with ".", "!" or "?" before a white space or the end, so also a line that ends
 * with one of them. A line break alone ends none, so that a label line ("Your PIN:", a heading) reaches the next line.
 */
function sentences(part: string): string[] {
  return part.split(/[.!?](?:\s|$)/u);
}

/** The words of the sentence before `offset` (up to 120 characters) and of the sentence after the `length` characters there. */
function around(text: string, offset: number, length: number): { before: string; after: string } {
  return {
    before: sentences(text.slice(Math.max(0, offset - 120), offset)).at(-1) ?? "",
    after: sentences(text.slice(offset + length, offset + length + 120))[0] ?? "",
  };
}

/**
 * True for capitals that stand right next to their label: right after a code word with ":" or "=" between them
 * ("code: QXZML"); right after it with only white space or "is" (or one of its words) between them, at the end of a
 * sentence or a line ("Your code is QXZML."); or before "is" and a code word ("QXZML is your code"). The last two only
 * in a text not written in capitals, so that a word in capitals near a code word ("VERIFY YOUR ACCOUNT") stays.
 */
function labelled(text: string, offset: number, length: number): boolean {
  const before = text.slice(Math.max(0, offset - 120), offset);
  const after = text.slice(offset + length, offset + length + 120);
  const label = LABEL_BEFORE.exec(before);
  if (label !== null && CODE_WORD.test(label[1] ?? "") && /[:=]/u.test(label[2] ?? "")) {
    return true;
  }
  const sentence = around(text, offset, length);
  if (!/\p{Ll}/u.test(sentence.before + sentence.after)) {
    return false;
  }
  if (label !== null && CODE_WORD.test(label[1] ?? "") && /^(?:[ \t]*(?:[\r\n]|$)|[.,;!?)\]])/u.test(after)) {
    return true;
  }
  return COPULA_NEXT.test(after) && words(sentence.after).slice(0, CODE_WORD_REACH + 1).some((word) => CODE_WORD.test(word));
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

/** See withoutSecrets: scheme, host and path stay, each segment of the path without what can be a secret (see segmentWithoutSecrets). */
function linkWithoutSecrets(link: string): string {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu.exec(link)?.[0] ?? "";
  const rest = link.slice(scheme.length);
  const end = rest.search(/[?#]/u);
  const before = end === -1 ? rest : rest.slice(0, end);
  const removed = end === -1 ? "" : rest.slice(end);
  const slash = before.indexOf("/");
  const authority = slash === -1 ? before : before.slice(0, slash);
  const at = authority.lastIndexOf("@");
  const host = at === -1 ? authority : `${REMOVED}@${authority.slice(at + 1)}`;
  const path = slash === -1 ? "" : before.slice(slash);
  let named = false;
  const segments = path.split("/").map((segment) => {
    const written = segmentWithoutSecrets(segment, named);
    named ||= SECRET_STEP.test(segment);
    return written;
  });
  if (removed.length <= 1) {
    return `${scheme}${host}${segments.join("/")}${removed}`;
  }
  const target = linkedHost(removed.slice(1));
  return `${scheme}${host}${segments.join("/")}${removed[0] ?? "?"}${target === null ? REMOVED : `[removed, link to ${target}]`}`;
}

/** A path segment that names a step whose next segments can hold a code: reset, verify, confirm, activate, invite, sign in, unsubscribe. */
const SECRET_STEP =
  /reset|verif|confirm|activat|passw|token|invit|magic|recover|unsub|opt-?out|sign-?in|log-?in|potwierd|aktyw|weryfik|zapros|wypis|(?<![a-z])(?:auth|otp|codes?|kod|haslo)(?![a-z])/iu;

/** A path segment without what can be a secret. `named`: a segment before it names a step such as "reset" (SECRET_STEP). */
function segmentWithoutSecrets(segment: string, named: boolean): string {
  if (looksRandom(segment) || holdsAddress(segment) || (named && looksLikeCode(segment))) {
    return REMOVED;
  }
  if ((named ? /^\d{4,}$/u : /^\d{6,}$/u).test(segment)) {
    return NUMBER;
  }
  const spaced = segment.replace(/%20/gu, " ");
  const written = withoutLongNumbers(withoutAccounts(spaced));
  return written === spaced ? segment : written.replace(/ /gu, "%20");
}

/** True for a path segment with a mail address in it, as in a link to unsubscribe: jan@example.com, jan%40example.com. */
function holdsAddress(segment: string): boolean {
  const at = /@|%40/u.exec(segment);
  if (at === null || at.index === 0) {
    return false;
  }
  const host = /^[\p{L}\p{N}.-]{1,253}/u.exec(segment.slice(at.index + at[0].length))?.[0] ?? "";
  const parsed = parse(host);
  return parsed.isIcann === true && parsed.domain !== null;
}

/**
 * True for a path segment of 6 to 64 letters, digits, hyphens and underscores that can be a code: a part of it mixes
 * letters and digits otherwise than a word with a number after it (step2, john1985), or all its letters are capitals.
 */
function looksLikeCode(segment: string): boolean {
  if (!/^[A-Za-z0-9_-]{6,64}$/u.test(segment) || !/[A-Za-z]/u.test(segment)) {
    return false;
  }
  return !/[a-z]/u.test(segment) || segment.split(/[_-]/u).some((part) => /\d/u.test(part) && /[A-Za-z]/u.test(part) && !/^[A-Z]?[a-z]+\d{1,4}$/u.test(part));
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

/**
 * True when the digits at `offset` are part of a number written with separators: 1.234,56, 1 250,00 or 29.11.2026. Six
 * or more digits are one only with decimals after them (1250000,00) or after at most three digits and a mark
 * (52.229676), and twelve or more never: two phone numbers with a comma between them, and a card before its date of
 * expiry (4111…,12/28), are no amount.
 */
function inGroupedNumber(text: string, offset: number, length: number): boolean {
  if (length >= 6) {
    return length < 12 && (/(?<!\d)\d{1,3}[.,]$/u.test(text.slice(Math.max(0, offset - 5), offset)) || /^[.,]\d{1,2}(?![\d/])/u.test(text.slice(offset + length, offset + length + 4)));
  }
  const before = text.slice(Math.max(0, offset - 2), offset);
  const after = text.slice(offset + length, offset + length + 2);
  return /\d[.,]$/u.test(before) || /^[.,]\d/u.test(after);
}

/**
 * True when a code word stands at most a few words before the characters at `offset`, or right after them, in the same
 * sentence (see sentences): a year in the next sentence is not taken for the code of the one before, while a code on the
 * line under its label is.
 */
function nearCodeWord(text: string, offset: number, length: number): boolean {
  const sentence = around(text, offset, length);
  const before = words(sentence.before).slice(-(CODE_WORD_REACH + 1));
  const after = words(sentence.after).slice(0, CODE_WORD_REACH);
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
