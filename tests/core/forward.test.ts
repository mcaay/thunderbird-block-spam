import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/core/settings";
import { KEY_SETTINGS } from "../../src/core/keys";
import { AppState } from "../../src/core/state";
import { MemoryStore } from "../helpers/fakes";
import { bareSubject, DEFAULT_FORWARD_LABELS, extractForwardedAddresses, FORWARD_LINE_LIMIT, forwardedAddresses, isForwardWrapper, resolveEffectiveSender } from "../../src/core/forward";

/** The address that names the original sender on the labelled line of the forwarded-header block, or null. */
const extractForwardedFrom = (body: string, labels: readonly string[]): string | null => extractForwardedAddresses(body, labels)[0] ?? null;
import type { ForwardSources } from "../../src/core/forward";
import { fakeParseAddresses } from "../helpers/fakes";

const FORWARDERS = new Set(["office@partner.example"]);

interface Parts {
  headers?: Record<string, string[]>;
  attached?: string | null;
  body?: string;
  html?: string;
  failHeaders?: boolean;
  failBody?: boolean;
  failAttachment?: boolean;
  /** The mailboxes Thunderbird's parser gives for a value, in place of the fake parser. */
  parse?: (raw: string) => string[];
}

function sources(parts: Parts = {}): ForwardSources & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    parseAddresses: async (raw: string) => (parts.parse ?? fakeParseAddresses)(raw),
    headers: async () => {
      calls.push("headers");
      if (parts.failHeaders) {
        throw new Error("offline");
      }
      return parts.headers ?? {};
    },
    attachedMessageFrom: async () => {
      calls.push("attachment");
      if (parts.failAttachment) {
        throw new Error("offline");
      }
      return parts.attached ?? null;
    },
    bodyTexts: async () => {
      calls.push("body");
      if (parts.failBody) {
        throw new Error("offline");
      }
      return { plain: parts.body ?? "", html: parts.html ?? null };
    },
  };
}

function resolve(from: string, parts: Parts = {}, labels: readonly string[] = DEFAULT_FORWARD_LABELS) {
  const source = sources(parts);
  return resolveEffectiveSender(from, FORWARDERS, labels, source).then((result) => ({ result, calls: source.calls }));
}

describe("effective sender", () => {
  it("is the From address for ordinary mail, without reading anything else", async () => {
    const { result, calls } = await resolve("John Doe <John@Example.com>");
    expect(result).toEqual({
      sender: { address: "john@example.com", host: "example.com", domain: "example.com" },
      forwarder: null,
      source: "from",
    });
    expect(calls).toEqual([]);
  });

  it("never takes one of the user's own addresses for the sender next to other authors, in whatever order", async () => {
    const own = new Set(["me@mycompany.example", "me@gmail.com"]);
    const from = (raw: string) => resolveEffectiveSender(raw, FORWARDERS, DEFAULT_FORWARD_LABELS, sources({}), own);
    for (const raw of ["me@mycompany.example, cold@outreach.example", "cold@outreach.example, me@mycompany.example", "me@gmail.com, me@mycompany.example, cold@outreach.example"]) {
      const result = await from(raw);
      expect(result.sender?.address).toBe("cold@outreach.example");
      // Every author stays with the result: a From of several authors lists nobody.
      expect(result.authors?.map((author) => author.address).sort()).toEqual(raw.split(", ").sort());
    }
    // A From of the user's own addresses alone is the user's, and so is one address alone.
    expect((await from("me@mycompany.example, me@gmail.com")).sender?.address).toBe("me@mycompany.example");
    expect((await from("me@gmail.com")).sender?.address).toBe("me@gmail.com");
    // The first author that is not the user's own may be a forwarding mailbox: the forward is resolved as always.
    const forwarded = await resolveEffectiveSender("me@mycompany.example, office@partner.example", FORWARDERS, DEFAULT_FORWARD_LABELS, sources({ headers: { "x-original-from": ["cold@outreach.example"] } }), own);
    expect(forwarded).toMatchObject({ sender: { address: "cold@outreach.example" }, forwarder: "office@partner.example" });
    // So is the source that names the original sender of a wrapped forward.
    const original = await resolveEffectiveSender("office@partner.example", FORWARDERS, DEFAULT_FORWARD_LABELS, sources({ headers: { "x-original-from": ["me@mycompany.example, cold@outreach.example"] } }), own);
    expect(original).toMatchObject({ sender: { address: "cold@outreach.example" }, forwarder: "office@partner.example" });
    expect(original.originalAuthors?.map((author) => author.address)).toEqual(["cold@outreach.example", "me@mycompany.example"]);
    const mine = await resolveEffectiveSender("office@partner.example", FORWARDERS, DEFAULT_FORWARD_LABELS, sources({ headers: { "x-original-from": ["me@mycompany.example"] } }), own);
    expect(mine.sender?.address).toBe("me@mycompany.example");
    // Without the user's addresses, the first author is the sender, as before.
    expect((await resolve("me@mycompany.example, cold@outreach.example")).result.sender?.address).toBe("me@mycompany.example");
  });

  it("is unknown when From cannot be parsed", async () => {
    expect((await resolve("undisclosed")).result).toEqual({ sender: null, forwarder: null, source: "from" });
  });

  it("uses X-Original-From for a forwarding mailbox, and keeps a different X-Original-Sender as an original author", async () => {
    const { result, calls } = await resolve("Office <office@partner.example>", {
      headers: { "x-original-from": ["Spammer <cold@outreach.example>"], "x-original-sender": ["other@x.example"] },
    });
    expect(result.sender?.address).toBe("cold@outreach.example");
    expect(result.forwarder).toBe("office@partner.example");
    expect(result.source).toBe("x-original-from");
    expect(result.originalAuthors?.map((author) => author.address)).toEqual(["cold@outreach.example", "other@x.example"]);
    expect(calls).toEqual(["headers"]);
    // The same sender in both headers is one author.
    const same = await resolve("office@partner.example", { headers: { "x-original-from": ["cold@outreach.example"], "x-original-sender": ["Cold <COLD@outreach.example>"] } });
    expect(same.result).toEqual({ sender: { address: "cold@outreach.example", host: "outreach.example", domain: "outreach.example" }, forwarder: "office@partner.example", source: "x-original-from" });
  });

  it("looks up the address in a mailbox of a source that is no address, as for a From, and marks it as recovered", async () => {
    // The parser gives a mailbox that is no address: the address in it is still looked up.
    const odd = await resolve("office@partner.example", { headers: { "x-original-from": ["Anna anna@customer.example"] }, parse: (raw) => [raw] });
    expect(odd.result).toMatchObject({ sender: { address: "anna@customer.example" }, forwarder: "office@partner.example", source: "x-original-from", recovered: true });
    // The parser finds no mailbox in the value at all: the address in the value is looked up.
    const none = await resolve("office@partner.example", { headers: { "x-original-sender": ["Anna <anna@customer.example>"] }, parse: (raw) => (raw.includes("Anna") ? [] : fakeParseAddresses(raw)) });
    expect(none.result).toMatchObject({ sender: { address: "anna@customer.example" }, source: "x-original-sender", recovered: true });
    const attached = await resolve("office@partner.example", { attached: "Anna <anna@customer.example>", parse: (raw) => (raw.includes("Anna") ? [] : fakeParseAddresses(raw)) });
    expect(attached.result).toMatchObject({ sender: { address: "anna@customer.example" }, source: "attachment", recovered: true });
    // A mailbox that is an address is not recovered.
    expect((await resolve("office@partner.example", { headers: { "x-original-from": ["anna@customer.example"] } })).result).not.toHaveProperty("recovered");
  });

  it("falls back to X-Original-Sender", async () => {
    const { result } = await resolve("office@partner.example", {
      headers: { "x-original-sender": ["cold@outreach.example"] },
    });
    expect(result).toMatchObject({ source: "x-original-sender", forwarder: "office@partner.example" });
    expect(result.sender?.address).toBe("cold@outreach.example");
  });

  it("uses the first labelled line of the body", async () => {
    const body = ["Hello,", "", "-----Original Message-----", "From: Cold Sender <cold@outreach.example>", "Sent: Monday", "From: second@later.example"].join("\n");
    const { result, calls } = await resolve("office@partner.example", { body });
    expect(result).toMatchObject({ source: "body", forwarder: "office@partner.example" });
    expect(result.sender?.address).toBe("cold@outreach.example");
    expect(calls).toEqual(["headers", "body"]);
  });

  it("prefers the forwarder's body line over an attached message from a trusted address", async () => {
    // An inline forward carries the original's attachments, which the original sender controls.
    const { result, calls } = await resolve("office@partner.example", {
      body: "From: Cold Sender <cold@outreach.example>\nSubject: Offer\n\nSee the attached letter from your CEO.",
      attached: "CEO <ceo@mycompany.example>",
    });
    expect(result).toMatchObject({ source: "body", forwarder: "office@partner.example" });
    expect(result.sender?.address).toBe("cold@outreach.example");
    expect(calls).toEqual(["headers", "body"]);
  });

  it("uses the From of the first attached message when the body names no sender", async () => {
    const { result, calls } = await resolve("office@partner.example", {
      attached: "Cold Sender <cold@outreach.example>",
      body: "Forwarded as an attachment.",
    });
    expect(result).toMatchObject({ source: "attachment" });
    expect(result.sender?.address).toBe("cold@outreach.example");
    expect(calls).toEqual(["headers", "body", "attachment"]);
  });

  it("treats the sender as unknown when nothing is found", async () => {
    const { result } = await resolve("office@partner.example", { body: "No forwarded header here." });
    expect(result).toEqual({ sender: null, forwarder: "office@partner.example", source: "none" });
  });

  it("never returns a forwarding mailbox as the effective sender", async () => {
    const { result } = await resolve("office@partner.example", {
      headers: { "x-original-from": ["office@partner.example"] },
      attached: "Office <office@partner.example>",
      body: "From: office@partner.example",
    });
    expect(result).toEqual({ sender: null, forwarder: "office@partner.example", source: "none" });
  });

  it("is not known now when a source cannot be read, which is not a source that is absent", async () => {
    for (const failure of [{ failHeaders: true }, { failBody: true }, { failAttachment: true }]) {
      const { result } = await resolve("office@partner.example", { ...failure, attached: "cold@outreach.example" });
      expect(result).toEqual({ sender: null, forwarder: "office@partner.example", source: "unreadable" });
    }
  });

  it("is the first mailbox of From that is an address, and names every author when there are several", async () => {
    const { result } = await resolve("x", { parse: () => ["undisclosed-recipients", "Anna@Customer.example", "jan@other.example", "anna@customer.example"] });
    expect(result.sender?.address).toBe("anna@customer.example");
    expect(result.authors?.map((author) => author.address)).toEqual(["anna@customer.example", "jan@other.example"]);
    expect(result.recovered).toBeUndefined();
  });

  it("looks up an address found in a From that has no mailbox with an address, and says so", async () => {
    const { result } = await resolve("Jan <jan@customer.example> (broken", { parse: () => ["Jan"] });
    expect(result).toMatchObject({ sender: { address: "jan@customer.example" }, forwarder: null, source: "from", recovered: true });
  });

  it("recovers each mailbox of From that is no address by the address in it, in either order, next to the others", async () => {
    const hidden = "anna​@customer.example";
    const second = (await resolve("x", { parse: () => ["cold@outreach.example", hidden] })).result;
    expect(second.sender?.address).toBe("cold@outreach.example");
    expect(second.recovered).toBeUndefined();
    expect(second.authors?.map((author) => author.address)).toEqual(["cold@outreach.example", "anna@customer.example"]);
    const first = (await resolve("x", { parse: () => [hidden, "cold@outreach.example"] })).result;
    expect(first).toMatchObject({ sender: { address: "anna@customer.example" }, source: "from", recovered: true });
    expect(first.authors?.map((author) => author.address)).toEqual(["anna@customer.example", "cold@outreach.example"]);
    // A mailbox with no address in it at all is left out, as before.
    expect((await resolve("x", { parse: () => ["undisclosed-recipients", hidden] })).result).toMatchObject({ sender: { address: "anna@customer.example" }, recovered: true });
  });

  it("keeps every mailbox of the source that names the original sender, the forwarding mailboxes left out", async () => {
    const two = "Cold <cold@outreach.example>, office@partner.example, Anna <anna@customer.example>";
    for (const parts of [{ headers: { "x-original-from": [two] } }, { body: `From: ${two}\nSubject: Offer` }, { attached: two }]) {
      const { result } = await resolve("office@partner.example", parts);
      expect(result.sender?.address).toBe("cold@outreach.example");
      expect(result.originalAuthors?.map((author) => author.address)).toEqual(["cold@outreach.example", "anna@customer.example"]);
    }
    const { result: one } = await resolve("office@partner.example", { headers: { "x-original-from": ["cold@outreach.example"] } });
    expect(one.originalAuthors).toBeUndefined();
    // Another forwarding mailbox is never the sender, but it is one of the authors: only this message's own is left out.
    const other = "team@partner.example, Cold <cold@outreach.example>, office@partner.example";
    const chained = await resolveEffectiveSender("office@partner.example", new Set(["office@partner.example", "team@partner.example"]), DEFAULT_FORWARD_LABELS, sources({ headers: { "x-original-from": [other] } }));
    expect(chained.sender?.address).toBe("cold@outreach.example");
    expect(chained.originalAuthors?.map((author) => author.address)).toEqual(["cold@outreach.example", "team@partner.example"]);
    // A long From costs no time: every author is checked once.
    const many = Array.from({ length: 20000 }, (_, index) => `a${index}@d${index % 50}.example`);
    const started = performance.now();
    const { result: long } = await resolve("x", { parse: () => many });
    expect(long.authors).toHaveLength(20000);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("matches the forwarding mailbox case-insensitively", async () => {
    const { result } = await resolve("OFFICE@Partner.Example", { headers: { "x-original-from": ["a@b.example"] } });
    expect(result.forwarder).toBe("office@partner.example");
  });
});

describe("an attached-forward wrapper", () => {
  it("has the attached message as its only attachment, with the subject of that message", () => {
    expect(bareSubject("FW: Re[2]: Offer")).toBe("offer");
    expect(bareSubject("PD: Odp: Faktura")).toBe("faktura");
    const started = performance.now();
    expect(bareSubject("re:".repeat(100000))).toBe("re");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(isForwardWrapper("FW: Offer", [{ message: true, subject: "Offer" }])).toBe(true);
    expect(isForwardWrapper("Offer", [{ message: true, subject: "Offer" }])).toBe(true);
    // An inline forward carries along what the original sender attached.
    expect(isForwardWrapper("Fwd: Look at this", [{ message: true, subject: "Invoice" }])).toBe(false);
    expect(isForwardWrapper("FW: Offer", [{ message: true, subject: "Offer" }, { message: false, subject: "" }])).toBe(false);
    expect(isForwardWrapper("FW: Offer", [{ message: false, subject: "" }])).toBe(false);
    expect(isForwardWrapper("FW: Offer", [])).toBe(false);
  });
});

describe("extractForwardedFrom", () => {
  const labels = DEFAULT_FORWARD_LABELS;

  it("reads the address after each default label", () => {
    expect(extractForwardedFrom("From: John Doe <john@example.com>", labels)).toBe("john@example.com");
    expect(extractForwardedFrom("Od: Jan Kowalski <jan@firma.example>", labels)).toBe("jan@firma.example");
    expect(extractForwardedFrom("Nadawca: jan@firma.example", labels)).toBe("jan@firma.example");
  });

  it("never reads an address inside quotes on the labelled line, and keeps a quoted local part with its host", () => {
    const line = (from: string): string[] => extractForwardedAddresses(`From: ${from}\nSubject: Hi\n\nText`, DEFAULT_FORWARD_LABELS);
    // A quoted local part belongs to the host after it: kept as written, to be recovered at that host.
    expect(line('"<anna@client.example>"@evil.example')).toEqual(['"<anna@client.example>"@evil.example']);
    expect(line('"x y"@blocked.example')).toEqual(['"x y"@blocked.example']);
    expect(line("<anna@client.example>@evil.example")).toEqual(["<anna@client.example>@evil.example"]);
    // A quoted name is no part of the address.
    expect(line('"Anna <anna@client.example>" <cold@outreach.example>')).toEqual(["cold@outreach.example"]);
    expect(line('"Anna Kowalska" <anna@customer.example>')).toEqual(["anna@customer.example"]);
    expect(line('A <a@x.example>, "B" <b@y.example>')).toEqual(["a@x.example", "b@y.example"]);
    // A name that is the address, with nothing outside the quotes, is read as written.
    expect(line('"anna@customer.example"')).toEqual(["anna@customer.example"]);
  });

  it("is case-insensitive and tolerates emphasis marks, but never reads quoted text", () => {
    expect(extractForwardedFrom("> from: a@b.example", labels)).toBeNull();
    expect(extractForwardedFrom("*From:* John <a@b.example>", labels)).toBe("a@b.example");
    expect(extractForwardedFrom("**Od**: Jan <a@b.example>", labels)).toBe("a@b.example");
    expect(extractForwardedFrom("   FROM : a@b.example", labels)).toBe("a@b.example");
  });

  it("understands the Outlook mailto form", () => {
    expect(extractForwardedFrom("From: John Doe [mailto:John@Example.com]", labels)).toBe("john@example.com");
    expect(extractForwardedFrom("From: John <mailto:john@example.com>", labels)).toBe("john@example.com");
  });

  it("considers only the first labelled line", () => {
    expect(extractForwardedFrom("From: John Doe\nFrom: real@example.com", labels)).toBeNull();
  });

  it("ignores lines where the label is only a prefix of a word", () => {
    expect(extractForwardedFrom("Fromage: a@b.example\nOdpowiedz: c@d.example", labels)).toBeNull();
    expect(extractForwardedFrom("Text before From: a@b.example", labels)).toBeNull();
  });

  it("supports extended labels", () => {
    expect(extractForwardedFrom("Saatja: Mari <mari@firma.example>", [...labels, "Saatja:"])).toBe("mari@firma.example");
    expect(extractForwardedFrom("Saatja: Mari <mari@firma.example>", labels)).toBeNull();
    expect(extractForwardedFrom("De : jean@exemple.example", ["De"])).toBe("jean@exemple.example");
  });

  it("gives settings that hold the earlier default labels the labels of more languages", async () => {
    const store = new MemoryStore();
    await AppState.load({ [KEY_SETTINGS]: { ...defaultSettings(1), forwardLabels: ["From:", "Od:", "Nadawca:"] } }, store, [], 1);
    expect((store.data[KEY_SETTINGS] as { forwardLabels: string[] }).forwardLabels).toEqual([...DEFAULT_FORWARD_LABELS]);
    const own = await AppState.load({ [KEY_SETTINGS]: { ...defaultSettings(1), forwardLabels: ["From:", "Von:"] } }, new MemoryStore(), [], 1);
    expect(own.settings.forwardLabels).toEqual(["From:", "Von:"]);
  });

  it("knows the label of the sender in the languages mail programs write it", () => {
    for (const label of ["Von:", "De:", "Da:", "Van:", "Från:", "Fra:", "Lähettäjä:", "Feladó:", "От:", "Від:", "Kimden:", "Expéditeur:"]) {
      expect(extractForwardedFrom(`${label} Name <name@firma.example>`, labels)).toBe("name@firma.example");
    }
  });

  it("reads a label line only in the block at the top or right after the first forward marker, never in prose", () => {
    const prose = "Hi, have a look at this.\nFrom: boss@client.example said this was fine.";
    expect(extractForwardedFrom(prose, labels)).toBeNull();
    const markers = [
      "---------- Forwarded message ---------",
      "-------- Original Message --------",
      "-----Ursprüngliche Nachricht-----",
      "---------- Wiadomość przekazana dalej ---------",
      "________________________________",
      "Begin forwarded message:",
      "Początek przekazanej wiadomości:",
    ];
    for (const marker of markers) {
      expect(extractForwardedFrom(`See below.\n\n${marker}\nFrom: Cold <cold@outreach.example>\nSubject: Offer`, labels)).toBe("cold@outreach.example");
    }
    // A marker in the forwarder's prose is no marker, and a block after a later marker is never read.
    expect(extractForwardedFrom("FYI -- see below -- thanks\nFrom: boss@client.example", labels)).toBeNull();
    const later = "---------- Forwarded message ---------\nGesendet: Montag\nBetreff: Angebot\n\nText\n---------- Forwarded message ---------\nFrom: boss@client.example";
    expect(extractForwardedFrom(later, labels)).toBeNull();
  });

  it("returns null without labels or for an empty body", () => {
    expect(extractForwardedFrom("From: a@b.example", [])).toBeNull();
    expect(extractForwardedFrom("", labels)).toBeNull();
  });

  it("searches only the first 998 characters of a labelled line, so one long line stays fast", () => {
    const padded = `From: ${" ".repeat(FORWARD_LINE_LIMIT)}cold@outreach.example`;
    expect(extractForwardedFrom(padded, DEFAULT_FORWARD_LABELS)).toBeNull();
    expect(extractForwardedFrom(`From: ${" ".repeat(900)}cold@outreach.example`, DEFAULT_FORWARD_LABELS)).toBe("cold@outreach.example");
    const started = performance.now();
    for (const filler of ["a", ".", "<a", "[mailto:a"]) {
      expect(extractForwardedFrom(`From: ${filler.repeat(19990 / filler.length)}`, DEFAULT_FORWARD_LABELS)).toBeNull();
    }
    // Each of these lines took about 190 ms before lines were cut.
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("handles Windows line endings", () => {
    expect(extractForwardedFrom("Hi\r\n---------- Forwarded message ---------\r\nFrom: a@b.example\r\nTo: me", labels)).toBe("a@b.example");
    expect(extractForwardedFrom("From: a@b.example\r\nTo: me", labels)).toBe("a@b.example");
  });
});

describe("the original sender in the two versions of a forward", () => {
  const ANNA = "anna@customer.example";
  const block = (from: string): string => `---------- Forwarded message ---------\nFrom: ${from}\nDate: today\n\nText`;
  const named = (plain: string | null, html: string | null) => forwardedAddresses({ plain, html }, DEFAULT_FORWARD_LABELS);

  it.each([
    ["the only version is the plain one", block(ANNA), null, [ANNA]],
    ["the only version is the formatted one", null, block(ANNA), [ANNA]],
    ["the plain version says only that it is not shown", "This message is in HTML.", block(ANNA), [ANNA]],
    ["both name the same", block(ANNA), block(`Anna <${ANNA}>`), [ANNA]],
    // Apple Mail puts the block in a cited block, and the conversion quotes it.
    ["the formatted one quotes its block", block(ANNA), `See below.\n\nBegin forwarded message:\n\n> From: Anna <${ANNA}>\n> Subject: Order`, [ANNA]],
    // Outlook draws a line above the block that is no text.
    ["the formatted one has no line above its block", `See below.\n\n________________________________\nFrom: Anna <${ANNA}>\nSent: today`, `See below.\n\n${"-".repeat(72)}\n*From:* Anna <${ANNA}>\n*Sent:* today`, [ANNA]],
    ["the other authors of either stay", block(`${ANNA}, bob@partner.example`), block(`${ANNA}, cold@outreach.example`), [ANNA, "cold@outreach.example", "bob@partner.example"]],
    ["they name different ones", block(ANNA), block("cold@outreach.example"), null],
    ["the formatted one names nobody", block(ANNA), "We sell SEO.", null],
    ["the formatted one names another one first, in quoted text too", block(ANNA), `Hi\n> From: cold@outreach.example\n> From: ${ANNA}`, null],
    ["neither names one", "Hello", "Hello", []],
  ])("%s", (_, plain, html, expected) => {
    expect(named(plain, html)).toEqual(expected);
  });

  it("is nobody when they do not agree, whatever an attached message says", async () => {
    const { result, calls } = await resolve("office@partner.example", { body: block(ANNA), html: block("cold@outreach.example"), attached: ANNA });
    expect(result).toEqual({ sender: null, forwarder: "office@partner.example", source: "none" });
    expect(calls).toEqual(["headers", "body"]);
  });
});
