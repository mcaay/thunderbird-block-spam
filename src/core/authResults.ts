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
  /**
   * The value cannot be read as its server wrote it: it holds a mark that no server leaves by itself (see tokenize: a
   * comment or a quoted string that never closes, a ")" outside every comment, a quoted string whose parentheses do
   * not pair up, a result inside a comment or a quoted string). A header of the server can hold text of the sender
   * (the envelope sender in the comment of an SPF result and behind it, the signing domain of a seal it rejected), and
   * a server that copies it as it is lets the sender end a comment or a quoted string and write results behind it.
   * Such a header verifies nobody, nothing that was read in it is told, and for a From the white list holds it is a
   * word of the server that cannot be read (see trustFailure).
   */
  open: boolean;
}

interface Token {
  text: string;
  /** A quoted string: never a separator, whatever it holds. */
  quoted: boolean;
  /** Nothing stands between it and the token before it in its part: no space, no comment. */
  joined: boolean;
}

/** A method whose results this file reads, with the version a server may write behind it ("dkim/1"). */
const READ_METHOD = /^(?:dkim|spf|dmarc|arc)(?:\/.*)?$/i;

/**
 * Whether text that stands inside a comment or a quoted string of a header value holds a result of its own: a ";",
 * the name of a method this file reads, and "=", with nothing but spaces and comments between them, at any depth of
 * its parentheses. No server writes that into a comment or a quoted string by itself. Text of the sender that a
 * server prints twice does (where one copy is read as a result, the other one lies in a comment or in a quoted
 * string), and so does a result of the server's own that a quote of the sender's took into a quoted string.
 * One pass: each depth of the parentheses keeps where it stands between the ";" and the "=".
 */
function holdsResult(text: string): boolean {
  // Where a depth stands: nowhere, behind a ";", inside the word behind it (from `word` on), behind a method's name.
  type Place = "none" | "behind" | "word" | "named";
  const outer: Place[] = [];
  let place: Place = "none";
  let word = 0;
  /** The place once the word that ends before `end` is read: a word is looked at once, where it ends. */
  const ended = (end: number): Place => (place !== "word" ? place : READ_METHOD.test(text.slice(word, end)) ? "named" : "none");
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "(") {
      // A comment between the words: it is read by itself, and the words around it go on behind it.
      outer.push(ended(index));
      place = "none";
    } else if (char === ")") {
      place = outer.pop() ?? ended(index);
    } else if (char === ";") {
      place = "behind";
    } else if (char === "=") {
      if (ended(index) === "named") {
        return true;
      }
      place = "none";
    } else if (/\s/.test(char)) {
      place = ended(index);
    } else if (place === "behind") {
      place = "word";
      word = index;
    } else if (place === "named") {
      place = "none";
    }
  }
  return false;
}

/**
 * The parts of a header value between the semicolons, as tokens, read left to right: a quoted string (with its
 * backslash escapes) is one token and never split, comments (which nest) are dropped, "=" is a token of its own.
 * A quoted string is one unit inside a comment too, so that the same text reads the same way wherever the server
 * copies it: a ")" or a "(" in a quoted local part then neither ends a comment nor starts one, in the comment as
 * little as in the property that repeats the address behind it. A quote inside a comment that no later quote closes
 * is ordinary text, as RFC 5322 has it.
 * `open` says that the value cannot be read as its server wrote it (see AuthHeader.open). A server can print text of
 * the sender into its header (the envelope sender, in the comment of an SPF result and again in `smtp.mailfrom`), and
 * one that does not escape it lets the sender end a comment or a quoted string and write results behind it. Each of
 * these marks is something no server writes by itself, and something such text leaves behind:
 * - a comment or a quoted string never closes, or a ")" stands outside every comment. Parentheses nest, so a "(" the
 *   sender adds is closed by no comment of the server's own, and a ")" the sender adds to end one stands alone
 *   wherever the server repeats the same text outside a comment;
 * - the parentheses inside a quoted string do not pair up. A quote of the sender's pairs with the quote of the next
 *   copy of the same text, and between the two copies stands a parenthesis of the server's own comment;
 * - a comment or a quoted string holds a result of its own (see holdsResult).
 */
function tokenize(value: string): { parts: Token[][]; open: boolean } {
  const parts: Token[][] = [[]];
  let open = false;
  let word = "";
  /** The last thing read was a token: what follows at once is joined to it. */
  let adjacent = false;
  /** Whether the word being read follows a token at once. */
  let wordJoined = false;
  /** From here on no quote closes a quoted string: found once, so that a value is not searched again and again. */
  let unclosedFrom = value.length + 1;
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
  /**
   * Reads the quoted string whose opening quote stands before `from`: where its closing quote stands (the length of
   * the value when none comes), its text without the escapes, and whether its parentheses pair up.
   */
  const quotedString = (from: number): { end: number; text: string; paired: boolean } => {
    let text = "";
    let depth = 0;
    let paired = true;
    let end = from;
    while (end < value.length && value.charAt(end) !== '"') {
      if (value.charAt(end) === "\\" && end + 1 < value.length) {
        end += 1;
      } else if (value.charAt(end) === "(") {
        depth += 1;
      } else if (value.charAt(end) === ")") {
        depth -= 1;
        paired &&= depth >= 0;
      }
      text += value.charAt(end);
      end += 1;
    }
    return { end, text, paired: paired && depth === 0 };
  };
  let index = 0;
  while (index < value.length) {
    const char = value.charAt(index);
    if (char === '"') {
      endWord();
      const joined = adjacent;
      const quoted = quotedString(index + 1);
      open ||= quoted.end >= value.length || !quoted.paired || holdsResult(quoted.text);
      index = quoted.end + 1;
      push(quoted.text, true, joined);
    } else if (char === "(") {
      endWord();
      adjacent = false;
      let depth = 1;
      let text = "";
      index += 1;
      while (index < value.length && depth > 0) {
        const inner = value.charAt(index);
        if (inner === "\\") {
          index += 1;
          text += value.charAt(index);
        } else if (inner === '"' && index + 1 < unclosedFrom) {
          const quoted = quotedString(index + 1);
          if (quoted.end >= value.length) {
            // No quote closes it: ordinary text of the comment.
            unclosedFrom = index + 1;
            text += inner;
          } else {
            open ||= !quoted.paired;
            text += `"${quoted.text}"`;
            index = quoted.end;
          }
        } else {
          if (inner === "(") {
            depth += 1;
          } else if (inner === ")") {
            depth -= 1;
          }
          text += depth > 0 ? inner : "";
        }
        index += 1;
      }
      open ||= depth > 0 || holdsResult(text);
    } else if (char === ")") {
      // Closes a comment that was never opened: no server writes that by itself.
      endWord();
      adjacent = false;
      open = true;
      index += 1;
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
  return { parts, open };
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
  const { parts, open } = tokenize(value);
  const [first = [], ...rest] = parts;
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
  return { authservId, results, open };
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
/**
 * The longest part of one Received header that is read: longer than any command a mail server takes, so that nothing
 * the sender chooses in a hop (the name its host announces, the envelope sender, the recipient) pushes the server's own
 * clause out of what is read.
 */
const RECEIVED_LIMIT = 65536;
/**
 * A "by <host>" of a Received header, wherever it stands: at the start of the value or after a space or a parenthesis.
 * Linear in the length of the value.
 */
const BY_HOST = /(?<![^\s()])by\s+([^\s;()]+)/gi;
/** Names that only a network of its own resolves: a hop named so is the receiving server's, but names nobody. */
const INTERNAL_SUFFIXES: ReadonlySet<string> = new Set(["internal", "local", "localdomain", "localhost", "lan", "home", "corp", "intranet", "private", "arpa"]);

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
    // "helo" with or without "=": written so that a long run of spaces is read once (the hop can be 65,536 characters).
    for (const match of comment.matchAll(/(helo(?:\s*=)?\s*)?\[(?:ipv6:)?([0-9a-f:.]+)\]/gi)) {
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
 * The registrable domains of the hosts that the receiving server's own hops name in a "by" part: the newest
 * Received headers, at most RECEIVED_HOPS of them, down to the hop at which the message came in from outside. The
 * newest hop is the account's server's own; an older one is read only while the hop above it took the message from
 * one of the account's own servers: it names no host it came from (a local hand-over), or the address the server
 * recorded for the host it came from (see recordedPeer) is of a network of its own and none is of the Internet. A hop
 * that came from an address of the Internet, or from a host whose address the server did not record, is where the
 * message came in: the name a host announces, which the sender chooses, never makes a hop internal, also when it looks
 * like an address of a network of its own. Everything below that hop was written before the message reached the
 * account's server, by anybody.
 *
 * A hop holds text of the sender on both sides of the server's own clause: the name the sending host announced in
 * front of it, and behind it the envelope sender ("(envelope-from <...>)", as Exim and Dovecot's LMTP write it) and the
 * recipient ("for <...>"), whose quoted local part can hold spaces, parentheses and a word "by". So no single "by" is
 * picked as the server's: every "by <host>" of a hop that is read counts, inside comments too. Nothing the sender
 * writes can then take the server's name away. A name the sender adds this way counts only where the newest
 * Authentication-Results header is not the server's own, which happens on a server that writes none (see
 * receivingServer). What says where the hop came from is read up to the first "by" only: in a hop that the server
 * wrote for a hand-over between its own hosts that is its own clause, so that an address the sender plants behind it
 * is never read as the recorded peer and never hides the server's hops below. In the hop at which the message came in,
 * a server that records an announced name with spaces and parentheses as it is lets the sender put a "by" and an
 * address of an internal network in front of the recorded peer: the hops below, which the sender wrote, are then read
 * too. That only adds names, with the consequence said above.
 */
export function receivingDomains(received: readonly string[] | undefined): Set<string> {
  const domains = new Set<string>();
  for (const value of (received ?? []).slice(0, RECEIVED_HOPS)) {
    const text = value.slice(0, RECEIVED_LIMIT);
    /** Where the first "by" starts: what stands before it is what the hop says of the sending host. */
    let clause = text.length;
    for (const match of text.matchAll(BY_HOST)) {
      const host = namedHost(match[1]);
      if (host !== null) {
        domains.add(registrableDomain(host));
      }
      clause = Math.min(clause, match.index);
    }
    const came = /^\s*from\s+(\S+)/i.exec(text.slice(0, clause));
    if (came !== null) {
      const peer = recordedPeer(text.slice(0, clause), came[1]);
      if (peer.external || !peer.internal) {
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
 *   one in its name, can be read to its end, says `arc=pass`, and holds no DKIM, SPF or DMARC result: the server
 *   validated every seal of the chain, and said nothing else;
 * - the ARC set with the highest instance has exactly one ARC-Authentication-Results and exactly one ARC-Seal;
 * - that ARC-Authentication-Results names the receiving server, and that seal is signed with a domain of the server's
 *   own registrable domain: only the server holds that key, so the set is its own, and nobody else could have put a
 *   set above it without breaking the chain the server just validated. A server that keeps the mail of several
 *   domains seals with the domain of the mailbox it delivered to, which need not be the domain of its own name: the
 *   registrable domains the user named as the server's (`serverDomains`, the setting of the same name) count the same.
 * A seal of any other domain is never taken, also when its results name the server: anybody can seal results they
 * wrote themselves.
 */
function firstPassResults(headers: Readonly<Record<string, string[]>>, serverId: string | null, serverDomains: ReadonlySet<string>): string | null {
  if (serverId === null || serverId === NO_HEADER || serverId === NO_ID) {
    return null;
  }
  const own = serverHeaders(headers["authentication-results"], serverId);
  const results = own?.length === 1 && own[0]?.open === false ? own[0].results : [];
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
  const sealedBy = registrableDomain(seal.domain);
  if (host === null || (sealedBy !== registrableDomain(host) && !serverDomains.has(sealedBy))) {
    return null;
  }
  const first = parseAuthenticationResults(set.rest);
  return (first.authservId ?? NO_ID) === serverId && !first.open ? set.rest : null;
}

/** What a message carries of the receiving server's word about its sender: the server, and the header values that hold its results. */
export interface ServerWord {
  /** See receivingServer. */
  serverId: string | null;
  /** The Authentication-Results headers of the message, or the one result of the server's first pass (see firstPassResults). */
  values: readonly string[] | undefined;
}

/** The registrable domains of the domains the user named as the receiving server's own (the setting `serverDomains`). */
export function serverDomainsOf(domains: readonly string[]): Set<string> {
  return new Set(domains.map(registrableDomain));
}

/**
 * The receiving server's word about the sender of a message, from the headers Thunderbird gives: its
 * Authentication-Results headers, or, for a message the server took in twice, what it found at the first pass (see
 * firstPassResults). Everything that asks whether the server verified or failed a sender reads this.
 * `serverDomains` (see serverDomainsOf) is required, so that no reader of the server's word forgets the setting.
 */
export function serverWord(headers: Readonly<Record<string, string[]>>, serverDomains: ReadonlySet<string>): ServerWord {
  const serverId = serverOf(headers);
  const first = firstPassResults(headers, serverId, serverDomains);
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
    // A result is one word of letters. Anything else (a quoted text, a sentence) is not a result a server gives, and
    // the Log and the draft for the sender's IT must never show it as one.
    .filter((item) => (item.method === "dmarc" || item.method === "dkim" || item.method === "spf") && /^[a-z]{1,20}$/.test(item.result))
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
 * verify: anybody on the way can write a header with the server's id below it, so a second header in its name leaves
 * the sender unverified. DMARC decides first: a DMARC result for the From domain that is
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
  // A second header in the server's name, whoever wrote it, or a header that cannot be read to its end (see
  // AuthHeader.open), leaves the sender unverified whatever the newest one says.
  if (headers.length > 1 || headers.some((header) => header.open) || differ || dmarc.some((item) => item.result !== "pass") || (dmarcResults.length > 0 && dmarc.length === 0)) {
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
    // Nothing that was read in a header that cannot be read as its server wrote it is told: the sender may have
    // written it.
    return { kind: "unverified", summary: summaryOf(headers.some((header) => header.open) ? [] : results) };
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

/** The results of an explicit failure: DMARC failed for the From domain of the message. */
function failedDmarc(results: readonly AuthResult[], sender: Sender): boolean {
  return dmarcFor(results, sender, true).some((item) => item.result === "fail");
}

/**
 * The headers a failure is read in. Those in the name of the receiving server, from the top; for a newest header of
 * another server (`serverId` null: no receiving hop names its server, see receivingServer) that header alone, taken at
 * its word. Null when there is none to read.
 */
function failureHeaders(values: readonly string[] | undefined, serverId: string | null): AuthHeader[] | null {
  const newest = values?.[0];
  if (serverId === NO_HEADER || newest === undefined) {
    return null;
  }
  return serverId === null ? [parseAuthenticationResults(newest)] : serverHeaders(values, serverId);
}

/**
 * The summary of an explicit failure: a header says DMARC failed for the From domain of the message. Null when none
 * says so. Read where a failure only makes the add-on more careful (the mark of a forged message in the Log, a Block
 * that only moves the message): every header in the receiving server's name from the top is read, since a header below
 * its own can only add a failure, and a newest header of another server is taken at its word. Whether the receiving
 * server itself failed a From the white list holds is asked with trustFailure.
 */
export function explicitFailure(values: readonly string[] | undefined, sender: Sender, serverId: string | null): string | null {
  const headers = failureHeaders(values, serverId);
  if (headers === null) {
    return null;
  }
  const results = headers.flatMap((header) => header.results);
  return failedDmarc(results, sender) ? summaryOf(results) : null;
}

/**
 * Whether SPF failed where DMARC did not judge and nothing vouched, in the results of one header: no DMARC verdict
 * about that From (none at all, one about another From, or only "none", as for a domain that publishes no policy), SPF
 * failed for an envelope sender at the From's own registrable domain (`spf=fail smtp.mailfrom=...`: the domain's own
 * word that the sending host may not send for it), and neither a passing DKIM signature of that domain nor an ARC chain
 * the server accepted (`arc=pass`, a forwarder it trusts). Nothing then says that the From's domain sent the message,
 * and its own policy says that it did not.
 *
 * Kept this narrow so that real mail of a sender the user writes to stays trusted: "softfail", "neutral" and "none"
 * say nothing certain; a mailing list or a forwarder that sends with an envelope sender of its own leaves SPF about
 * another domain; a forward that keeps the envelope sender still carries the sender's DKIM signature; and a message
 * with no authentication at all for the domain is trusted.
 */
function failedSpf(results: readonly AuthResult[], sender: Sender): boolean {
  if (dmarcFor(results, sender, true).some((item) => item.result !== "none")) {
    // DMARC judged this From: its verdict stands (see failedDmarc).
    return false;
  }
  /** A host at the From's own registrable domain. */
  const ofDomain = (host: string | null): boolean => host !== null && registrableDomain(host) === sender.domain;
  const failed = results.some((item) => item.method === "spf" && item.result === "fail" && ofDomain(hostOf(item.properties.get("smtp.mailfrom"))));
  const vouched = results.some(
    (item) =>
      (item.method === "arc" && item.result === "pass") ||
      (item.method === "dkim" && item.result === "pass" && ofDomain(hostOf(item.properties.get("header.d") ?? item.properties.get("header.i")))),
  );
  return failed && !vouched;
}

/**
 * The ARC verdicts of a header that says nothing of the sender, or null for any other header: it holds a verdict on an
 * ARC chain (anything but "none", which says that the message carries no chain) and no DKIM, SPF or DMARC result. The
 * receiving server writes such a header at the second pass of a message it took in twice (see firstPassResults), where
 * it checks no sender. serverWord puts what the server found at the first pass in its place when that can be read, so
 * a header of this kind that is still asked about is one whose first pass cannot be read: the server rejected the
 * chain (`arc=reject`), a domain sealed it that is neither the server's own nor named by the user, or the chain holds
 * headers that keep it from being read. A server that writes one header per check writes such a header too, above its
 * checks of the sender: trustFailure tells the two apart by the headers in the server's name below it.
 */
function uncheckedPass(header: AuthHeader): string | null {
  const verdicts = header.results.filter((item) => item.method === "arc" && item.result !== "none" && /^[a-z]{1,20}$/.test(item.result));
  if (verdicts.length === 0 || header.results.some((item) => item.method === "dkim" || item.method === "spf" || item.method === "dmarc")) {
    return null;
  }
  return verdicts.map((item) => `arc=${item.result}`).join(", ").slice(0, SUMMARY_LIMIT);
}

/** What keeps the white list from trusting a From. */
export interface TrustFailure {
  /** What the header found, for the Log. Empty for a header that cannot be read as its server wrote it. */
  summary: string;
  /**
   * The receiving server itself failed the From, in its own newest header (or in what it found at the first pass, see
   * serverWord), or its word about the sender cannot be read (see `unchecked`). Only then is the message decided as
   * mail of a sender on neither list and scored by an AI service (owner decisions of 2026-12-01 and 2026-12-02). Any
   * other sign of a failure withholds trust as before those decisions: the message is not sent anywhere and stays
   * where it is.
   */
  byServer: boolean;
  /**
   * The server failed nothing, but its word about the sender cannot be read: it took the message in twice and what it
   * found at the first pass is not there to read (see uncheckedPass), or its own newest header cannot be read as it
   * wrote it (see AuthHeader.open).
   */
  unchecked?: true;
}

/**
 * What keeps the white list from trusting a From, or null.
 * - `byServer`: the receiving server's own newest header says DMARC failed for the From, or SPF failed where DMARC did
 *   not judge and nothing vouched (see failedSpf).
 * - `byServer` and `unchecked`, the server's word that cannot be read (owner decision of 2026-12-02: whoever sends a
 *   message can keep the server's word from being read, so a From the white list holds is not trusted without it):
 *   - the server's only header says nothing of the sender because the server took the message in twice, and what it
 *     found at the first pass cannot be read (see uncheckedPass). The summary is the server's verdict on the chain.
 *   - the server's own newest header cannot be read as the server wrote it (see AuthHeader.open and tokenize): text
 *     of the sender that the server copied into it left a mark there. Whatever results were read in it, also a
 *     failure, are then not told at all, since the sender may have written them: the summary is empty.
 * - Not `byServer`, which costs the sender's real mail nothing but its trust:
 *   - a header in the server's name below its own says DMARC failed (anybody on the way can write one);
 *   - the server's newest header holds only a verdict on an ARC chain while more headers in its name stand below it. A
 *     server that writes one header per check looks so for every message that carries a chain, redirected or not, and
 *     its checks of the sender stand in those headers: such mail is not sent to an AI service. Nor is it trusted,
 *     since on a server that leaves a header in its own name in a message it takes in, the sender can have written
 *     the headers below;
 *   - the newest header is another server's and says either, or cannot be read (no receiving hop names its server: a
 *     filtering service in front of the mailbox server, or a hop that cannot be read), taken at its word.
 * A newest header that names no server (`serverId` NO_ID) is the receiving server's own by its shape alone, as
 * everywhere else: a failure in it is `byServer`.
 */
export function trustFailure(values: readonly string[] | undefined, sender: Sender, serverId: string | null): TrustFailure | null {
  const headers = failureHeaders(values, serverId);
  const newest = headers?.[0];
  if (headers === null || newest === undefined) {
    return null;
  }
  const own = serverId !== null;
  if (own && newest.open) {
    return { summary: "", byServer: true, unchecked: true };
  }
  const results = headers.flatMap((header) => header.results);
  if (failedDmarc(newest.results, sender) || failedSpf(newest.results, sender)) {
    // The summary holds the newest header alone: what stands below it is not the server's own finding.
    return { summary: summaryOf(newest.results), byServer: own };
  }
  const unchecked = own ? uncheckedPass(newest) : null;
  if (unchecked !== null) {
    return headers.length === 1 ? { summary: unchecked, byServer: true, unchecked: true } : { summary: unchecked, byServer: false };
  }
  if (failedDmarc(results, sender)) {
    return { summary: summaryOf(results), byServer: false };
  }
  // Another server's header that cannot be read: nothing of what was read in it is told either.
  return newest.open ? { summary: "", byServer: false } : null;
}
