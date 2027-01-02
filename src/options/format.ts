// Formatting shared by the settings page and the popup. No DOM, no Thunderbird API.

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The day of a moment as ISO 8601 writes it, "2026-11-21", in local time. Decided by the owner on 2026-11-28: dates
 * are always written this way, whatever the language of Thunderbird or of the system.
 */
function isoDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The time of day on a 24-hour clock, "20:35", as ISO 8601 writes it. */
function clock(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A moment as short as it can be said: the time for today ("20:35"), the date for any other day ("2026-11-20"). */
export function formatShortTime(time: number, now: number): string {
  const date = new Date(time);
  return sameDay(date, new Date(now)) ? clock(date) : isoDay(date);
}

/**
 * A moment in two parts: the date, when it is not today, and the time of day. The log shows the date above
 * the time, so that the column is as wide as the longer of the two, not as their sum.
 */
export function logTimeParts(time: number, now: number): { date: string | null; clock: string } {
  const date = new Date(time);
  return { date: sameDay(date, new Date(now)) ? null : isoDay(date), clock: clock(date) };
}

/** The same in one line: "20:35" for today, "2026-11-20 20:35" for another day. */
export function formatLogTime(time: number, now: number): string {
  const parts = logTimeParts(time, now);
  return parts.date === null ? parts.clock : `${parts.date} ${parts.clock}`;
}

/** The complete date and time, "2026-11-20 20:35:07", for tooltips. */
export function formatFullTime(time: number): string {
  const date = new Date(time);
  return `${isoDay(date)} ${clock(date)}:${pad(date.getSeconds())}`;
}

/** The same with the zone of this computer, "2026-11-20 20:35:07 UTC+01:00", for a reader who is somewhere else. */
export function formatZonedTime(time: number): string {
  const offset = -new Date(time).getTimezoneOffset();
  const minutes = Math.abs(offset);
  return `${formatFullTime(time)} UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

export function formatDate(time: number): string {
  return isoDay(new Date(time));
}

/** A score with two decimals, written the way the given language writes numbers: 0.97, or 0,97 in Polish. */
export function formatScore(score: number | null, locale = "en"): string {
  return score === null ? "" : score.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * The parts of an address or a domain between which a line may break: after the "@"
 * and before every dot. Joined again they give the value.
 */
export function breakableParts(value: string): string[] {
  return value.split(/(?<=@)|(?=\.)/).filter((part) => part !== "");
}

/** Something that reads like an email address or like a domain: name@host.tld, host.tld. */
const ADDRESS_LIKE = /[^\s@,;:()<>"\u201e\u201d\u201c]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}|(?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+\p{L}{2,}/gu;

/** A piece of a text: an address or a domain with the punctuation that closes the sentence or the bracket right after it, or other text. */
interface TextPiece {
  text: string;
  address: boolean;
  /** For an address: what follows it without a space (".", ",", ")."), which has to stay on its line. Otherwise empty. */
  tail: string;
}

/**
 * A text taken apart into what reads like an address or a domain and everything else,
 * in order. Joined again, with the tails, the pieces give the text.
 */
export function addressPieces(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  let last = 0;
  for (const match of text.matchAll(ADDRESS_LIKE)) {
    if (match.index > last) {
      pieces.push({ text: text.slice(last, match.index), address: false, tail: "" });
    }
    const end = match.index + match[0].length;
    const tail = /^[.,;:!?)\u201d\u2019"]+/.exec(text.slice(end))?.[0] ?? "";
    pieces.push({ text: match[0], address: true, tail });
    last = end + tail.length;
  }
  if (last < text.length) {
    pieces.push({ text: text.slice(last), address: false, tail: "" });
  }
  return pieces;
}

const MAC_MODIFIERS: Record<string, string> = { MacCtrl: "⌃", Alt: "⌥", Shift: "⇧", Ctrl: "⌘", Command: "⌘" };
/** The order Apple writes modifiers in. */
const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];
const KEY_NAMES: Record<string, string> = { Comma: ",", Period: ".", Up: "↑", Down: "↓", Left: "←", Right: "→" };

/**
 * A shortcut as Thunderbird reports it ("Alt+Shift+B") the way the platform writes
 * it: with the modifier glyphs on macOS ("⌥⇧B"), unchanged elsewhere.
 */
export function formatShortcut(shortcut: string, mac: boolean): string {
  if (!mac) {
    return shortcut;
  }
  const modifiers: string[] = [];
  let key = "";
  for (const part of shortcut.split("+").map((item) => item.trim())) {
    const glyph = MAC_MODIFIERS[part];
    if (glyph === undefined) {
      key = KEY_NAMES[part] ?? part;
    } else {
      modifiers.push(glyph);
    }
  }
  modifiers.sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
  return `${modifiers.join("")}${key}`;
}

/**
 * The first few of a list of names, for a line that names them, and how many more there are. A name that is listed
 * twice (the same entry for two accounts) is said once.
 */
export function firstFew(values: readonly string[], limit = 10): { shown: string[]; more: number } {
  const distinct = [...new Set(values)];
  return { shown: distinct.slice(0, limit), more: Math.max(0, distinct.length - limit) };
}

/** The detail of a list decision in the log, "value [scope]", taken apart. Null for any other detail. */
export function parseEntryDetail(detail: string): { value: string; scope: string } | null {
  const match = /^(\S+) \[([^[\]]+)\]$/.exec(detail);
  return match === null ? null : { value: match[1] as string, scope: match[2] as string };
}

/** Whether a text contains every word of a search, in any order and any case. */
export function matchesSearch(needle: string, ...haystacks: string[]): boolean {
  const text = haystacks.join("\n").toLowerCase();
  return needle
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
    .every((word) => text.includes(word));
}
