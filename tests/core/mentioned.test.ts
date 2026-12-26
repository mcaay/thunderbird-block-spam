import { describe, expect, it } from "vitest";
import { addressesIn, PLACES_LIMIT } from "../../src/core/mentioned";

describe("addressesIn", () => {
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
  ])("finds the addresses in %s", (_what, text, expected) => {
    expect(addressesIn([text])).toEqual(expect.arrayContaining(expected));
  });

  it("finds none where there is none, and names each once", () => {
    expect(addressesIn(["", "50% @ home", "@jan", "jan@", "a@b"])).toEqual([]);
    expect(addressesIn(["jan@firma.pl JAN@FIRMA.PL", "<jan@firma.pl>"])).toEqual(["jan@firma.pl"]);
  });

  it("finds every address of a text that can go to an AI service, and a hostile one costs little time", () => {
    const many = Array.from({ length: 3000 }, (_, index) => `${index}@a.pl`);
    expect(addressesIn([many.join(" ")])).toEqual(many);
    const started = Date.now();
    addressesIn(["a@b.pl ".repeat(PLACES_LIMIT * 20), "@".repeat(2_000_000), "a".repeat(2_000_000), `${"x.".repeat(500_000)}@${"x.".repeat(500_000)}`]);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
