import { describe, expect, it } from "vitest";
import { mentionedIn, PLACES_LIMIT, TEXT_LIMIT, UNREADABLE_LOCAL } from "../../src/core/mentioned";

const addressesIn = async (texts: string[]) => (await mentionedIn(texts)).addresses;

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
    ["a link with an international domain", "https://a.pl/?to=jan%40%C5%BC%C3%B3%C5%82w.pl&x=%25C5%25BC ola%2540%25C5%25BC%25C3%25B3%25C5%2582w.pl %B3", ["jan@xn--w-uga1v8h.pl", "ola@xn--w-uga1v8h.pl"]],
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
  ])("finds the addresses in %s", async (_what, text, expected) => {
    expect(await addressesIn([text])).toEqual(expect.arrayContaining(expected));
  });

  it("finds none where there is none, and names each once", async () => {
    expect(await addressesIn(["", "50% @ home", "@jan", "jan@", "a@b"])).toEqual([]);
    expect(await addressesIn(["jan@firma.com ola@firma.plus"])).toEqual(["jan@firma.com", "ola@firma.plus"]);
    expect(await addressesIn(["jan@firma.pl JAN@FIRMA.PL", "<jan@firma.pl>"])).toEqual(["jan@firma.pl"]);
  });

  it("finds every address of a text that can go to an AI service", async () => {
    const many = Array.from({ length: 3000 }, (_, index) => `${index}@a.pl`);
    expect(await mentionedIn([many.join(" ")])).toEqual({ addresses: many });
  });

  /** How many of the texts were read before the search ended. */
  const readOf = async (texts: string[]): Promise<{ read: number; found: Awaited<ReturnType<typeof mentionedIn>> }> => {
    let read = 0;
    const found = await mentionedIn(
      (function* () {
        for (const text of texts) {
          read += 1;
          yield text;
        }
      })(),
    );
    return { read, found };
  };

  it("stops at the limit for the whole message and says so, so that nobody hides an address behind the others", async () => {
    const half = "x@a.pl ".repeat(PLACES_LIMIT / 2);
    expect(await readOf([half, half])).toEqual({ read: 2, found: { addresses: ["x@a.pl"] } });
    expect(await readOf([half, half, "jan@client.example", "ola@b.pl"])).toEqual({ read: 3, found: { addresses: ["x@a.pl"], partly: true } });
  });

  it("counts every reading of an address, encoded words, and the characters", async () => {
    // Each can be read as firma.com.pl.Zapraszam, firma.com.pl and more.
    const readings = Array.from({ length: PLACES_LIMIT / 2 }, (_, index) => `x@a${index}.com.pl.Zapraszam`).join(" ");
    const several = await readOf([readings, "ola@b.pl"]);
    expect(several).toMatchObject({ read: 1, found: { partly: true } });
    expect(several.found.addresses.length).toBeLessThan(PLACES_LIMIT * 1.01);
    expect(await readOf(["=?a?q?b?= ".repeat(PLACES_LIMIT + 1), "ola@b.pl"])).toEqual({ read: 1, found: { addresses: [], partly: true } });
    expect(await readOf(["a".repeat(TEXT_LIMIT), "ola@b.pl"])).toEqual({ read: 2, found: { addresses: [], partly: true } });
  });

  it("is not held up by a hostile text", async () => {
    const label = (index: number): string => `${"abcdefghij"[index % 10]}${index.toString(36)}`;
    // Long domains, each another one, and shapes that a search could go through again and again. Without the care taken
    // each takes minutes: the limit is wide, since a busy computer is slow.
    const long = Array.from({ length: 20_000 }, (_, index) => `x@${label(index)}.${"a.".repeat(118)}${label(index)}zzzzzzzzzzzzzzzzzzzz`).join(" ");
    for (const text of [long, "@".repeat(2_000_000), "a".repeat(2_000_000), `${"x.".repeat(500_000)}@${"x.".repeat(500_000)}`]) {
      await mentionedIn([text]);
    }
  }, 30_000);
});
