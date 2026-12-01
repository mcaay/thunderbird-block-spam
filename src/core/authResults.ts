// Whether the receiving server verified the sender of a message, from the Authentication-Results headers (RFC 8601)
// that the server wrote. From is written by whoever sends the message, and so can any header, so an AI verdict puts a
// sender on the black list only when the receiving server's own header shows that the address was verified. Which
// server received the message is read in the message itself (see receivingServer): nothing is learned or stored.

import { isIpLiteral, normalizeDomain, registrableDomain } from "./address";
import type { Sender } from "./types";

/** The longest summary of the results that the log keeps. */
export const SUMMARY_LIMIT = 200;

/**
 * - verified: the newest header of the account's server shows that the From's own host, or a parent of it within the
 *   registrable domain, authenticated the message (a passing DKIM signature, `header.d`, or SPF for an envelope
 *   sender, `smtp.mailfrom`; without a DMARC result only the signature counts), and no DMARC result says otherwise:
 *   the address may be listed or trusted. A DMARC pass alone does not verify it: relaxed alignment also passes for
 *   mail that a host below or beside the From signed or sent (a delegated service, a sibling host). `domain` is true
 *   when the newest header shows that the registrable domain itself authenticated the message: a DKIM signature with
 *   d= of it, or, where DMARC passed, SPF for an envelope sender at it. Otherwise, as when the results establish only a host below it
 *   (news.example.com), only the address may be listed. A signature of a host below or beside the From's verifies
 *   nothing.
 * - unverified: the account's server checked the message and shows none of that: a spam verdict moves the message
 *   and lists nobody.
 * - unknown: nothing can be said. no-header: the message carries no such header, as on a server that checks no
 *   senders. foreign: the newest header was written by another server than the one that received the message. unnamed:
 *   the newest header names no server, which anybody on the way can write as well.
 */
type SenderCheck =
  | { kind: "verified"; domain: boolean }
  | { kind: "unverified"; summary: string }
  | { kind: "unknown"; why: "no-header" | "foreign" | "unnamed" };

interface AuthResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

interface AuthHeader {
  /** The server that wrote the header, lowercased. Null when the header names none, as some servers write it. */
  authservId: string | null;
  results: AuthResult[];
}

interface Token {
  text: string;
  /** A quoted string: never a separator, whatever it holds. */
  quoted: boolean;
  /** Nothing stands between it and the token before it in its part: no space, no comment. */
  joined: boolean;
}

/**
 * The parts of a header value between the semicolons, as tokens, read left to right: a quoted string (with its
 * backslash escapes) is one token and never split, comments (which nest) are dropped, "=" is a token of its own.
 */
function tokenize(value: string): Token[][] {
  const parts: Token[][] = [[]];
  let word = "";
  /** The last thing read was a token: what follows at once is joined to it. */
  let adjacent = false;
  /** Whether the word being read follows a token at once. */
  let wordJoined = false;
  const current = (): Token[] => parts[parts.length - 1] as Token[];
  const push = (text: string, quoted: boolean, joined: boolean): void => {
    current().push({ text, quoted, joined });
    adjacent = true;
  };
  const endWord = (): void => {
    if (word !== "") {
      push(word, false, wordJoined);
      word = "";
    }
  };
  let index = 0;
  while (index < value.length) {
    const char = value.charAt(index);
    if (char === '"') {
      endWord();
      const joined = adjacent;
      let text = "";
      index += 1;
      while (index < value.length && value.charAt(index) !== '"') {
        if (value.charAt(index) === "\\" && index + 1 < value.length) {
          index += 1;
        }
        text += value.charAt(index);
        index += 1;
      }
      index += 1;
      push(text, true, joined);
    } else if (char === "(") {
      endWord();
      adjacent = false;
      let depth = 1;
      index += 1;
      while (index < value.length && depth > 0) {
        const inner = value.charAt(index);
        if (inner === "\\") {
          index += 1;
        } else if (inner === "(") {
          depth += 1;
        } else if (inner === ")") {
          depth -= 1;
        }
        index += 1;
      }
    } else if (char === ";") {
      endWord();
      parts.push([]);
      adjacent = false;
      index += 1;
    } else if (char === "=") {
      endWord();
      push("=", false, adjacent);
      index += 1;
    } else if (/\s/.test(char)) {
      endWord();
      adjacent = false;
      index += 1;
    } else {
      if (word === "") {
        wordJoined = adjacent;
      }
      word += char;
      index += 1;
    }
  }
  endWord();
  return parts;
}

const isEquals = (token: Token | undefined): boolean => token !== undefined && !token.quoted && token.text === "=";

/** One result ("dkim=pass header.d=example.com"), or null for a part that is none ("none", an unknown shape). */
function parseResult(tokens: readonly Token[]): AuthResult | null {
  const [method, equals, result] = tokens;
  if (method === undefined || method.quoted || !isEquals(equals) || result === undefined) {
    return null;
  }
  const properties = new Map<string, string>();
  for (let index = 3; index < tokens.length; index += 1) {
    const name = tokens[index] as Token;
    const value = tokens[index + 2];
    if (!name.quoted && isEquals(tokens[index + 1]) && value !== undefined) {
      // A value runs on over what follows it at once: a quoted local part before its "@domain", or an address with
      // "=" in its local part, as mailing services write envelope senders. Its domain is what stands after the last "@".
      let text = value.text;
      let next = index + 3;
      for (let token = tokens[next]; token?.joined === true; token = tokens[next]) {
        text += token.text;
        next += 1;
      }
      const key = name.text.toLowerCase();
      if (!properties.has(key)) {
        properties.set(key, text);
      }
      index = next - 1;
    }
  }
  return { method: method.text.toLowerCase().replace(/\/.*$/, ""), result: result.text.toLowerCase(), properties };
}

/**
 * One header value. Its first part names the server that wrote it (the authserv-id, optionally with a version);
 * some servers name none and start with a result at once.
 */
export function parseAuthenticationResults(value: string): AuthHeader {
  const [first = [], ...rest] = tokenize(value);
  const results: AuthResult[] = [];
  let authservId: string | null = null;
  if (isEquals(first[1])) {
    const result = parseResult(first);
    if (result !== null) {
      results.push(result);
    }
  } else if (first[0] !== undefined) {
    authservId = first[0].text.toLowerCase();
  }
  for (const part of rest) {
    const result = parseResult(part);
    if (result !== null) {
      results.push(result);
    }
  }
  return { authservId, results };
}

/** The host a property names, or null. An identity such as "@mail.example.com" names its host. */
function hostOf(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  return normalizeDomain(value.slice(value.lastIndexOf("@") + 1).replace(/\.$/, ""));
}

/**
 * True when a signing host is the host of the From or a parent of it within the registrable domain: news.example.com
 * and example.com cover news.example.com, while shop.example.com and mail.news.example.com do not.
 */
function coversHost(host: string | null, sender: Sender): boolean {
  return host !== null && (host === sender.host || (sender.host.endsWith(`.${host}`) && registrableDomain(host) === sender.domain));
}

/** The message carries no Authentication-Results header (see receivingServer). */
export const NO_HEADER = "";
/** The newest header names no server. Never an authserv-id: a "(" starts a comment, so no parsed id holds one. */
export const NO_ID = "(none)";

/** How many Received headers from the top are read for the hops of the receiving server. */
const RECEIVED_HOPS = 5;
/** The longest part of one Received header that is read. */
const RECEIVED_LIMIT = 2000;
/** Names that only a network of its own resolves: a hop named so is the receiving server's, but names nobody. */
const INTERNAL_SUFFIXES: ReadonlySet<string> = new Set(["internal", "local", "localdomain", "localhost", "lan", "home", "corp", "intranet", "private", "arpa"]);

/** The words of a header value outside comments, each with where it starts, up to the first ";" (the date of a Received). */
function wordsOf(value: string): { text: string; at: number }[] {
  const words: { text: string; at: number }[] = [];
  let word = "";
  let start = 0;
  let depth = 0;
  const end = (): void => {
    if (word !== "") {
      words.push({ text: word, at: start });
      word = "";
    }
  };
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (depth > 0) {
      if (char === "\\") {
        index += 1;
      } else if (char === "(") {
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
      continue;
    }
    if (char === "(") {
      end();
      depth = 1;
    } else if (char === ";") {
      break;
    } else if (/\s/.test(char)) {
      end();
    } else {
      if (word === "") {
        start = index;
      }
      word += char;
    }
  }
  end();
  return words;
}

/** A host name a hop gives, lowercased, or null for an address, a single label or a name of an internal network. */
function namedHost(value: string | undefined): string | null {
  const host = value === undefined ? null : normalizeDomain(value.replace(/^\[|\]$/g, "").replace(/\.$/, ""));
  if (host === null || isIpLiteral(host) || !host.includes(".")) {
    return null;
  }
  return INTERNAL_SUFFIXES.has(host.slice(host.lastIndexOf(".") + 1)) ? null : host;
}

/**
 * The IP addresses a text names: whether one is of the Internet (`external`), and whether one is of a network of its
 * own (`internal`: private, loopback, link-local, shared or unique local).
 */
function addressesIn(text: string): { external: boolean; internal: boolean } {
  let external = false;
  let internal = false;
  for (const match of text.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g)) {
    const [a, b] = [Number(match[1]), Number(match[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      internal = true;
    } else if (a <= 255) {
      external = true;
    }
  }
  for (const match of text.matchAll(/(?<![0-9a-f:])((?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4})(?![0-9a-f:])/gi)) {
    const address = (match[1] ?? "").toLowerCase();
    if (!/[0-9a-f]/.test(address) || address.startsWith("::ffff:")) {
      continue;
    }
    if (address === "::1" || /^(?:fe[89ab]|f[cd])/.test(address)) {
      internal = true;
    } else {
      external = true;
    }
  }
  return { external, internal };
}

/** A comment that holds nothing but a network address, as some servers record the peer: "(192.0.2.1)". */
const BARE_ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|(?:ipv6:)?[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7})$/i;

/**
 * The network addresses that the receiving server recorded for the host a hop came from, read in the "from" part of
 * the hop (`from`, up to "by"): an address in brackets in a comment after the name the host announced
 * ("(mail.example [192.0.2.1])"), a comment that holds nothing but an address ("(192.0.2.1)"), and the address in
 * brackets that stands in place of a name where the server writes the announced name in a comment of its own
 * ("[192.0.2.1] (helo=mail.example)"). The name the host announced, also the one after "helo" in a comment, is never
 * read for an address: the sender chooses it, digits, dots and brackets included.
 */
function recordedPeer(from: string, announced: string | undefined): { external: boolean; internal: boolean } {
  const comments: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < from.length; index += 1) {
    const char = from.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "(") {
      if (depth === 0) {
        start = index + 1;
      }
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        comments.push(from.slice(start, index));
      }
    }
  }
  const recorded: string[] = [];
  for (const comment of comments) {
    if (BARE_ADDRESS.test(comment.trim())) {
      recorded.push(comment.trim());
    }
    for (const match of comment.matchAll(/(helo\s*=?\s*)?\[(?:ipv6:)?([0-9a-f:.]+)\]/gi)) {
      if (match[1] === undefined) {
        recorded.push(match[2] ?? "");
      }
    }
  }
  if (announced !== undefined && /^\[(?:ipv6:)?[0-9a-f:.]+\]$/i.test(announced) && comments.some((comment) => /(?:^|\s)helo=/i.test(comment))) {
    recorded.push(announced.replace(/^\[(?:ipv6:)?|\]$/gi, ""));
  }
  return addressesIn(recorded.join(" "));
}

/**
 * The registrable domains of the hosts that the receiving server's own hops name in their "by" part: the newest
 * Received headers, at most RECEIVED_HOPS of them, down to the hop at which the message came in from outside. The
 * newest hop is the account's server's own; an older one is read only while the hop above it took the message from
 * one of the account's own servers: it names no host it came from (a local hand-over), or the address the server
 * recorded for the host it came from (see recordedPeer) is of a network of its own and none is of the Internet. A hop
 * that came from an address of the Internet, or from a host whose address the server did not record, is where the
 * message came in: the name a host announces, which the sender chooses, never makes a hop internal, also when it looks
 * like an address of a network of its own. Everything below that hop was written before the message reached the
 * account's server, by anybody.
 */
export function receivingDomains(received: readonly string[] | undefined): Set<string> {
  const domains = new Set<string>();
  for (const value of (received ?? []).slice(0, RECEIVED_HOPS)) {
    const text = value.slice(0, RECEIVED_LIMIT);
    const words = wordsOf(text);
    const from = words[0]?.text.toLowerCase() === "from";
    let index = from ? 2 : 0;
    while (index < words.length && words[index]?.text.toLowerCase() !== "by") {
      index += 1;
    }
    const by = words[index];
    const host = by === undefined ? null : namedHost(words[index + 1]?.text);
    if (host !== null) {
      domains.add(registrableDomain(host));
    }
    if (from) {
      const came = recordedPeer(text.slice(0, by?.at ?? text.length), words[1]?.text);
      if (came.external || !came.internal) {
        break;
      }
    }
  }
  return domains;
}

/**
 * The server whose word a message carries about its sender, read in the message itself (owner decision of
 * 2026-12-01): the id of its newest Authentication-Results header, when that id names one of the receiving server's
 * own hops (see receivingDomains). The receiving server writes its header above everything that came with the
 * message, and nobody can write a Received hop above its own, so the two agree only for a header it wrote. NO_ID when
 * the newest header names no server; NO_HEADER when the message carries no such header; null when the newest header
 * names another server, which then came with the message. A server that writes no header of its own, and does not
 * remove one in its name that came with a message, is not covered: the add-on is made for servers that check senders.
 * `values` are the Authentication-Results headers of the message and `received` its Received headers, the newest first.
 */
export function receivingServer(values: readonly string[] | undefined, received: readonly string[] | undefined): string | null {
  const newest = values?.[0];
  if (newest === undefined) {
    return NO_HEADER;
  }
  const id = parseAuthenticationResults(newest).authservId ?? NO_ID;
  if (id === NO_ID) {
    return NO_ID;
  }
  const host = normalizeDomain(id.replace(/\.$/, ""));
  return host !== null && receivingDomains(received).has(registrableDomain(host)) ? id : null;
}

/** receivingServer for the headers of a message as Thunderbird gives them. */
export function serverOf(headers: Readonly<Record<string, string[]>>): string | null {
  return receivingServer(headers["authentication-results"], headers["received"]);
}

/** The highest instance an ARC set may carry (RFC 8617). */
const ARC_INSTANCES = 50;

/** The instance (i=N) that starts the value of an ARC-Authentication-Results header, and the rest of the value. */
function arcResults(value: string): { instance: number; rest: string } | null {
  const match = /^\s*i\s*=\s*(\d{1,2})\s*;/.exec(value);
  const instance = match === null ? 0 : Number(match[1]);
  return match === null || instance < 1 || instance > ARC_INSTANCES ? null : { instance, rest: value.slice(match[0].length) };
}

/** The instance (i=) and the signing domain (d=) of an ARC-Seal header, each null when the value does not give exactly one. */
function arcSeal(value: string): { instance: number | null; domain: string | null } {
  const tags = new Map<string, string[]>();
  for (const part of value.split(";")) {
    const at = part.indexOf("=");
    if (at > 0) {
      const name = part.slice(0, at).trim().toLowerCase();
      tags.set(name, [...(tags.get(name) ?? []), part.slice(at + 1).trim()]);
    }
  }
  const one = (name: string): string | null => (tags.get(name)?.length === 1 ? (tags.get(name)?.[0] ?? null) : null);
  const instance = /^\d{1,2}$/.test(one("i") ?? "") ? Number(one("i")) : null;
  const domain = one("d");
  return { instance: instance !== null && instance >= 1 && instance <= ARC_INSTANCES ? instance : null, domain: domain === null ? null : normalizeDomain(domain.replace(/\.$/, "")) };
}

/**
 * What the receiving server found at the first of two passes, for a message it took in twice: delivered to one
 * mailbox and redirected from there to another on the same server (a Sieve redirect, a forward). At the second pass
 * such a server removes the header of the first one and writes a header that holds only its verdict on the ARC chain
 * (`arc=pass`), because it checks no sender of mail it hands to itself. What it found at the first pass stands in the
 * ARC-Authentication-Results header that it sealed then. That value, without its instance, is returned when all of
 * this holds, and null otherwise:
 * - the newest Authentication-Results header is the receiving server's own (`serverId`, see receivingServer), the only
 *   one in its name, says `arc=pass`, and holds no DKIM, SPF or DMARC result: the server validated every seal of the
 *   chain, and said nothing else;
 * - the ARC set with the highest instance has exactly one ARC-Authentication-Results and exactly one ARC-Seal;
 * - that ARC-Authentication-Results names the receiving server, and that seal is signed with a domain of the server's
 *   own registrable domain: only the server holds that key, so the set is its own, and nobody else could have put a
 *   set above it without breaking the chain the server just validated.
 * A seal of any other domain is never taken, also when its results name the server: anybody can seal results they
 * wrote themselves.
 */
function firstPassResults(headers: Readonly<Record<string, string[]>>, serverId: string | null): string | null {
  if (serverId === null || serverId === NO_HEADER || serverId === NO_ID) {
    return null;
  }
  const own = serverHeaders(headers["authentication-results"], serverId);
  const results = own?.length === 1 ? (own[0]?.results ?? []) : [];
  if (!results.some((item) => item.method === "arc" && item.result === "pass") || results.some((item) => item.method === "dkim" || item.method === "spf" || item.method === "dmarc")) {
    return null;
  }
  const sets = (headers["arc-authentication-results"] ?? []).map(arcResults);
  const seals = (headers["arc-seal"] ?? []).map(arcSeal);
  if (sets.includes(null) || seals.some((seal) => seal.instance === null)) {
    // A header of the chain that cannot be read: which set is the newest is not known.
    return null;
  }
  const highest = Math.max(0, ...sets.map((set) => set?.instance ?? 0), ...seals.map((seal) => seal.instance ?? 0));
  const newest = sets.filter((set) => set?.instance === highest);
  const sealed = seals.filter((seal) => seal.instance === highest);
  const set = newest[0];
  const seal = sealed[0];
  if (newest.length !== 1 || sealed.length !== 1 || set === null || set === undefined || seal === undefined || seal.domain === null) {
    return null;
  }
  const host = normalizeDomain(serverId.replace(/\.$/, ""));
  if (host === null || registrableDomain(seal.domain) !== registrableDomain(host)) {
    return null;
  }
  return (parseAuthenticationResults(set.rest).authservId ?? NO_ID) === serverId ? set.rest : null;
}

/** What a message carries of the receiving server's word about its sender: the server, and the header values that hold its results. */
interface ServerWord {
  /** See receivingServer. */
  serverId: string | null;
  /** The Authentication-Results headers of the message, or the one result of the server's first pass (see firstPassResults). */
  values: readonly string[] | undefined;
}

/**
 * The receiving server's word about the sender of a message, from the headers Thunderbird gives: its
 * Authentication-Results headers, or, for a message the server took in twice, what it found at the first pass (see
 * firstPassResults). Everything that asks whether the server verified or failed a sender reads this.
 */
export function serverWord(headers: Readonly<Record<string, string[]>>): ServerWord {
  const serverId = serverOf(headers);
  const first = firstPassResults(headers, serverId);
  return { serverId, values: first === null ? headers["authentication-results"] : [first] };
}

/**
 * The headers in the name of the receiving server: from the top, as long as they carry its id. Null when the newest
 * header is somebody else's.
 */
function serverHeaders(values: readonly string[] | undefined, serverId: string): AuthHeader[] | null {
  const headers: AuthHeader[] = [];
  for (const value of values ?? []) {
    const header = parseAuthenticationResults(value);
    if ((header.authservId ?? NO_ID) !== serverId) {
      break;
    }
    headers.push(header);
  }
  return headers.length === 0 && (values?.length ?? 0) > 0 ? null : headers;
}

/**
 * The DMARC results about the sender's From. An explicit header.from counts only when it names the very host of the
 * From: a sibling host or the parent domain is another From. `fromHeader`: a result without header.from is about it too.
 */
function dmarcFor(results: readonly AuthResult[], sender: Sender, fromHeader: boolean): AuthResult[] {
  return results.filter((item) => {
    if (item.method !== "dmarc") {
      return false;
    }
    const host = hostOf(item.properties.get("header.from"));
    return host === null ? fromHeader && !item.properties.has("header.from") : host === sender.host;
  });
}

/**
 * What the server found, for the Log: its DMARC and DKIM results and its SPF result, each with the domain it is about,
 * so that a DMARC pass for a host that did not authenticate itself shows who did. Only the domain of a property is
 * kept: `smtp.mailfrom` and `header.i` can name a mailbox (a bounce address made for one recipient), whose local part
 * says nothing of the check. A property that names no domain is left out.
 */
function summaryOf(results: readonly AuthResult[]): string {
  const summary = results
    .filter((item) => item.method === "dmarc" || item.method === "dkim" || item.method === "spf")
    .map((item) => {
      const name = item.method === "dmarc" ? "header.from" : item.method === "spf" ? "smtp.mailfrom" : item.properties.has("header.d") ? "header.d" : "header.i";
      // A value without a dot is no domain: a local part that stands alone.
      const host = hostOf(item.properties.get(name));
      const domain = host !== null && host.includes(".") ? host : null;
      return domain === null ? `${item.method}=${item.result}` : `${item.method}=${item.result} ${name}=${domain}`;
    })
    .join(", ");
  return (summary === "" ? "none" : summary).slice(0, SUMMARY_LIMIT);
}

/**
 * Checks the sender against the header that the receiving server wrote. `serverId` is the server whose word the
 * message carries (see receivingServer): NO_HEADER when it carries none, NO_ID when its newest header names no server
 * (such a header verifies nobody), null when the newest header is another server's.
 * Thunderbird lists the values of a header from the top of the message, the newest first. Only the newest header can
 * verify: anybody on the way can write a header with the server's id below it, so a second header in its name, or a
 * pass in a later one, leaves the sender unverified. DMARC decides first: a DMARC result for the From domain that is
 * not "pass", or two DMARC results that differ, leave the sender unverified whatever DKIM says.
 * `fromHeader` is true when the sender is the From of the message itself.
 */
export function checkSender(values: readonly string[] | undefined, sender: Sender, fromHeader: boolean, serverId: string | null): SenderCheck {
  if (serverId === NO_HEADER || values === undefined || values.length === 0) {
    return { kind: "unknown", why: "no-header" };
  }
  const headers = serverId === null ? null : serverHeaders(values, serverId);
  if (headers === null) {
    return { kind: "unknown", why: "foreign" };
  }
  if (serverId === NO_ID) {
    // A header that names no server is the receiving server's by its shape alone: it never verifies anybody.
    return { kind: "unknown", why: "unnamed" };
  }
  const results = headers.flatMap((header) => header.results);
  const newest = headers[0]?.results ?? [];
  const passesBelow = headers
    .slice(1)
    .some((header) => header.results.some((item) => (item.method === "dmarc" || item.method === "dkim") && item.result === "pass"));
  const dmarcResults = results.filter((item) => item.method === "dmarc");
  const dmarc = dmarcFor(results, sender, fromHeader);
  const differ = new Set(dmarcResults.map((item) => item.result)).size > 1;
  let verified: boolean;
  const signer = (item: AuthResult): string | undefined => item.properties.get("header.d") ?? item.properties.get("header.i");
  // A signature verifies the From only when it is of the very host of the From or of a parent of it within the
  // registrable domain: a host below or beside it (a delegated service) says nothing of the From's own address.
  const signatures = newest.filter((item) => item.method === "dkim" && item.result === "pass" && coversHost(hostOf(signer(item)), sender));
  // SPF passed for an envelope sender (smtp.mailfrom) at the host of the From or at a parent of it, in the same way.
  const envelope = newest.some((item) => item.method === "spf" && item.result === "pass" && coversHost(hostOf(item.properties.get("smtp.mailfrom")), sender));
  // DMARC results only about another From: the server read another From than Thunderbird did.
  if (headers.length > 1 || passesBelow || differ || dmarc.some((item) => item.result !== "pass") || (dmarcResults.length > 0 && dmarc.length === 0)) {
    verified = false;
  } else if (dmarc.length > 0) {
    // Relaxed alignment lets DMARC pass for mail that a host below or beside the From signed or sent (a delegated
    // service, a sibling host): the address itself is verified only by its own signature or SPF. A DMARC pass alone
    // still acts on the message, and lists or trusts nobody.
    verified = signatures.length > 0 || envelope;
  } else {
    verified = signatures.length > 0;
  }
  if (!verified) {
    return { kind: "unverified", summary: summaryOf(results) };
  }
  // The registrable domain itself is established only by its own authentication in the newest header, of a kind that
  // verifies the sender in this case: a signature of it, or, where DMARC passed, SPF for an envelope sender at it. A
  // DMARC pass alone can come from a subdomain it delegated, and without a DMARC result SPF never counts, so that an
  // SPF pass of the parent never widens what a signature of a subdomain established.
  const domain =
    signatures.some((item) => hostOf(signer(item)) === sender.domain) ||
    (dmarc.length > 0 && newest.some((item) => item.method === "spf" && item.result === "pass" && hostOf(item.properties.get("smtp.mailfrom")) === sender.domain));
  return { kind: "verified", domain };
}

/**
 * The summary of an explicit failure: the receiving server says DMARC failed for the From domain of the message.
 * Null when it says nothing of the kind, also when the newest header is not the receiving server's (see
 * receivingServer). Every header in the server's name from the top is read: a header below its own can only add a
 * failure, never take one away.
 */
export function explicitFailure(values: readonly string[] | undefined, sender: Sender, serverId: string | null): string | null {
  const headers = serverId === null || serverId === NO_HEADER ? null : serverHeaders(values, serverId);
  if (headers === null) {
    return null;
  }
  const results = headers.flatMap((header) => header.results);
  return dmarcFor(results, sender, true).some((item) => item.result === "fail") ? summaryOf(results) : null;
}

/**
 * The summary of a failure that DMARC did not judge, for a From the white list would trust: the account's server
 * gives no DMARC verdict (no DMARC result, or only "none", as for a domain that publishes no policy), says that SPF
 * failed for an envelope sender at the From's own registrable domain (`spf=fail smtp.mailfrom=...`: the domain's own
 * word that the sending host may not send for it), and shows neither a passing DKIM signature of that domain nor an
 * ARC chain it accepted (`arc=pass`, a forwarder the server trusts). Nothing then says that the From's domain sent the
 * message, and its own policy says that it did not.
 *
 * Kept this narrow so that real mail of a sender the user writes to stays trusted: "softfail", "neutral" and "none"
 * say nothing certain and count as before; a mailing list or a forwarder that sends with an envelope sender of its
 * own leaves SPF about another domain; a forward that keeps the envelope sender still carries the sender's DKIM
 * signature; and a message with no authentication at all for the domain is trusted as before. Only the newest header
 * is read, so that a header in the server's name further down, which anybody on the way can write, never clears a
 * message. Null otherwise, also when the newest header is not the receiving server's (see receivingServer).
 */
export function spfFailure(values: readonly string[] | undefined, sender: Sender, serverId: string | null): string | null {
  const headers = serverId === null || serverId === NO_HEADER ? null : serverHeaders(values, serverId);
  if (headers === null) {
    return null;
  }
  const results = headers.slice(0, 1).flatMap((header) => header.results);
  if (results.some((item) => item.method === "dmarc" && item.result !== "none")) {
    // DMARC judged the message: its verdict stands (see explicitFailure).
    return null;
  }
  /** A host at the From's own registrable domain. */
  const ofDomain = (host: string | null): boolean => host !== null && registrableDomain(host) === sender.domain;
  const failed = results.some((item) => item.method === "spf" && item.result === "fail" && ofDomain(hostOf(item.properties.get("smtp.mailfrom"))));
  const vouched = results.some(
    (item) =>
      (item.method === "arc" && item.result === "pass") ||
      (item.method === "dkim" && item.result === "pass" && ofDomain(hostOf(item.properties.get("header.d") ?? item.properties.get("header.i")))),
  );
  return failed && !vouched ? summaryOf(results) : null;
}

/**
 * What keeps the white list from trusting a From: the receiving server explicitly failed it (see explicitFailure), or
 * its SPF failed while nothing vouched for it and DMARC did not judge (see spfFailure). The summary, or null.
 */
export function trustFailure(values: readonly string[] | undefined, sender: Sender, serverId: string | null): string | null {
  return explicitFailure(values, sender, serverId) ?? spfFailure(values, sender, serverId);
}
