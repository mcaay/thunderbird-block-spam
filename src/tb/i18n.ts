// All user-visible strings live in _locales. This is the only way to read them.

/** Languages that do not leave a one-letter word (in Polish: a, i, o, u, w, z) at the end of a line. */
const TIES_SHORT_WORDS = new Set(["pl", "cs", "sk"]);

/** Ties every one-letter word to the word after it with a no-break space, so that a line never ends with it. */
function tieShortWords(message: string): string {
  return message.replace(/(?<=^|[\s(„"])([aiouwzAIOUWZ]) (?=\S)/g, "$1\u00a0");
}

/**
 * Ties the last word of a sentence to the word before it with a no-break space, so that the last line of a
 * paragraph never holds a single short word, whatever the width of the window. Short texts (labels, buttons)
 * and texts that end with something other than a word (an address, a number in brackets) are left as they are.
 */
function tieLastWord(message: string): string {
  return message.length < 60 ? message : message.replace(/ (?=[\p{L}\p{N}\u2019'-]{1,12}[\u201d")\]]?[.!?:\u2026]?$)/u, "\u00a0");
}

/**
 * The messages of a language the user chose over Thunderbird's, read from the add-on's own locale files. Null while
 * the strings follow Thunderbird: then Thunderbird's own lookup is used.
 */
let catalog: ReadonlyMap<string, string> | null = null;

/**
 * Shows the strings in the chosen language: Thunderbird's ("auto") or one of the add-on's ("en", "pl"). Pages call
 * it before they draw anything, the background page when it starts and when the setting changes. A language whose
 * file cannot be read leaves Thunderbird's in place.
 */
export async function useLanguage(choice: "auto" | "en" | "pl"): Promise<void> {
  let next: Map<string, string> | null = null;
  if (choice !== "auto") {
    try {
      const response = await fetch(browser.runtime.getURL(`_locales/${choice}/messages.json`));
      const data = (await response.json()) as Record<string, { message?: unknown }>;
      next = new Map();
      for (const [key, value] of Object.entries(data)) {
        if (typeof value.message === "string") {
          next.set(key, value.message);
        }
      }
    } catch {
      next = null;
    }
  }
  catalog = next;
  stringsLocaleCode = null;
  pluralRules = null;
}

/**
 * The message as the locale file has it, with $1, $2... replaced, the way Thunderbird's own lookup does it. The labels
 * of Thunderbird are put into the template first, while each substitution is held by a slot, so that a value (a
 * sender's address, a subject) is never read as a label.
 */
function lookup(key: string, substitutions: string[] = []): string {
  const slots = substitutions.map((_value, index) => `\u0001${index + 1}\u0001`);
  const template =
    catalog === null
      ? browser.i18n.getMessage(key, slots)
      : (catalog.get(key) ?? "").replace(/\$(\d)/g, (_match, index: string) => slots[Number(index) - 1] ?? "");
  return template
    .replace(THUNDERBIRD_LABEL, (_match, name: string) => browser.i18n.getMessage(name) || name)
    .replace(SLOT, (_match, index: string) => substitutions[Number(index) - 1] ?? "");
}

/** Where a substitution goes, see lookup. No message and no label holds the control character. */
const SLOT = /\u0001(\d)\u0001/g;

/**
 * A label of Thunderbird's own windows inside a message, such as {tbSpamSettings}. It is written in Thunderbird's
 * language, not in the one chosen for the add-on, so that it can be found where the message says it is.
 */
const THUNDERBIRD_LABEL = /\{(tb[A-Za-z]+)\}/g;

/** The language Block Spam shows when it follows Thunderbird: the one of Thunderbird, or English when there is no translation for it. */
export function thunderbirdStringsLocale(): string {
  const code = browser.i18n.getMessage("localeCode");
  return /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(code) ? code : "en";
}

/**
 * Returns the localized message, with $1, $2... replaced by the substitutions.
 * Numbers are written the way the language of the strings writes them: 12,000 in
 * English, 12 000 in Polish.
 */
export function t(key: string, ...substitutions: (string | number)[]): string {
  if (key === "localeCode") {
    // The language of the strings itself: read as it is, everything below depends on it.
    return lookup(key);
  }
  const locale = stringsLocale();
  const message = lookup(
    key,
    substitutions.map((value) => (typeof value === "number" ? value.toLocaleString(locale) : value)),
  );
  if (message === "") {
    return key;
  }
  return tieLastWord(TIES_SHORT_WORDS.has(locale) ? tieShortWords(message) : message);
}

/** The marks of `isolated`: FIRST STRONG ISOLATE and POP DIRECTIONAL ISOLATE. */
export const ISOLATE_START = "⁨";
export const ISOLATE_END = "⁩";

/**
 * A value that came from mail or a server (a subject, a name, a folder, what a server said), for a sentence: isolated
 * between Unicode's isolate marks, so that a direction mark or override inside it never reorders the words that follow.
 * The pages draw such a value as a `<bdi>` without the marks (see `addressed` in options/dom); plain text, such as a
 * notification or a tooltip, keeps the marks, which do the same there.
 */
export function isolated(value: string): string {
  return `${ISOLATE_START}${value.replace(/[⁨⁩]/g, "")}${ISOLATE_END}`;
}

/**
 * The message for a code such as a log reason or an access point type. Message
 * names may not contain hyphens, so "no-verdict" under "outcome" reads "outcome_no_verdict".
 */
export function tCode(prefix: string, code: string, ...substitutions: (string | number)[]): string {
  return t(`${prefix}_${code.replace(/[^A-Za-z0-9]/g, "_")}`, ...substitutions);
}

type PluralForm = "one" | "few" | "many";

/**
 * The language of the strings in use. The locale file names its own language in
 * "localeCode". It can differ from the language of Thunderbird: a Thunderbird in a
 * language without a translation shows the English strings, and then counts and
 * numbers have to be written the English way as well.
 */
export function stringsLocale(): string {
  if (stringsLocaleCode === null) {
    const code = t("localeCode");
    stringsLocaleCode = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(code) ? code : "en";
  }
  return stringsLocaleCode;
}

let stringsLocaleCode: string | null = null;

let pluralRules: Intl.PluralRules | null = null;

/** The plural form of a count in the language of the strings. English uses "one" and "many", Polish all three. */
export function pluralForm(count: number): PluralForm {
  pluralRules ??= new Intl.PluralRules(stringsLocale());
  const category = pluralRules.select(count);
  return category === "one" ? "one" : category === "few" ? "few" : "many";
}

/**
 * The message for a count: "<key>_one", "<key>_few" or "<key>_many", with the count
 * as $1 and the other substitutions after it.
 */
export function tn(key: string, count: number, ...substitutions: (string | number)[]): string {
  return t(`${key}_${pluralForm(count)}`, count, ...substitutions);
}

/**
 * Fills in the static text of a page: elements with data-i18n get their text,
 * data-i18n-placeholder, data-i18n-title and data-i18n-aria-label set the matching
 * attributes. The document is marked with the language of the strings.
 */
export function localizePage(root: ParentNode = document): void {
  if (root === document) {
    document.documentElement.lang = stringsLocale();
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n-aria-label]")) {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel ?? ""));
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
    element.textContent = t(element.dataset.i18n ?? "");
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n-placeholder]")) {
    element.setAttribute("placeholder", t(element.dataset.i18nPlaceholder ?? ""));
  }
  for (const element of root.querySelectorAll<HTMLElement>("[data-i18n-title]")) {
    element.setAttribute("title", t(element.dataset.i18nTitle ?? ""));
  }
}
