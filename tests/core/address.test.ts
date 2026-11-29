import { describe, expect, it } from "vitest";
import {
  addressLike,
  buildPublicDomains,
  domainToAscii,
  isPublic,
  MAX_ADDRESS_LENGTH,
  normalizeAddress,
  normalizeDomain,
  parseSender,
  registrableDomain,
  smartTarget,
} from "../../src/core/address";
import { BUNDLED_PUBLIC_DOMAINS } from "../../src/data/publicDomains";

const APPENDIX_A =
  "gmail.com, googlemail.com, outlook.com, hotmail.com, live.com, msn.com, yahoo.com, ymail.com, icloud.com, me.com, mac.com, aol.com, proton.me, protonmail.com, pm.me, gmx.com, gmx.net, gmx.de, web.de, mail.com, zoho.com, yandex.com, yandex.ru, mail.ru, fastmail.com, tuta.com, tutanota.com, hey.com, wp.pl, o2.pl, onet.pl, onet.eu, op.pl, poczta.onet.pl, vp.pl, interia.pl, interia.eu, poczta.fm, gazeta.pl, tlen.pl, go2.pl, int.pl".split(
    ", ",
  );

/**
 * Providers the seed of the list lacks, and alias services: every address there stands for another person, so a
 * verdict on one of them must never list or trust the whole domain. Kept here so that none of them goes missing.
 */
const PROVIDERS_AND_ALIASES = [
  // Providers.
  "mailbox.org",
  "tuta.io",
  "tutamail.com",
  "tutanota.de",
  "keemail.me",
  "zohomail.eu",
  "gmx.fr",
  "gmx.es",
  "gmx.co.uk",
  "gmx.us",
  "startmail.com",
  "disroot.org",
  "riseup.net",
  "sfr.fr",
  "aol.de",
  "aol.fr",
  "aol.co.uk",
  "daum.net",
  "atlas.cz",
  "volny.cz",
  "azet.sk",
  // Alias services.
  "mozmail.com",
  "relay.firefox.com",
  "simplelogin.com",
  "simplelogin.fr",
  "aleeas.com",
  "slmail.me",
  "anonaddy.me",
  "anonaddy.com",
  "addy.io",
  "passmail.net",
  "privaterelay.appleid.com",
  "duck.com",
];

const publicDomains = buildPublicDomains(BUNDLED_PUBLIC_DOMAINS, [], []);

describe("normalizeAddress", () => {
  it("trims and lowercases", () => {
    expect(normalizeAddress("  John.Doe@Example.COM ")).toBe("john.doe@example.com");
  });

  it("converts the domain to punycode", () => {
    expect(normalizeAddress("jan@żółw.pl")).toBe("jan@xn--w-uga1v8h.pl");
    expect(normalizeAddress("user@пример.рф")).toBe("user@xn--e1afmkfd.xn--p1ai");
  });

  it("keeps an existing punycode domain", () => {
    expect(normalizeAddress("jan@xn--w-uga1v8h.pl")).toBe("jan@xn--w-uga1v8h.pl");
  });

  it("uses the last @ as the separator", () => {
    expect(normalizeAddress('"odd@local"@example.com')).toBe('"odd@local"@example.com');
  });

  it("removes one trailing dot of the domain", () => {
    expect(normalizeAddress("a@example.com.")).toBe("a@example.com");
  });

  it("rejects what is not an address", () => {
    for (const bad of ["", "plain", "@example.com", "user@", "a b@example.com", "user@exa mple.com", "user@host:25", "user@-bad-.com", "user@a..b"]) {
      expect(normalizeAddress(bad), bad).toBeNull();
    }
  });

  it("accepts address literals", () => {
    expect(normalizeAddress("root@[192.168.1.10]")).toBe("root@[192.168.1.10]");
  });
});

describe("domainToAscii and normalizeDomain", () => {
  it("normalizes domains typed by the user", () => {
    expect(normalizeDomain(" Example.COM ")).toBe("example.com");
    expect(normalizeDomain("@example.com")).toBe("example.com");
    expect(normalizeDomain("żółw.pl")).toBe("xn--w-uga1v8h.pl");
  });

  it("rejects invalid domains", () => {
    expect(normalizeDomain("")).toBeNull();
    expect(normalizeDomain("exa mple.com")).toBeNull();
    expect(normalizeDomain("http://example.com")).toBeNull();
    expect(domainToAscii("a/b")).toBeNull();
  });

  it("does not turn numeric labels into IP addresses", () => {
    expect(domainToAscii("1234")).toBe("1234");
    expect(domainToAscii("123.com")).toBe("123.com");
  });
});

describe("registrableDomain", () => {
  it("uses the Public Suffix List", () => {
    expect(registrableDomain("mail.sales.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("example.com")).toBe("example.com");
    expect(registrableDomain("a.b.example.com.pl")).toBe("example.com.pl");
  });

  it("treats private suffixes as suffixes", () => {
    expect(registrableDomain("someone.github.io")).toBe("someone.github.io");
  });

  it("handles internationalized suffixes in punycode", () => {
    expect(registrableDomain("mail.example.xn--p1ai")).toBe("example.xn--p1ai");
  });

  it("uses hosts without a registrable domain as they are", () => {
    expect(registrableDomain("localhost")).toBe("localhost");
    expect(registrableDomain("192.168.1.1")).toBe("192.168.1.1");
    expect(registrableDomain("[192.168.1.1]")).toBe("[192.168.1.1]");
  });
});

describe("public domains", () => {
  it("contains at least the providers of appendix A", () => {
    const bundled = new Set(BUNDLED_PUBLIC_DOMAINS);
    expect(APPENDIX_A.filter((domain) => !bundled.has(domain))).toEqual([]);
  });

  it("contains the providers the seed lacks and the alias services, so that one alias is never its whole service", () => {
    const bundled = new Set(BUNDLED_PUBLIC_DOMAINS);
    expect(PROVIDERS_AND_ALIASES.filter((domain) => !bundled.has(domain))).toEqual([]);
    // An alias on a host of its own service, or on the subdomain a service gives each user, is handled by address.
    for (const raw of ["x1y2@privaterelay.appleid.com", "shop.abc@mozmail.com", "news@someone.anonaddy.com", "a.b@aleeas.com"]) {
      const sender = parseSender(raw);
      expect(sender && smartTarget(sender, publicDomains), raw).toEqual({ kind: "address", value: raw });
    }
  });

  it("holds only normalized, unique domains", () => {
    expect(new Set(BUNDLED_PUBLIC_DOMAINS).size).toBe(BUNDLED_PUBLIC_DOMAINS.length);
    expect(BUNDLED_PUBLIC_DOMAINS.filter((domain) => normalizeDomain(domain) !== domain)).toEqual([]);
  });

  it("applies the user's additions and removals", () => {
    const set = buildPublicDomains(["gmail.com", "wp.pl"], ["myisp.example"], ["wp.pl"]);
    expect([...set].sort()).toEqual(["gmail.com", "myisp.example"]);
  });

  it("is public when the host or the registrable domain is on the list", () => {
    const viaHost = parseSender("a@poczta.onet.pl");
    const viaDomain = parseSender("a@sub.gmail.com");
    const custom = parseSender("a@mail.betis.eu");
    expect(viaHost && isPublic(viaHost, publicDomains)).toBe(true);
    expect(viaDomain && isPublic(viaDomain, publicDomains)).toBe(true);
    expect(custom && isPublic(custom, publicDomains)).toBe(false);
  });
});

describe("parseSender", () => {
  it("refuses addresses longer than RFC 5321 allows, while stored entries keep loading", () => {
    const longest = `${"a".repeat(MAX_ADDRESS_LENGTH - "@example.com".length)}@example.com`;
    expect(parseSender(longest)?.address).toHaveLength(MAX_ADDRESS_LENGTH);
    expect(parseSender(`a${longest}`)).toBeNull();
    expect(parseSender(`x${"@a".repeat(9995)}`)).toBeNull();
    expect(normalizeAddress(`a${longest}`)).toBe(`a${longest}`);
  });

  it("refuses a local part with a control or format character, which shows as another address, while stored entries keep loading", () => {
    for (const hidden of ["\u200b", "\u202e", "\u2066", "\u00ad", "\u0007", "\u0085"]) {
      expect(parseSender(`ceo${hidden}@bank.example`), JSON.stringify(hidden)).toBeNull();
      expect(normalizeAddress(`ceo${hidden}@bank.example`), JSON.stringify(hidden)).toBe(`ceo${hidden}@bank.example`);
    }
    // A byte order mark counts as whitespace, which no address holds.
    expect(parseSender("ceo\ufeff@bank.example")).toBeNull();
    expect(parseSender("Zażółć.Gęślą@bank.example")?.address).toBe("zażółć.gęślą@bank.example");
  });
});

describe("smartTarget", () => {
  it("is the address for a public domain", () => {
    const sender = parseSender("Jan.Kowalski@gmail.com");
    expect(sender && smartTarget(sender, publicDomains)).toEqual({ kind: "address", value: "jan.kowalski@gmail.com" });
  });

  it("is the registrable domain for a custom domain", () => {
    const sender = parseSender("jan@mail.sales.example.co.uk");
    expect(sender && smartTarget(sender, publicDomains)).toEqual({ kind: "domain", value: "example.co.uk" });
  });

  it("is the address on a platform that many unrelated senders share", () => {
    // One verdict on one newsletter must not block or trust every newsletter of the platform.
    for (const address of ["some.newsletter@substack.com", "other@mail.beehiiv.com", "anna@firma.onmicrosoft.com"]) {
      const sender = parseSender(address);
      expect(sender && smartTarget(sender, publicDomains)).toEqual({ kind: "address", value: address });
    }
  });

  it("follows the edited list without touching entries", () => {
    const sender = parseSender("jan@example.com");
    const edited = buildPublicDomains(BUNDLED_PUBLIC_DOMAINS, ["example.com"], ["gmail.com"]);
    const gmail = parseSender("x@gmail.com");
    expect(sender && smartTarget(sender, edited).kind).toBe("address");
    expect(gmail && smartTarget(gmail, edited)).toEqual({ kind: "domain", value: "gmail.com" });
  });
});

describe("addressLike", () => {
  it("finds an address in a value that could not be parsed, and never the value itself", () => {
    expect(addressLike("Jan Kowalski <Jan@Example.COM>")).toBe("jan@example.com");
    expect(addressLike("broken jan@example.com, x")).toBe("jan@example.com");
    expect(addressLike("Jan Kowalski")).toBeNull();
  });

  it("finds an address that hides a control or format character by what it shows, for the lists alone", () => {
    expect(addressLike("Bank <ce\u200bo\u202e@bank.example>")).toBe("ceo@bank.example");
    expect(addressLike("spam\u2060@blocked.example")).toBe("spam@blocked.example");
    // Whitespace still separates.
    expect(addressLike("a\tb@example.com")).toBe("b@example.com");
  });

  it("keeps a quoted local part with whitespace at its own domain, and never takes an address from a quoted name", () => {
    // Thunderbird gives a local part with characters it could not decode in a header as a quoted one with a space.
    expect(addressLike('"x "@Blocked.example')).toBe('"x"@blocked.example');
    expect(addressLike('Sales <"ad ofni"@blocked.example>')).toBe('"adofni"@blocked.example');
    expect(parseSender(addressLike('"x y"@blocked.example') ?? "")?.domain).toBe("blocked.example");
    // An address written inside the quotes, or inside a quoted name, is not the sender's.
    expect(addressLike('"me@client.example x"@blocked.example')).toBe('"me@client.examplex"@blocked.example');
    expect(addressLike('"me@client.example" <x y@blocked.example>')).toBe("y@blocked.example");
    expect(addressLike('"<me@client.example>" <x y@blocked.example>')).toBe("y@blocked.example");
    expect(addressLike('Name "a"@client.example <x y@blocked.example>')).toBe("y@blocked.example");
  });

  it("searches only the first 998 characters, so a long value without an @ costs no time", () => {
    const started = performance.now();
    expect(addressLike("a".repeat(200000))).toBeNull();
    expect(addressLike(`${"b".repeat(200000)}x@example.com`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
