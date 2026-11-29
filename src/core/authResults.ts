// Whether the receiving server verified the sender of a message, from the Authentication-Results headers (RFC 8601)
// that the server of the account wrote. From is written by whoever sends the message, and so can any header, so an
// AI verdict puts a sender on the black list only when the server's own header shows that the address was verified.

import { isIpLiteral, normalizeDomain, registrableDomain } from "./address";
import type { KeyValueStore } from "./ports";
import { isRecord } from "./settings";
import type { Sender } from "./types";

/** The longest summary of the results that the log keeps. */
const SUMMARY_LIMIT = 200;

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
 * - unknown: nothing can be said. no-header: the message carries no header of the account's server, or that server
 *   writes none. foreign: the newest header was written by another server than the account's. learning: the
 *   account's server is not known yet. unnamed: the account's server writes headers that name no server, which
 *   anybody on the way can write as well.
 */
type SenderCheck =
  | { kind: "verified"; domain: boolean }
  | { kind: "unverified"; summary: string }
  | { kind: "unknown"; why: "no-header" | "foreign" | "learning" | "unnamed" };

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

/** What a message's first Authentication-Results header says about who wrote it, as the account remembers it. */
export const NO_HEADER = "";
/** The first header names no server. Never an authserv-id: a "(" starts a comment, so no parsed id holds one. */
export const NO_ID = "(none)";

/** What a message says about the server that writes its account's headers: the first id, and how many headers carry it from the top. */
interface AuthSample {
  id: string;
  /** How many headers from the top carry the id; 0 without a header. */
  count: number;
}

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
 * The sample a message gives for learning which server writes the headers of its account. A header that names a
 * server counts only when that server is one of the receiving server's own hops (see receivingDomains): a header that
 * came with the message gives no sample (null). Headers that name no server are taken as they are.
 */
export function authSample(values: readonly string[] | undefined, received: readonly string[] | undefined): AuthSample | null {
  const list = values ?? [];
  const newest = list[0];
  if (newest === undefined) {
    return { id: NO_HEADER, count: 0 };
  }
  const id = parseAuthenticationResults(newest).authservId ?? NO_ID;
  if (id !== NO_ID) {
    const host = normalizeDomain(id.replace(/\.$/, ""));
    if (host === null || !receivingDomains(received).has(registrableDomain(host))) {
      return null;
    }
  }
  return { id, count: serverHeaders(list, id)?.length ?? 0 };
}

/**
 * The headers the account's server wrote: from the top, as long as they carry the usual id, since some servers write
 * one header per check. Null when the newest header is somebody else's.
 */
function serverHeaders(values: readonly string[] | undefined, usualId: string): AuthHeader[] | null {
  const headers: AuthHeader[] = [];
  for (const value of values ?? []) {
    const header = parseAuthenticationResults(value);
    if ((header.authservId ?? NO_ID) !== usualId) {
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
 * Checks the sender against the headers that the account's server wrote. `usualId` is the id the account's mail
 * usually carries (see AuthServMemory): NO_HEADER when its server writes none, NO_ID when its headers name no server
 * (they verify nobody), null while that is not known.
 * `usualCount` is how many headers with that id its mail usually carries from the top.
 * Thunderbird lists the values of a header from the top of the message, the newest first. Only the newest header can
 * verify: anybody on the way can write a header with the server's id below it, so more such headers than the account
 * usually has, or a pass in a later one, leave the sender unverified. DMARC decides first: a DMARC result for the From
 * domain that is not "pass", or two DMARC results that differ, leave the sender unverified whatever DKIM says.
 * `fromHeader` is true when the sender is the From of the message itself.
 */
export function checkSender(values: readonly string[] | undefined, sender: Sender, fromHeader: boolean, usualId: string | null, usualCount = 1): SenderCheck {
  if (usualId === null) {
    // Still learned from mail of senders on the white list (see AuthServMemory): no header is anybody's word yet.
    return { kind: "unknown", why: "learning" };
  }
  if (usualId === NO_HEADER || values === undefined || values.length === 0) {
    return { kind: "unknown", why: "no-header" };
  }
  const headers = serverHeaders(values, usualId);
  if (headers === null) {
    return { kind: "unknown", why: "foreign" };
  }
  if (usualId === NO_ID) {
    // A header that names no server is the account's by its shape alone: it never verifies anybody.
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
  if (headers.length > Math.max(1, usualCount) || passesBelow || differ || dmarc.some((item) => item.result !== "pass") || (dmarcResults.length > 0 && dmarc.length === 0)) {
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
 * The summary of an explicit failure: the account's server says DMARC failed for the From domain of the message.
 * Null when it says nothing of the kind, also when the header is not the server's or the server is not known yet.
 */
export function explicitFailure(values: readonly string[] | undefined, sender: Sender, usualId: string | null): string | null {
  if (usualId === NO_HEADER) {
    return null;
  }
  // Before the account's server is known, the newest header is taken at its word for a failure. A failure only ever
  // withholds trust (the message stays where it is and is never sent), so a forged one costs nothing, while waiting
  // until the server is known would trust a forged client in the first days.
  const newest = values?.[0];
  const headers = usualId === null ? (newest === undefined ? null : [parseAuthenticationResults(newest)]) : serverHeaders(values, usualId);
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
 * signature; and a message with no authentication at all for the domain is trusted as before. Only the headers the
 * server usually writes are read, from the top (`usualCount` of them), so that a header in its name further down,
 * which anybody on the way can write, never clears a message. Before the server is known, the newest header is taken
 * at its word, as for an explicit failure: a failure only withholds trust. Null otherwise.
 */
export function spfFailure(values: readonly string[] | undefined, sender: Sender, usualId: string | null, usualCount = 1): string | null {
  if (usualId === NO_HEADER) {
    return null;
  }
  const newest = values?.[0];
  const headers = usualId === null ? (newest === undefined ? null : [parseAuthenticationResults(newest)]) : serverHeaders(values, usualId);
  if (headers === null) {
    return null;
  }
  const results = headers.slice(0, Math.max(1, usualCount)).flatMap((header) => header.results);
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
 * What keeps the white list from trusting a From: the account's server explicitly failed it (see explicitFailure), or
 * its SPF failed while nothing vouched for it and DMARC did not judge (see spfFailure). The summary, or null.
 */
export function trustFailure(values: readonly string[] | undefined, sender: Sender, usualId: string | null, usualCount = 1): string | null {
  return explicitFailure(values, sender, usualId) ?? spfFailure(values, sender, usualId, usualCount);
}


/** How many messages per account the memory keeps. */
export const AUTHSERV_SAMPLES = 20;
/** Fewer samples than this say nothing yet. */
export const AUTHSERV_MIN_SAMPLES = 5;
/** The samples that establish an id, or change it, come from at least this many sender domains... */
const AUTHSERV_MIN_DOMAINS = 3;
/** ...on at least this many different days. */
const AUTHSERV_MIN_DAYS = 3;
/** At most this many samples of one day are kept, so that the samples always span several days. */
const AUTHSERV_PER_DAY = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What one sample of the memory says, with where and when it came from. */
interface Sample extends AuthSample {
  /** A digest of the sender's registrable domain: the memory holds no domain itself. */
  domain: string;
  /** The day the message was handled, in days since 1970 (UTC). */
  day: number;
}

/** What the memory keeps of one account: the established id, null while there is none, and the last samples. */
interface AccountServer {
  usual: string | null;
  samples: Sample[];
}

/** A stored sample: [id, count, digest of the sender's domain, day]. */
type StoredSample = [string, number, string, number];

function isStoredSample(value: unknown): value is StoredSample {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    typeof value[0] === "string" &&
    value[0].length <= 255 &&
    Number.isInteger(value[1]) &&
    (value[1] as number) >= 0 &&
    (value[1] as number) <= 1000 &&
    typeof value[2] === "string" &&
    /^[0-9a-f]{8}$/.test(value[2]) &&
    Number.isInteger(value[3]) &&
    (value[3] as number) >= 0
  );
}

/** A short digest of a domain (FNV-1a, 32 bits): only whether two samples come from the same domain is needed. */
function domainDigest(domain: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < domain.length; index += 1) {
    hash ^= domain.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Samples that come from enough sender domains on enough days to establish what they agree on. */
function spread(samples: readonly Sample[]): boolean {
  return new Set(samples.map((item) => item.domain)).size >= AUTHSERV_MIN_DOMAINS && new Set(samples.map((item) => item.day)).size >= AUTHSERV_MIN_DAYS;
}

/**
 * Which server writes the Authentication-Results headers of each account, learned only from direct messages of
 * senders on the white list, recorded after the check of a failed From and never from a From that failed, was
 * recovered or names several authors: anybody can send mail from unknown senders in bulk, with any header in it.
 * The first learning takes the id that more than half of at least five such messages carry, once the messages with
 * it come from at least three sender domains on at least three days. An established id changes only when all of the
 * last 20 samples carry the new one, from at least three sender domains on at least three days. The state that the
 * server writes none never changes through samples, so that forged headers in mail that names a client cannot teach
 * a server: it is learned again only after a reset or with "Learn the server again". No id but that one is
 * established or taken while one of the kept samples carries no header: mixed samples leave the server unknown, and
 * nothing is listed. At most six samples of a day are kept. A header that names a server gives a sample only when
 * that server is one of the receiving server's own hops (see authSample). It is stored under its own key; data that
 * does not validate is dropped and learned anew.
 */
export class AuthServMemory {
  private readonly accounts: Map<string, AccountServer>;

  constructor(
    private readonly store: KeyValueStore | null,
    private readonly key: string,
    raw: unknown,
  ) {
    this.accounts = new Map();
    if (isRecord(raw)) {
      for (const [accountId, value] of Object.entries(raw)) {
        if (!isRecord(value)) {
          continue;
        }
        const { usual, samples } = value as { usual?: unknown; samples?: unknown };
        if ((usual === null || (typeof usual === "string" && usual.length <= 255)) && Array.isArray(samples) && samples.every(isStoredSample)) {
          this.accounts.set(accountId, { usual, samples: samples.slice(-AUTHSERV_SAMPLES).map(([id, count, domain, day]) => ({ id, count, domain, day })) });
        }
      }
    }
  }

  /** The id the account's mail usually carries, NO_HEADER when its server writes none, null while not known. */
  usual(accountId: string): string | null {
    return this.accounts.get(accountId)?.usual ?? null;
  }

  /**
   * How many headers with the usual id the account's mail usually carries from the top: the count most samples with
   * that id show (the smaller one when two are as frequent), 1 when none does.
   */
  usualCount(accountId: string): number {
    const memory = this.accounts.get(accountId);
    const counts = new Map<number, number>();
    for (const sample of memory?.samples ?? []) {
      if (sample.id === memory?.usual && sample.count > 0) {
        counts.set(sample.count, (counts.get(sample.count) ?? 0) + 1);
      }
    }
    let best = 1;
    let frequency = 0;
    for (const [count, times] of counts) {
      if (times > frequency || (times === frequency && count < best)) {
        best = count;
        frequency = times;
      }
    }
    return best;
  }

  /**
   * Remembers the sample of a direct message from a sender on the white list (see authSample), with the registrable
   * domain of its sender and the time it was handled. Stored only when the memory changed.
   */
  async record(accountId: string, sample: AuthSample & { domain: string; time: number }): Promise<void> {
    const memory = this.accounts.get(accountId) ?? { usual: null, samples: [] };
    const id = sample.id.slice(0, 255);
    const next: Sample = {
      id,
      count: Math.max(0, Math.min(1000, Math.trunc(sample.count))),
      domain: domainDigest(sample.domain),
      day: Math.max(0, Math.floor(sample.time / DAY_MS)),
    };
    let samples = [...memory.samples];
    const sameDay = samples.reduce((last, item, index) => (item.day === next.day ? index : last), -1);
    if (sameDay >= 0 && samples.filter((item) => item.day === next.day).length >= AUTHSERV_PER_DAY) {
      // A day already gave its share: its newest sample stands for it, so that the samples keep spanning several days.
      samples[sameDay] = next;
    } else {
      samples = [...samples, next].slice(-AUTHSERV_SAMPLES);
    }
    // A server is never learned while a kept sample carries no header: a client's real mail without one says that the
    // server may write none, and then every header in the others came with the message.
    const mayTake = (candidate: string): boolean => candidate === NO_HEADER || samples.every((item) => item.id !== NO_HEADER);
    let usual = memory.usual;
    if (usual === null) {
      if (samples.length >= AUTHSERV_MIN_SAMPLES) {
        const candidate = samples.find((item) => samples.filter((other) => other.id === item.id).length * 2 > samples.length)?.id;
        if (candidate !== undefined && mayTake(candidate) && spread(samples.filter((item) => item.id === candidate))) {
          usual = candidate;
        }
      }
    } else if (usual !== NO_HEADER && id !== usual && mayTake(id) && samples.length === AUTHSERV_SAMPLES && samples.every((item) => item.id === id) && spread(samples)) {
      usual = id;
    }
    const same =
      usual === memory.usual &&
      samples.length === memory.samples.length &&
      samples.every((item, index) => {
        const before = memory.samples[index];
        return before !== undefined && item.id === before.id && item.count === before.count && item.domain === before.domain && item.day === before.day;
      });
    if (same) {
      return;
    }
    this.accounts.set(accountId, { usual, samples });
    await this.save();
  }

  /** Forgets what was learned of every account, so that it is learned again from the next messages ("Learn the server again"). */
  async forget(): Promise<void> {
    this.accounts.clear();
    await this.save();
  }

  private async save(): Promise<void> {
    await this.store?.set({
      [this.key]: Object.fromEntries(
        [...this.accounts].map(([key, value]) => [key, { usual: value.usual, samples: value.samples.map((item): StoredSample => [item.id, item.count, item.domain, item.day]) }]),
      ),
    });
  }
}
