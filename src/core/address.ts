// Address normalization, registrable domains, public domains and the smart target.

import { getDomain } from "tldts";
import type { Sender, Target } from "./types";

const HOST_FORBIDDEN = /[\s/\\:?#@[\]%<>"',;()]/;
const LOCAL_FORBIDDEN = /[\s<>]/;
const LABEL = "[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?";
const ASCII_HOST = new RegExp(`^(?=.{1,253}$)${LABEL}(\\.${LABEL})*$`);
const ASCII_ONLY = /^[\x21-\x7e]+$/;

/** Converts a domain to its lowercase ASCII (punycode) form. Returns null when it is not a valid host. */
export function domainToAscii(domain: string): string | null {
  let host = domain.trim().toLowerCase();
  if (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  if (host === "") {
    return null;
  }
  if (isIpLiteral(host)) {
    return host;
  }
  if (HOST_FORBIDDEN.test(host)) {
    return null;
  }
  if (ASCII_ONLY.test(host)) {
    return ASCII_HOST.test(host) ? host : null;
  }
  // Internationalized domain: the URL parser applies IDNA and returns punycode.
  try {
    const ascii = new URL(`http://${host}/`).hostname;
    return ASCII_HOST.test(ascii) ? ascii : null;
  } catch {
    return null;
  }
}

/** An address literal such as [192.0.2.1] or [IPv6:2001:db8::1], or a bare IPv4 address. */
export function isIpLiteral(host: string): boolean {
  return /^\[[0-9a-z:.]+\]$/i.test(host) || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/**
 * Normalizes one address (an addr-spec, as produced by the mailbox parser): trimmed,
 * lowercased, with the domain in ASCII. Returns null when it cannot be an address.
 */
export function normalizeAddress(raw: string): string | null {
  const text = raw.trim();
  const at = text.lastIndexOf("@");
  if (at <= 0 || at === text.length - 1) {
    return null;
  }
  const local = text.slice(0, at).toLowerCase();
  if (LOCAL_FORBIDDEN.test(local)) {
    return null;
  }
  const host = domainToAscii(text.slice(at + 1));
  if (host === null) {
    return null;
  }
  return `${local}@${host}`;
}

/** Registrable domain from the Public Suffix List. Hosts without one are used as they are. */
export function registrableDomain(host: string): string {
  if (isIpLiteral(host)) {
    return host;
  }
  return getDomain(host, { allowPrivateDomains: true, extractHostname: false }) ?? host;
}

/**
 * The registrable domain of a host, or null for a host that has none: a public suffix ("co.uk"), a single label
 * ("localhost"), an address literal.
 */
export function registrableDomainOf(host: string): string | null {
  return isIpLiteral(host) ? null : getDomain(host, { allowPrivateDomains: true, extractHostname: false });
}

/** Normalizes a domain typed by the user or stored in settings. Returns null when invalid. */
export function normalizeDomain(raw: string): string | null {
  const text = raw.trim().replace(/^@/, "");
  return domainToAscii(text);
}

/** RFC 5321 allows no longer address. */
export const MAX_ADDRESS_LENGTH = 254;

/** A control or format character: invisible, or one that turns the text around it (a bidi override, a zero-width space). */
const INVISIBLE = /[\p{Cc}\p{Cf}]/u;

/**
 * A sender or recipient from mail. Longer addresses than RFC 5321 allows are refused,
 * so that a message cannot put an arbitrarily long value into the log or the lists,
 * and so is a local part with a control or format character, which would show as another address;
 * stored entries are checked with normalizeAddress and keep loading.
 */
export function parseSender(rawAddress: string): Sender | null {
  const address = normalizeAddress(rawAddress);
  if (address === null || address.length > MAX_ADDRESS_LENGTH || INVISIBLE.test(address.slice(0, address.lastIndexOf("@")))) {
    return null;
  }
  const host = address.slice(address.lastIndexOf("@") + 1);
  return { address, host, domain: registrableDomain(host) };
}

/** Effective public domain list: bundled plus added, minus removed. */
export function buildPublicDomains(
  bundled: readonly string[],
  added: readonly string[],
  removed: readonly string[],
): Set<string> {
  const set = new Set<string>(bundled);
  for (const domain of added) {
    set.add(domain);
  }
  for (const domain of removed) {
    set.delete(domain);
  }
  return set;
}

/** A sender is public when its host or its registrable domain is on the list. */
export function isPublic(sender: Sender, publicDomains: ReadonlySet<string>): boolean {
  return publicDomains.has(sender.host) || publicDomains.has(sender.domain);
}

/** The address itself when its domain is public, otherwise its registrable domain. */
export function smartTarget(sender: Sender, publicDomains: ReadonlySet<string>): Target {
  return isPublic(sender, publicDomains)
    ? { kind: "address", value: sender.address }
    : { kind: "domain", value: sender.domain };
}

/**
 * How many characters of a header value addressLike searches: the longest line RFC 5322 allows. The patterns are
 * quadratic on a long value without "@", which a sender can write.
 */
const ADDRESS_SEARCH_LIMIT = 998;

/** A quoted string of a header value, with the escapes of RFC 5322. */
const QUOTED = /"(?:[^"\\]|\\.)*"/g;
/** A quoted local part and the host after it: "john smith"@example.com. */
const QUOTED_LOCAL = /"((?:[^"\\]|\\.)*)"\s*@\s*([^\s<>()[\],;:"]+)/;

/**
 * Angle brackets right before an "@", and the host after it: <anna@client.example>@other.example. The brackets stand
 * where a local part does, so what they hold is no address of its own.
 */
const BRACKETED_LOCAL = /<([^<>]*)>\s*@\s*([^\s<>()[\],;:"]+)/;

/** A text with every quoted string blanked, at the same length: what stands outside quotes. */
export function outsideQuotes(text: string): string {
  return text.replace(QUOTED, (quoted) => " ".repeat(quoted.length));
}

/** A text with every local part in angle brackets blanked together with its host (see BRACKETED_LOCAL), at the same length. */
export function withoutBracketedLocals(text: string): string {
  return text.replace(new RegExp(BRACKETED_LOCAL.source, "g"), (found) => " ".repeat(found.length));
}

/**
 * The local parts of a text that are written in quotes or in angle brackets, each with the host after it, as written
 * (`"john smith"@example.com`, `<anna@client.example>@other.example`): first those in quotes, then those in brackets,
 * which count only outside quotes.
 */
export function writtenLocals(text: string): string[] {
  const outside = outsideQuotes(text);
  return [
    ...[...text.matchAll(new RegExp(QUOTED_LOCAL.source, "g"))].map((match) => match[0]),
    ...[...outside.matchAll(new RegExp(BRACKETED_LOCAL.source, "g"))].map((match) => text.slice(match.index, match.index + match[0].length)),
  ];
}

/**
 * The address in a value that could not be parsed, for the text sent to an AI service: the part inside "<...>", or
 * a bare local@host, when it is a valid address, within the first 998 characters. Null otherwise: the value itself,
 * with names and comments, is never sent. Control and format characters, which parseSender refuses, are left out
 * of the search, so that an address that hides one is still looked up on the lists (a blocked domain stays blocked)
 * by what it shows, and only as recovered. So is a quoted local part with whitespace ("x y"@host, which Thunderbird
 * also gives for a local part with characters it could not decode): it keeps its quotes without the whitespace, so
 * that it is no other address, and its domain is looked up. Nothing written inside quotes is ever read as an address:
 * not in a quoted name, which is no part of the address, and not in a quoted local part, which counts only as the
 * local part of the host that follows it. So `"<anna@client.example>"@sender.example` is an address at
 * sender.example, with its quotes and without the angle brackets, and never anna@client.example. Angle brackets right
 * before an "@" (`<anna@client.example>@sender.example`) stand where a local part does and are read the same way.
 * Angle addresses and bare addresses are searched in the value with every quoted string and every such local part
 * blanked.
 */
export function addressLike(raw: string): string | null {
  const cleaned = raw.slice(0, ADDRESS_SEARCH_LIMIT).replace(/[\p{Cc}\p{Cf}]/gu, (char) => (/\s/.test(char) ? char : ""));
  /** The value with every quoted string blanked, at the same length: what stands outside quotes. */
  const outside = outsideQuotes(cleaned);
  /** The value with only its quoted local parts kept: a quoted string right before an "@". */
  const text = cleaned.replace(QUOTED, (quoted, offset: number) => (/^\s*@/.test(cleaned.slice(offset + quoted.length)) ? quoted : " ".repeat(quoted.length)));
  /** What stands on its own: outside quotes, and outside angle brackets that stand where a local part does. */
  const alone = withoutBracketedLocals(outside);
  // The brackets of an angle address stand outside quotes: one inside a quoted local part is no angle address.
  const angle = /<([^<>]*@[^<>]*)>/.exec(alone);
  const from = angle === null ? 0 : angle.index + 1;
  const to = angle === null ? outside.length : from + (angle[1] ?? "").length;
  const mailbox = text.slice(from, to);
  const local = QUOTED_LOCAL.exec(mailbox);
  const bracketed = angle === null ? BRACKETED_LOCAL.exec(outside) : null;
  /** A local part as written with its host, without what parseSender refuses in it: whitespace, quotes, angle brackets. */
  const withHost = (content: string, host: string): string => `"${content.replace(/\\(.)/g, "$1").replace(/[\s"\\<>]/g, "")}"@${host}`;
  const candidates = [
    ...(angle === null ? [] : [mailbox.trim()]),
    // Brackets before an "@" first: a quoted local part inside them is a part of what they hold.
    ...(bracketed === null ? [] : [withHost(cleaned.slice(bracketed.index + 1, bracketed.index + 1 + (bracketed[1] ?? "").length), bracketed[2] ?? "")]),
    ...(local === null ? [] : [withHost(local[1] ?? "", local[2] ?? "")]),
    /([^\s<>()[\],;:"]+@[^\s<>()[\],;:"]+)/.exec(alone.slice(from, to))?.[1],
  ];
  for (const candidate of candidates) {
    const sender = candidate === undefined ? null : parseSender(candidate);
    if (sender !== null) {
      return sender.address;
    }
  }
  return null;
}

/**
 * The registrable domains of the user's own addresses at a domain of their own, never at a public provider: such a
 * domain is never put on the black list as a whole, because it would cut off the user's colleagues and own devices.
 */
export function ownDomains(ownAddresses: Iterable<string>, publicDomains: ReadonlySet<string>): Set<string> {
  const domains = new Set<string>();
  for (const raw of ownAddresses) {
    const own = parseSender(raw);
    if (own !== null && !isPublic(own, publicDomains)) {
      domains.add(own.domain);
    }
  }
  return domains;
}
