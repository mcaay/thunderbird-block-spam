// Whether the receiving server verified the sender of a message, from the Authentication-Results headers (RFC 8601)
// that the server of the account wrote. From is written by whoever sends the message, and so can any header, so an
// AI verdict puts a sender on the black list only when the server's own header shows that the address was verified.

import { normalizeDomain, registrableDomain } from "./address";
import type { KeyValueStore } from "./ports";
import type { Sender } from "./types";

/** The longest summary of the results that the log keeps. */
const SUMMARY_LIMIT = 200;

/**
 * - verified: DMARC passed for the sender's domain, or with no DMARC result a DKIM signature of the sender's
 *   registrable domain passed, in the headers of the account's server.
 * - unverified: the account's server checked the message and shows neither.
 * - unknown: nothing can be said. no-header: the message carries no header of the account's server, or that server
 *   writes none. foreign: the newest header was written by somebody else, or the account's server is not known yet.
 */
export type SenderCheck =
  | { kind: "verified" }
  | { kind: "unverified"; summary: string }
  | { kind: "unknown"; why: "no-header" | "foreign" };

export interface AuthResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

export interface AuthHeader {
  /** The server that wrote the header, lowercased. Null when the header names none, as some servers write it. */
  authservId: string | null;
  results: AuthResult[];
}

interface Token {
  text: string;
  /** A quoted string: never a separator, whatever it holds. */
  quoted: boolean;
}

/**
 * The parts of a header value between the semicolons, as tokens, read left to right: a quoted string (with its
 * backslash escapes) is one token and never split, comments (which nest) are dropped, "=" is a token of its own.
 */
function tokenize(value: string): Token[][] {
  const parts: Token[][] = [[]];
  let word = "";
  const current = (): Token[] => parts[parts.length - 1] as Token[];
  const endWord = (): void => {
    if (word !== "") {
      current().push({ text: word, quoted: false });
      word = "";
    }
  };
  let index = 0;
  while (index < value.length) {
    const char = value.charAt(index);
    if (char === '"') {
      endWord();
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
      current().push({ text, quoted: true });
    } else if (char === "(") {
      endWord();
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
      index += 1;
    } else if (char === "=") {
      endWord();
      current().push({ text: "=", quoted: false });
      index += 1;
    } else if (/\s/.test(char)) {
      endWord();
      index += 1;
    } else {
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
      const key = name.text.toLowerCase();
      if (!properties.has(key)) {
        properties.set(key, value.text);
      }
      index += 2;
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

/** The registrable domain a property names, or null. An identity such as "@mail.example.com" names its domain. */
function domainOf(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const domain = normalizeDomain(value.slice(value.lastIndexOf("@") + 1).replace(/\.$/, ""));
  return domain === null ? null : registrableDomain(domain);
}

/** What a message's first Authentication-Results header says about who wrote it, as the account remembers it. */
export const NO_HEADER = "";
/** The first header names no server. Never an authserv-id: a "(" starts a comment, so no parsed id holds one. */
export const NO_ID = "(none)";

/** The sample a message gives for learning which server writes the headers of its account. */
export function firstAuthservId(values: readonly string[] | undefined): string {
  const newest = values?.[0];
  if (newest === undefined) {
    return NO_HEADER;
  }
  return parseAuthenticationResults(newest).authservId ?? NO_ID;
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

/** The DMARC results about the sender's From domain. `fromHeader`: a result without header.from is about it too. */
function dmarcFor(results: readonly AuthResult[], sender: Sender, fromHeader: boolean): AuthResult[] {
  return results.filter((item) => {
    if (item.method !== "dmarc") {
      return false;
    }
    const domain = domainOf(item.properties.get("header.from"));
    return domain === null ? fromHeader && !item.properties.has("header.from") : domain === sender.domain;
  });
}

function summaryOf(results: readonly AuthResult[]): string {
  const summary = results
    .filter((item) => item.method === "dmarc" || item.method === "dkim")
    .map((item) => {
      const name = item.method === "dmarc" ? "header.from" : item.properties.has("header.d") ? "header.d" : "header.i";
      const domain = item.properties.get(name);
      return domain === undefined ? `${item.method}=${item.result}` : `${item.method}=${item.result} ${name}=${domain}`;
    })
    .join(", ");
  return (summary === "" ? "none" : summary).slice(0, SUMMARY_LIMIT);
}

/**
 * Checks the sender against the headers that the account's server wrote. `usualId` is the id the account's mail
 * usually carries (see AuthServMemory): NO_HEADER when its server writes none, null while that is not known.
 * Thunderbird lists the values of a header from the top of the message, the newest first. DMARC decides first: a
 * DMARC result for the From domain that is not "pass", or two DMARC results that differ, leave the sender unverified
 * whatever DKIM says. `fromHeader` is true when the sender is the From of the message itself.
 */
export function checkSender(values: readonly string[] | undefined, sender: Sender, fromHeader: boolean, usualId: string | null): SenderCheck {
  if (usualId === null) {
    return { kind: "unknown", why: "foreign" };
  }
  if (usualId === NO_HEADER || values === undefined || values.length === 0) {
    return { kind: "unknown", why: "no-header" };
  }
  const headers = serverHeaders(values, usualId);
  if (headers === null) {
    return { kind: "unknown", why: "foreign" };
  }
  const results = headers.flatMap((header) => header.results);
  const dmarcResults = results.filter((item) => item.method === "dmarc");
  const dmarc = dmarcFor(results, sender, fromHeader);
  const differ = new Set(dmarcResults.map((item) => item.result)).size > 1;
  let verified: boolean;
  // DMARC results only about another From domain: the server read another From than Thunderbird did.
  if (differ || dmarc.some((item) => item.result !== "pass") || (dmarcResults.length > 0 && dmarc.length === 0)) {
    verified = false;
  } else if (dmarc.length > 0) {
    verified = true;
  } else {
    verified = results.some(
      (item) => item.method === "dkim" && item.result === "pass" && domainOf(item.properties.get("header.d") ?? item.properties.get("header.i")) === sender.domain,
    );
  }
  return verified ? { kind: "verified" } : { kind: "unverified", summary: summaryOf(results) };
}

/**
 * The summary of an explicit failure: the account's server says DMARC failed for the From domain of the message.
 * Null when it says nothing of the kind, also when the header is not the server's or the server is not known yet.
 */
export function explicitFailure(values: readonly string[] | undefined, sender: Sender, usualId: string | null): string | null {
  if (usualId === null || usualId === NO_HEADER) {
    return null;
  }
  const headers = serverHeaders(values, usualId);
  if (headers === null) {
    return null;
  }
  const results = headers.flatMap((header) => header.results);
  return dmarcFor(results, sender, true).some((item) => item.result === "fail") ? summaryOf(results) : null;
}

/** The storage key of AuthServMemory. */
export const KEY_AUTHSERV = "authservIds";

/** How many messages per account the memory keeps. */
export const AUTHSERV_SAMPLES = 20;
/** Fewer samples than this say nothing yet. */
export const AUTHSERV_MIN_SAMPLES = 5;

/**
 * Which server writes the Authentication-Results headers of each account: the first id of the last 20 handled
 * messages. The usual id is the one that more than half of them carry, once there are at least five. It is stored
 * under its own key; data that does not validate is dropped, which only means it is learned again.
 */
export class AuthServMemory {
  private readonly samples: Map<string, string[]>;

  constructor(
    private readonly store: KeyValueStore | null,
    private readonly key: string,
    raw: unknown,
  ) {
    this.samples = new Map();
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [accountId, list] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(list) && list.every((item) => typeof item === "string" && item.length <= 255)) {
          this.samples.set(accountId, (list as string[]).slice(-AUTHSERV_SAMPLES));
        }
      }
    }
  }

  /** The id the account's mail usually carries, NO_HEADER when its server writes none, null while not known. */
  usual(accountId: string): string | null {
    const list = this.samples.get(accountId) ?? [];
    if (list.length < AUTHSERV_MIN_SAMPLES) {
      return null;
    }
    const counts = new Map<string, number>();
    for (const id of list) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const [id, count] of counts) {
      if (count * 2 > list.length) {
        return id;
      }
    }
    return null;
  }

  /** Remembers the first id of a handled message. Stored only when the memory changed. */
  async record(accountId: string, id: string): Promise<void> {
    const list = this.samples.get(accountId) ?? [];
    const next = [...list, id.slice(0, 255)].slice(-AUTHSERV_SAMPLES);
    if (next.length === list.length && next.every((item, index) => item === list[index])) {
      return;
    }
    this.samples.set(accountId, next);
    await this.store?.set({ [this.key]: Object.fromEntries(this.samples) });
  }

  /** Forgets everything, as a reset does. */
  clear(): void {
    this.samples.clear();
  }
}
