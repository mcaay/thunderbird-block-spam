// Long numbers written in groups: bank accounts, cards, phone numbers and other numbers of 9 or more digits. What can be
// told exactly is told exactly (the check digits of an IBAN and of a card), also across a line break; for the rest the
// groups themselves decide. Every step looks at a bounded piece around one group of digits, so that the work grows with
// the length of the text alone.

/** What stands in place of a removed number. */
export const NUMBER = "[number]";

/** The fewest digits that make a number in groups a long one. */
const LONG = 9;

/** White space a number is grouped with (a space, also no-break, narrow and thin), characters nobody sees, hyphens and dashes. */
const SPACE = "[ \\u00a0\\u202f\\u2000-\\u200a\\u3000]";
const UNSEEN = "[\\u00ad\\u200b-\\u200d\\u2060\\ufeff]";
const HYPHEN = "[-\\u2010-\\u2015\\u2212]";
const UNSEEN_ANY = new RegExp(UNSEEN, "gu");
const ONE_SPACE = new RegExp(`^${SPACE}$`, "u");
const ONE_HYPHEN = new RegExp(`^${HYPHEN}$`, "u");
const WIDE_HYPHEN = new RegExp(`^${SPACE}${HYPHEN}${SPACE}$`, "u");
/** A bracket around an area code, with what may stand on its two sides: "(22) 123", "+1 (415) 555", "+44 (0)20". */
const BRACKET = new RegExp(`^(?=.*[()])(?:${SPACE}?\\(|\\)(?:${SPACE}|${HYPHEN}|[./])?\\(?)$`, "u");
/** A line break in a number that a mail program wrapped, also in a quoted text. */
const WRAP = /^[ \t]{0,2}\r?\n[> \t]{0,6}$/u;
/** What may stand between two groups of an account with its country letters: its check digits make it certain. */
const LOOSE = new RegExp(`^(?:${SPACE}|${HYPHEN}|[\\s>]){0,8}$`, "u");
/** The longest text between two groups that is looked at. */
const BETWEEN_LIMIT = 12;

/** The length of an IBAN by its country (the registry of SWIFT). */
const IBAN_LENGTHS: ReadonlyMap<string, number> = new Map(
  (
    "AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 " +
    "HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 " +
    "RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30"
  )
    .split(" ")
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);
/** The country letters and the check digits that start an IBAN. */
const IBAN_START = new RegExp(`(?<![\\p{L}\\p{N}])([A-Z]{2})${SPACE}?(?=\\d{2})`, "giu");

/** A date with its year (also a span of days before it), a time, and a Polish postal code before its town: no part of a long number. */
const DAY = "(?:0?[1-9]|[12]\\d|3[01])";
const YEAR = "(?:19|20)\\d{2}";
const NO_NUMBER = new RegExp(
  [
    `(?<!\\d|\\d[-./])${YEAR}([-./])${DAY}\\1${DAY}(?!\\d|[-./]\\d)`,
    `(?<!\\d|\\d[-./])(?:${DAY}(?:[./]${DAY})?[-\\u2013])?${DAY}([-./])${DAY}\\2${YEAR}(?!\\d|[-./]\\d)`,
    `(?<!\\d|\\d[-./])${DAY}([./])${DAY}\\3\\d{2}(?!\\d|[-./]\\d)`,
    "(?<!\\d)\\d{1,2}:\\d{2}(?::\\d{2})?(?!\\d)",
    `(?<![\\d-])\\d{2}-\\d{3}(?=${SPACE}\\p{L})`,
  ].join("|"),
  "gu",
);
const ONLY_YEAR = new RegExp(`^${YEAR}$`, "u");

const CURRENCY =
  "(?:\\p{Sc}|(?:z[łl]|PLN|EUR|USD|GBP|CHF|CZK|SEK|NOK|DKK|HUF|RON|BGN|UAH|RUB|TRY|JPY|CNY|INR|AUD|CAD|NZD|BRL|MXN|BTC|ETH|USDT|kr|Ft|K[čc]|lei|z[łl]ot\\p{L}*|euros?|dol{1,2}ar\\p{L}*|pounds?|funt\\p{L}*)(?!\\p{L}))";
/** The amount ends here: its decimals, or its currency unless that belongs to a number after it. */
const AMOUNT_ENDS = new RegExp(`^(?:[.,]\\d{1,2}(?!\\d)|${SPACE}?${CURRENCY}(?!${SPACE}?\\d))`, "iu");
/** An amount starts here: its currency, unless that belongs to a number before it. */
const AMOUNT_STARTS = new RegExp(`(?<!\\d${SPACE}?)(?<!\\p{L})${CURRENCY}${SPACE}?$`, "iu");

type Joint = "space" | "hyphen" | "dot" | "slash" | "bracket" | "wide-hyphen" | "wrap";

interface Group {
  text: string;
  start: number;
  end: number;
  /** What joins it to the group before it, or null when something else stands between them. */
  joint: Joint | null;
  /** Part of a date, a time, a postal code, the decimals of an amount or a name such as A4: no part of a long number. */
  apart: boolean;
}

interface Span {
  start: number;
  end: number;
}

function jointOf(between: string): Joint | null {
  const seen = between.replace(UNSEEN_ANY, "");
  if (seen === "" || ONE_SPACE.test(seen)) {
    return "space";
  }
  if (ONE_HYPHEN.test(seen)) {
    return "hyphen";
  }
  if (seen === ".") {
    return "dot";
  }
  if (seen === "/") {
    return "slash";
  }
  return WIDE_HYPHEN.test(seen) ? "wide-hyphen" : BRACKET.test(seen) ? "bracket" : WRAP.test(seen) ? "wrap" : null;
}

function groupsOf(text: string): Group[] {
  const spans = [...text.matchAll(NO_NUMBER)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
  const groups: Group[] = [];
  let span = 0;
  let before = 0;
  for (const match of text.matchAll(/\d+/gu)) {
    const start = match.index;
    const end = start + match[0].length;
    while ((spans[span]?.end ?? Number.POSITIVE_INFINITY) <= start) {
      span += 1;
    }
    const lead = text.slice(Math.max(0, start - 2), start);
    const apart = (spans[span]?.start ?? Number.POSITIVE_INFINITY) < end || (match[0].length <= 2 && /(?:\d,|[\p{L}\p{M}])$/u.test(lead));
    groups.push({ text: match[0], start, end, joint: groups.length === 0 || start - before > BETWEEN_LIMIT ? null : jointOf(text.slice(before, start)), apart });
    before = end;
  }
  return groups;
}

/** The remainder by 97 of an IBAN with its first four characters moved to its end: 1 for a real one. */
function ibanRemainder(iban: string): number {
  let remainder = 0;
  for (const char of iban.slice(4) + iban.slice(0, 4)) {
    const value = Number.parseInt(char, 36);
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97;
  }
  return remainder;
}

/**
 * The text without the bank accounts written with their country letters, in one piece or in any groups, also wrapped:
 * the length of the country and the check digits make them certain, so an ordinary text does not pass for one.
 */
export function withoutAccounts(text: string): string {
  let done = 0;
  let result = "";
  for (const match of text.matchAll(IBAN_START)) {
    const country = (match[1] ?? "").toUpperCase();
    const length = IBAN_LENGTHS.get(country);
    if (length === undefined || match.index < done) {
      continue;
    }
    let iban = country;
    let at = match.index + match[0].length;
    let gap = at;
    while (iban.length < length && at < text.length) {
      const char = text[at] ?? "";
      if (/[A-Za-z0-9]/u.test(char)) {
        if (at > gap && !LOOSE.test(text.slice(gap, at).replace(UNSEEN_ANY, ""))) {
          break;
        }
        iban += char.toUpperCase();
        gap = at + 1;
      } else if (at - gap >= BETWEEN_LIMIT) {
        break;
      }
      at += 1;
    }
    if (iban.length === length && !/[\p{L}\p{N}]/u.test(text[at] ?? "") && iban.replace(/\D/gu, "").length >= 10 && ibanRemainder(iban) === 1) {
      result += text.slice(done, match.index) + NUMBER;
      done = at;
    }
  }
  return result + text.slice(done);
}

/** True for the number of a payment card: a first group its networks use, and the check digit of Luhn. */
function isCard(digits: string): boolean {
  const first = Number(digits.slice(0, 4));
  if (!/^[456]/u.test(digits) && !/^3[04-9]/u.test(digits) && !(first >= 2221 && first <= 2720)) {
    return false;
  }
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

const CARD_GROUPS: ReadonlySet<string> = new Set(["4,4,4,4", "4,4,4,4,3", "4,6,5", "4,6,4"]);

/**
 * The last group of a card or of a Polish account without its letters (26 digits) that starts with the group at
 * `first`, or null. Their check digits allow groups joined by " - " and by a line break, which no other rule takes.
 */
function exactEnd(groups: readonly Group[], first: number): number | null {
  let digits = "";
  let wraps = 0;
  const lengths: number[] = [];
  for (let index = first; index < groups.length; index += 1) {
    const group = groups[index];
    if (group === undefined) {
      return null;
    }
    if (index > first) {
      wraps += group.joint === "wrap" ? 1 : 0;
      if (group.joint === null || group.joint === "dot" || group.joint === "slash" || group.joint === "bracket" || wraps > 2) {
        return null;
      }
    }
    digits += group.text;
    lengths.push(group.text.length);
    if (digits.length > 26) {
      return null;
    }
    if (digits.length === 26) {
      return ibanRemainder(`PL${digits}`) === 1 ? index : null;
    }
    if (wraps <= 1 && CARD_GROUPS.has(lengths.join(",")) && isCard(digits)) {
      // Inside a longer number it is a part of that number, and the whole of it is replaced below.
      const before = groups[first]?.joint;
      const next = groups[index + 1];
      const inside = (before === "space" || before === "hyphen") && groups[first - 1]?.apart === false;
      if (!inside && !(next !== undefined && (next.joint === "space" || next.joint === "hyphen") && next.text.length > 2)) {
        return index;
      }
    }
  }
  return null;
}

/** True for a number with its thousands set apart: a first group of at most `lead` digits, then groups of three. */
function inThousands(run: readonly Group[], lead = 3): boolean {
  const first = run[0]?.text ?? "";
  return run.length > 1 && first.length <= lead && !first.startsWith("0") && run.slice(1).every((group) => group.text.length === 3);
}

/** True for two or more numbers in thousands next to each other (5 120 3 450), none of which starts with three digits. */
function severalAmounts(run: readonly Group[]): boolean {
  const pieces: Group[][] = [];
  for (const group of run) {
    if (group.text.length <= 2) {
      pieces.push([group]);
    } else {
      pieces.at(-1)?.push(group);
    }
  }
  return pieces.length > 1 && (run[0]?.text.length ?? 3) <= 2 && pieces.every((piece) => inThousands(piece));
}

/** True for a range of numbers in thousands: 100 000-150 000. */
function rangeOfAmounts(run: readonly Group[]): boolean {
  const pieces: Group[][] = [];
  for (const group of run) {
    if (pieces.length === 0 || group.joint === "hyphen") {
      pieces.push([group]);
    } else {
      pieces.at(-1)?.push(group);
    }
  }
  return pieces.length > 1 && pieces.every((piece) => inThousands(piece));
}

/** How a phone number says that it is one: a plus or an area code in brackets before it, or a zero it starts with. */
type Opening = "phone" | "zero" | null;

/** True when a run of groups that holds no amount, date or single digits set apart is a long number. */
function isLong(run: readonly Group[], opening: Opening): boolean {
  const lengths = run.map((group) => group.text.length);
  if (run.length < 2 || lengths.reduce((total, length) => total + length, 0) < LONG) {
    return false;
  }
  if (opening === "phone") {
    return true;
  }
  if (Math.max(...lengths.slice(0, 6)) <= 2 && lengths.every((length) => length <= 2)) {
    // A list of short numbers, unless it is a French phone number: 06 12 34 56 78.
    return opening === "zero" && run.length === 5 && lengths.every((length) => length === 2);
  }
  if (opening === "zero") {
    return true;
  }
  if (run[1]?.joint === "dot") {
    // A version or an IP address has a group of one or five digits, or four groups up to 255.
    return run.length > 2 && lengths.every((length) => length >= 2 && length <= 4) && !(run.length === 4 && run.every((group) => Number(group.text) <= 255));
  }
  // Two short groups are two numbers, a range or a postal code: 10000-20000, 90210-1234.
  return run.length > 2 || lengths.some((length) => length >= 6);
}

/** The long numbers in a run of joined groups, each from its first to its last group. */
function longNumbers(run: readonly Group[], opening: Opening, text: string): Group[][] {
  let rest = [...run];
  const last = rest.at(-1);
  const first = rest[0];
  if (first === undefined || last === undefined) {
    return [];
  }
  if (opening !== "zero" && !text.slice(first.start, last.end).includes(")")) {
    // The amount at the end or at the start is no part of a long number next to it: 61 1090 … 2874 250,00.
    if (AMOUNT_ENDS.test(text.slice(last.end, last.end + 16))) {
      let from = rest.length - 1;
      while (from > 0 && rest[from]?.text.length === 3 && (rest[from]?.joint === "space" || rest[from]?.joint === "dot") && (rest[from - 1]?.text.length ?? 4) <= 3) {
        from -= 1;
      }
      rest = rest.slice(0, from);
    } else if (opening === null && AMOUNT_STARTS.test(text.slice(Math.max(0, first.start - 14), first.start))) {
      let to = 1;
      while (to < rest.length && rest[to]?.text.length === 3 && first.text.length <= 3) {
        to += 1;
      }
      rest = rest.slice(to);
    }
  }
  if (opening !== null) {
    return isLong(rest, opening) ? [rest] : [];
  }
  const round = rest.length > 2 && rest.slice(-2).every((group) => group.text === "000");
  if (rangeOfAmounts(rest) || (rest.every((group, index) => index === 0 || group.joint !== "hyphen") && ((inThousands(rest) && (round || rest[0]?.text.length === 1)) || severalAmounts(rest)))) {
    return [];
  }
  // A single digit inside starts another number: 601 234 567 9-17.
  const pieces: Group[][] = [];
  rest.forEach((group, index) => {
    if (index === 0 || (group.text.length === 1 && index < rest.length - 1)) {
      pieces.push([group]);
    } else {
      pieces.at(-1)?.push(group);
    }
  });
  return pieces
    .map((piece) => piece.slice(Math.max(0, piece.findIndex((group) => !ONLY_YEAR.test(group.text)))))
    .filter((piece) => !piece.every((group) => ONLY_YEAR.test(group.text)) && isLong(piece, null));
}

/** The index after the last group joined to the one at `first` in a way that fits how the number starts. */
function runEnd(groups: readonly Group[], first: number, opening: Opening, taken: ReadonlySet<number>): number {
  const start = groups[first];
  const dotted = opening === null && groups[first + 1]?.joint === "dot";
  let index = first + 1;
  for (; index < groups.length; index += 1) {
    const group = groups[index];
    if (group === undefined || start === undefined || group.apart || taken.has(index)) {
      break;
    }
    const { joint } = group;
    const year = ONLY_YEAR.test(group.text);
    const fits = dotted
      ? joint === "dot"
      : joint === "space" ||
        joint === "hyphen" ||
        (joint === "dot" && opening !== null) ||
        (joint === "slash" && index === first + 1 && !year && (opening !== null || (/^\d{2,3}$/u.test(start.text) && group.text.length >= 3))) ||
        (joint === "bracket" && !year && !ONLY_YEAR.test(groups[index - 1]?.text ?? "") && (opening !== null || (index <= first + 2 && start.text.length <= 2)));
    if (!fits) {
      break;
    }
  }
  return index;
}

/**
 * The text with every long number written in groups replaced by [number]: 9 or more digits in groups joined by one
 * space (of any width), hyphen or dot (an area code also by a slash or in brackets), and a card or a Polish account also when wrapped. Dates, times, amounts (with
 * decimals, a currency, or ending in round millions), years, IP addresses, versions, postal codes, ranges and lists of
 * numbers of one or two digits stay, and so do columns set apart by more than one space, a tab or a line break.
 */
export function withoutLongNumbers(text: string): string {
  const groups = groupsOf(text);
  const spans: Span[] = [];
  const taken = new Set<number>();
  for (let index = 0; index < groups.length; index += 1) {
    const end = exactEnd(groups, index);
    const first = groups[index];
    const last = groups[end ?? -1];
    if (end !== null && end > index && first !== undefined && last !== undefined) {
      spans.push({ start: first.start, end: last.end });
      for (let inside = index; inside <= end; inside += 1) {
        taken.add(inside);
      }
      index = end;
    }
  }
  for (let index = 0; index < groups.length; ) {
    const first = groups[index];
    if (first === undefined || first.apart || taken.has(index)) {
      index += 1;
      continue;
    }
    const before = text.slice(Math.max(0, first.start - 2), first.start);
    const area = before.endsWith("(") && groups[index + 1]?.joint === "bracket" && !ONLY_YEAR.test(first.text);
    const opening: Opening = before.endsWith("+") || area ? "phone" : first.text.length > 1 && first.text.startsWith("0") ? "zero" : null;
    const end = runEnd(groups, index, opening, taken);
    for (const number of longNumbers(groups.slice(index, end), opening, text)) {
      const start = number[0]?.start ?? 0;
      const stop = number.at(-1)?.end ?? start;
      const inside = text.slice(start, stop);
      // The bracket of an area code goes with the number: (22) 123 45 67, (+48) 601 234 567.
      const opened = inside.split(")").length > inside.split("(").length ? (/\(\+?$/u.exec(text.slice(Math.max(0, start - 2), start))?.[0].length ?? 0) : 0;
      spans.push({ start: start - opened, end: stop });
    }
    index = end;
  }
  let result = "";
  let done = 0;
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    result += text.slice(done, start) + NUMBER;
    done = end;
  }
  return result + text.slice(done);
}
