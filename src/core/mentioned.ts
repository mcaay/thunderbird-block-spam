// The addresses that stand in a message, for the question to the other add-ons whether one of them is excluded from AI
// (see docs/together.md). It finds rather too many than too few: an address found wrongly costs nothing unless it is on
// a list of exclusions, one that is missed would let such mail go.

import { parse } from "tldts";
import { normalizeAddress } from "./address";

/**
 * How many places with an "@" are looked at in one text, from its beginning: more than the text that goes to an AI
 * service can hold (20,000 characters, see BODY_LIMIT), so that every address in it is found.
 */
export const PLACES_LIMIT = 10_000;
/** RFC 5321 allows a local part of 64 characters and a domain of 255. */
const LOCAL_REACH = 128;
const DOMAIN_REACH = 256;

/** What can stand right before an "@": everything but white space, brackets, quotes and what separates addresses. */
const LOCAL = /[^\s<>()[\]{},;:"\u201c\u201d\u201e\u00ab\u00bb]+$/u;
/** The same without the marks of a link or of written emphasis: ?to=jan@, *jan@, _jan@. */
const PLAIN_LOCAL = /[\p{L}\p{N}](?:[\p{L}\p{N}.%+'-]|_(?=[\p{L}\p{N}]))*$/u;
const QUOTED_LOCAL = /"((?:[^"\\\r\n]|\\.){1,64})"$/u;
const DOMAIN = /^@\s{0,2}((?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]{0,62}[\p{L}\p{N}_])?\.)+[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)/u;

/** Characters that are not seen, which a sender can put inside an address. */
const UNSEEN = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufe00-\ufe0f\ufeff]/gu;

/** A text with every address written plainly: what a link (also one inside another) or HTML encodes, and other shapes of letters. */
function plainly(text: string): string {
  return text
    .normalize("NFKC")
    .replace(UNSEEN, "")
    .replace(/%(?:25)*([0-9a-f]{2})/giu, (_match, code: string) => {
      const char = String.fromCharCode(Number.parseInt(code, 16));
      return /[\w.+@-]/u.test(char) ? char : " ";
    })
    .replace(/&(?:#0*64|#x0*40|commat);/giu, "@")
    .replace(/&(?:#0*46|#x0*2e|period);/giu, ".");
}

/** A domain, and without the word that follows it when a space is missing after the end of a sentence: firma.pl.Zapraszam. */
function domainsOf(domain: string): string[] {
  const all = [domain];
  for (let labels = domain.split("."); labels.length > 2 && parse(labels.join(".")).isIcann !== true; ) {
    labels = labels.slice(0, -1);
    all.push(labels.join("."));
  }
  return all;
}

/** The addresses in these texts, each once, normalized, in the order they stand in. */
export function addressesIn(texts: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const written of texts) {
    const text = plainly(written);
    // Looks only around each "@", so that a long text costs no more than reading it.
    let places = 0;
    for (let at = text.indexOf("@"); at >= 0 && places < PLACES_LIMIT; at = text.indexOf("@", at + 1)) {
      const domain = DOMAIN.exec(text.slice(at, at + DOMAIN_REACH))?.[1];
      if (domain === undefined) {
        continue;
      }
      places += 1;
      const before = text.slice(Math.max(0, at - LOCAL_REACH), at).trimEnd();
      for (const local of [LOCAL.exec(before)?.[0], PLAIN_LOCAL.exec(before)?.[0], QUOTED_LOCAL.exec(before)?.[1]]) {
        for (const host of local === undefined ? [] : domainsOf(domain)) {
          const address = normalizeAddress(`${local?.replace(/^['`]+/u, "") ?? ""}@${host}`);
          if (address !== null) {
            found.add(address);
          }
        }
      }
    }
  }
  return [...found];
}
