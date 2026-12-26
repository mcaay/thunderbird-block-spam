import { describe, expect, it } from "vitest";
import { mentionedIn, PLACES_LIMIT, UNREADABLE_LOCAL } from "../../src/core/mentioned";

const addressesIn = (texts: string[]) => mentionedIn(texts).addresses;

describe("mentionedIn", () => {
  it.each([
    ["a header", "Jan Nowak <Jan.Nowak@Firma.pl>, ola@firma.pl; 'ewa@wp.pl'", ["jan.nowak@firma.pl", "ola@firma.pl", "ewa@wp.pl"]],
    ["a running text", "Proszę pisać na jan@firma.pl. Pozdrawiam", ["jan@firma.pl"]],
    ["a missing space after the sentence", "Mój adres to jan@firma.pl.Pozdrawiam", ["jan@firma.pl"]],
    ["a quoted reply", "> On Monday jan@firma.pl wrote:\n>> [mailto:ola@firma.pl]", ["jan@firma.pl", "ola@firma.pl"]],
    ["emphasis", "*jan@wp.pl* _ola@wp.pl_ /ewa@wp.pl/", ["jan@wp.pl", "ola@wp.pl", "ewa@wp.pl"]],
    ["a link", "https://sklep.pl/?to=jan@wp.pl&from=ola@wp.pl", ["jan@wp.pl", "ola@wp.pl"]],
    ["an encoded link", "https://a.pl/?u=https%3A%2F%2Fb.pl%2F%3Fto%3Djan%40wp%2Epl and mail%253Dola%2540wp.pl", ["jan@wp.pl", "ola@wp.pl"]],
    ["HTML", "jan&#64;wp.pl ola&#x40;wp&#46;pl ewa&commat;wp.pl", ["jan@wp.pl", "ola@wp.pl", "ewa@wp.pl"]],
    ["characters nobody sees", "j\u200ban@\u00adfir\u2060ma.pl", ["jan@firma.pl"]],
    ["other shapes of letters", "\uff4a\uff41\uff4e\uff20firma.pl", ["jan@firma.pl"]],
    ["an international domain", "jan@żółw.pl", ["jan@xn--w-uga1v8h.pl"]],
    ["spaces around the sign", "jan @ firma.pl", ["jan@firma.pl"]],
    ["a quoted local part", '"jan-nowak"@firma.pl', ["jan-nowak@firma.pl"]],
    ["signs an address may hold", "jan+sklep@wp.pl o'neil@firma.pl sales!@firma.pl", ["jan+sklep@wp.pl", "o'neil@firma.pl", "sales!@firma.pl"]],
    ["the sign in words", "jan [at] firma.pl, ola(at)firma.pl; ewa {AT} firma [dot] pl, adam [małpa] firma (kropka) pl", ["jan@firma.pl", "ola@firma.pl", "ewa@firma.pl", "adam@firma.pl"]],
    ["a comment", "jan(biuro)@firma.pl, ola (sklep) @ firma.pl, ewa@(biuro)firma.pl", ["jan@firma.pl", "ola@firma.pl", "ewa@firma.pl"]],
    ["text glued to the domain", "a@firma.plTel b@firma.pl600100200 c@firma.pl-Zapraszam d@firma.com.plZapraszam e@firma.plAy f@firma.plTel.600", ["a@firma.pl", "b@firma.pl", "c@firma.pl", "d@firma.com.pl", "e@firma.pl", "f@firma.pl"]],
    ["several words glued with dots", "jan@firma.pl.Zapraszam.do.nas", ["jan@firma.pl"]],
    ["a link of HTML with every letter encoded", '<a href="&#109;&#97;&#x69;lto:&#106;an&#64;fi&#114;ma&#46;pl">Jan</a>', ["jan@firma.pl"]],
    ["encoded words", "=?utf-8?Q?Jan_jan=40firma.pl?= <x@list.example>, =?iso-8859-2?B?b2xhQGZpcg==?= =?iso-8859-2?B?bWEucGw=?=", ["jan@firma.pl", "x@list.example", "ola@firma.pl"]],
    ["an unknown local part", '"Jan Nowak"@firma.pl', [`${UNREADABLE_LOCAL}@firma.pl`]],
    ["only a domain", "pisz do nas: @firma.pl", [`${UNREADABLE_LOCAL}@firma.pl`]],
  ])("finds the addresses in %s", (_what, text, expected) => {
    expect(addressesIn([text])).toEqual(expect.arrayContaining(expected));
  });

  it("finds none where there is none, and names each once", () => {
    expect(addressesIn(["", "50% @ home", "@jan", "jan@", "a@b"])).toEqual([]);
    expect(addressesIn(["jan@firma.com ola@firma.plus"])).toEqual(["jan@firma.com", "ola@firma.plus"]);
    expect(addressesIn(["jan@firma.pl JAN@FIRMA.PL", "<jan@firma.pl>"])).toEqual(["jan@firma.pl"]);
  });

  it("finds every address of a text that can go to an AI service, and a hostile one costs little time", () => {
    const many = Array.from({ length: 3000 }, (_, index) => `${index}@a.pl`);
    expect(addressesIn([many.join(" ")])).toEqual(many);
    const started = Date.now();
    addressesIn(["a@b.pl ".repeat(PLACES_LIMIT * 20), "@".repeat(2_000_000), "a".repeat(2_000_000), `${"x.".repeat(500_000)}@${"x.".repeat(500_000)}`]);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("is not held up by long domains, each another one", () => {
    const label = (index: number): string => `${"abcdefghij"[index % 10]}${index.toString(36)}`;
    const long = Array.from({ length: 20_000 }, (_, index) => `x@${label(index)}.${"a.".repeat(118)}${label(index)}zzzzzzzzzzzzzzzzzzzz`).join(" ");
    expect(long.length).toBeGreaterThan(4_900_000);
    const started = Date.now();
    addressesIn([long]);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("says when a text holds more places than it looks at, so that nobody hides an address behind them", () => {
    const filler = "x@a.pl ".repeat(PLACES_LIMIT);
    expect(mentionedIn([filler])).toEqual({ addresses: ["x@a.pl"] });
    expect(mentionedIn([`${filler} jan@client.example`, "ola@b.pl"])).toEqual({ addresses: ["x@a.pl", "ola@b.pl"], partly: true });
  });
});
