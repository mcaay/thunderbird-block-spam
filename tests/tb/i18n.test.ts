import { afterEach, describe, expect, it, vi } from "vitest";

/** Loads the i18n helpers against a locale file with the given language and messages. */
async function withLocale(code: string, messages: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubGlobal("browser", {
    i18n: {
      getMessage: (name: string, substitutions: string[] = []) =>
        (name === "localeCode" ? code : (messages[name] ?? "")).replace(/\$(\d)/g, (_match, index: string) => substitutions[Number(index) - 1] ?? ""),
    },
  });
  return import("../../src/tb/i18n");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("plural forms", () => {
  it("uses one and many in English", async () => {
    const { pluralForm } = await withLocale("en");
    expect([0, 1, 2, 5, 21].map(pluralForm)).toEqual(["many", "one", "many", "many", "many"]);
  });

  it("uses all three forms in Polish", async () => {
    const { pluralForm } = await withLocale("pl");
    expect([1, 2, 3, 4, 5, 11, 12, 14, 21, 22, 25, 102, 112].map(pluralForm)).toEqual([
      "one",
      "few",
      "few",
      "few",
      "many",
      "many",
      "many",
      "many",
      "many",
      "few",
      "many",
      "few",
      "many",
    ]);
  });

  it("follows the language of the strings, not the language of Thunderbird, and falls back to English", async () => {
    // A locale file without a usable language code: the English forms apply.
    const { pluralForm } = await withLocale("");
    expect([1, 2].map(pluralForm)).toEqual(["one", "many"]);
  });

  it("reads the message of the form, with the count as the first substitution", async () => {
    const { tn } = await withLocale("pl", {
      entries_one: "$1 wpis",
      entries_few: "$1 wpisy",
      entries_many: "$1 wpisów na liście $2",
    });
    expect(tn("entries", 1)).toBe("1 wpis");
    expect(tn("entries", 3)).toBe("3 wpisy");
    expect(tn("entries", 5, "białej")).toBe("5 wpisów na liście białej");
  });
});

describe("numbers in messages", () => {
  it("are written the way the language of the strings writes them", async () => {
    const english = await withLocale("en", { read: "Messages read: $1 of $2." });
    expect(english.t("read", 12000, "many")).toBe("Messages read: 12,000 of many.");
    const polish = await withLocale("pl", { read: "Przeczytane wiadomości: $1." });
    // Polish groups thousands with a no-break space, from five digits on.
    expect(polish.t("read", 12000).replace(/\s/g, " ")).toBe("Przeczytane wiadomości: 12 000.");
    expect(polish.t("read", 4000)).toBe("Przeczytane wiadomości: 4000.");
  });
});

describe("one-letter words in Polish", () => {
  it("are tied to the word after them, so that a line never ends with one", async () => {
    const { t } = await withLocale("pl", {
      lead: "Nigdy nie rusza poczty od osób, a o wszystkich pozostałych może zapytać AI w razie potrzeby.",
      start: "W przypadku firmy cała domena (z adresem lub bez).",
      keys: "Klawisze $1 w oknach poczty i w kartach.",
    });
    // The last word of a long sentence is tied to the one before it as well, in every language.
    expect(t("lead")).toBe("Nigdy nie rusza poczty od osób, a\u00a0o\u00a0wszystkich pozostałych może zapytać AI w\u00a0razie\u00a0potrzeby.");
    expect(t("start")).toBe("W\u00a0przypadku firmy cała domena (z\u00a0adresem lub bez).");
    // A letter before a comma is not followed by a space and stays as it is. The name of a key is tied like a word, which does no harm.
    expect(t("keys", "B, W")).toBe("Klawisze B, W\u00a0w\u00a0oknach poczty i\u00a0w\u00a0kartach.");
  });

  it("are left alone in English", async () => {
    const { t } = await withLocale("en", { text: "This is a test of a message." });
    expect(t("text")).toBe("This is a test of a message.");
  });
});

describe("messages", () => {
  it("returns the key when a message is missing, and builds code keys without hyphens", async () => {
    const { t, tCode } = await withLocale("en", { outcome_no_verdict: "No verdict" });
    expect(t("missingKey")).toBe("missingKey");
    expect(tCode("outcome", "no-verdict")).toBe("No verdict");
  });
});

describe("the last word of a sentence", () => {
  it("stays with the word before it, so that no line holds a single short word", async () => {
    const { t } = await withLocale("en", {
      hint: "Both dates are optional. An empty field sets no limit on that side.",
      short: "Scan sent mail",
      leads: "Only stored settings are wrong. You can set each of them back to its default on its own, and everything else stays as it is:",
      ends: "Mail without an AI verdict goes to a screening folder, but these accounts have none: $1",
    });
    expect(t("hint")).toBe("Both dates are optional. An empty field sets no limit on that\u00a0side.");
    // A sentence that leads into what follows ends with a colon: its last word is tied as well.
    expect(t("leads")).toBe("Only stored settings are wrong. You can set each of them back to its default on its own, and everything else stays as it\u00a0is:");
    // Labels and buttons are short and are left alone.
    expect(t("short")).toBe("Scan sent mail");
    // A text that ends with an address is left alone: an address breaks by its own rule.
    expect(t("ends", "anna@biuro-rachunek.test")).toBe("Mail without an AI verdict goes to a screening folder, but these accounts have none: anna@biuro-rachunek.test");
  });
});

/** Loads the i18n helpers in an English Thunderbird whose add-on files are the given locale files. */
async function withFiles(files: Record<string, Record<string, { message: string }>>) {
  vi.resetModules();
  const english: Record<string, string> = { localeCode: "en", greeting: "Hello $1", tbAccountSettings: "Account Settings" };
  vi.stubGlobal("browser", {
    i18n: {
      getMessage: (name: string, substitutions: string[] = []) =>
        (english[name] ?? "").replace(/\$(\d)/g, (_match, index: string) => substitutions[Number(index) - 1] ?? ""),
    },
    runtime: { getURL: (path: string) => `moz-extension://test/${path}` },
  });
  vi.stubGlobal("fetch", async (url: string) => {
    const file = files[url];
    if (file === undefined) {
      throw new Error(`no file ${url}`);
    }
    return { json: async () => file };
  });
  return import("../../src/tb/i18n");
}

describe("a language chosen in the settings", () => {
  const polish = { localeCode: { message: "pl" }, greeting: { message: "Cześć $1" } };

  it("shows the add-on's own strings of that language, counts in it, and follows Thunderbird again on auto", async () => {
    const i18n = await withFiles({ "moz-extension://test/_locales/pl/messages.json": polish });
    expect(i18n.t("greeting", "Ania")).toBe("Hello Ania");
    await i18n.useLanguage("pl");
    expect(i18n.t("greeting", "Ania")).toBe("Cześć Ania");
    expect(i18n.stringsLocale()).toBe("pl");
    expect(i18n.pluralForm(2)).toBe("few");
    // What "Same as Thunderbird" would show is still known.
    expect(i18n.thunderbirdStringsLocale()).toBe("en");
    await i18n.useLanguage("auto");
    expect(i18n.t("greeting", "Ania")).toBe("Hello Ania");
    expect(i18n.stringsLocale()).toBe("en");
    expect(i18n.pluralForm(2)).toBe("many");
  });

  it("quotes Thunderbird's own labels in Thunderbird's language, whatever language the add-on speaks", async () => {
    const i18n = await withFiles({
      "moz-extension://test/_locales/pl/messages.json": { ...polish, howTo: { message: "Otwórz „{tbAccountSettings}”" } },
    });
    await i18n.useLanguage("pl");
    expect(i18n.t("howTo")).toBe("Otwórz „Account Settings”");
  });

  it("never reads a substituted value as a label of Thunderbird", async () => {
    const i18n = await withFiles({
      "moz-extension://test/_locales/pl/messages.json": { ...polish, blocked: { message: "Zablokowano $1 w „{tbAccountSettings}”" } },
    });
    expect(i18n.t("greeting", "{tbAccountSettings}@evil.example")).toBe("Hello {tbAccountSettings}@evil.example");
    await i18n.useLanguage("pl");
    // Polish ties short words and the last one with a no-break space, which does not matter here.
    expect(i18n.t("blocked", "{tbAccountSettings}@evil.example").replace(/\u00a0/g, " ")).toBe("Zablokowano {tbAccountSettings}@evil.example w „Account Settings”");
    expect(i18n.t("greeting", "$2 \u00011\u0001")).toBe("Cześć $2 \u00011\u0001");
  });

  it("keeps Thunderbird's language when the file of the chosen one cannot be read", async () => {
    const i18n = await withFiles({});
    await i18n.useLanguage("pl");
    expect(i18n.t("greeting", "Ania")).toBe("Hello Ania");
    expect(i18n.stringsLocale()).toBe("en");
  });
});

describe("values from mail or a server inside a sentence", () => {
  it("are isolated, so that a direction override in them never reorders the words that follow", async () => {
    const { isolated, t, ISOLATE_START, ISOLATE_END } = await withLocale("en", { logSentTo: "Sent to $1." });
    const override = "Evil‮amoc.elpmaxe";
    expect(isolated(override)).toBe(`${ISOLATE_START}${override}${ISOLATE_END}`);
    expect(t("logSentTo", ["A", override].map(isolated).join(", "))).toBe(`Sent to ${ISOLATE_START}A${ISOLATE_END}, ${ISOLATE_START}${override}${ISOLATE_END}.`);
    // A value cannot end the isolation early, or open one that swallows the rest of the sentence.
    expect(isolated(`a⁩b⁨c`)).toBe(`${ISOLATE_START}abc${ISOLATE_END}`);
  });
});
