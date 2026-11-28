// Whether the receiving server verified the sender of a message, from the newest
// Authentication-Results header (RFC 8601). From is written by whoever sends the
// message, so an AI verdict puts a sender on the black list only when nothing shows
// that the address was forged.

import { normalizeDomain, registrableDomain } from "./address";
import type { Sender } from "./types";

/** The longest summary of the results that the log keeps. */
const SUMMARY_LIMIT = 200;

/**
 * - verified: DMARC passed for the sender's domain, or a DKIM signature of the sender's registrable domain passed.
 * - unverified: the receiving server checked the message and shows neither.
 * - unknown: the message carries no Authentication-Results header, so nothing can be said.
 */
export type SenderCheck = { kind: "verified" } | { kind: "unverified"; summary: string } | { kind: "unknown" };

interface AuthResult {
  method: string;
  result: string;
  properties: Map<string, string>;
}

/** The text without comments, which can nest and can hold quoted characters. */
function withoutComments(text: string): string {
  let kept = "";
  let depth = 0;
  let escaped = false;
  for (const char of text) {
    if (escaped) {
      escaped = false;
      if (depth === 0) {
        kept += char;
      }
    } else if (char === "\\") {
      escaped = true;
      if (depth === 0) {
        kept += char;
      }
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
      kept += " ";
    } else if (depth === 0) {
      kept += char;
    }
  }
  return kept;
}

/** The results of one header value. The first part names the server that wrote it and is skipped. */
export function parseAuthenticationResults(value: string): AuthResult[] {
  const results: AuthResult[] = [];
  const parts = withoutComments(value).replace(/\s*=\s*/g, "=").split(";").slice(1);
  for (const part of parts) {
    const [head, ...rest] = part.trim().split(/\s+/);
    const separator = head?.indexOf("=") ?? -1;
    if (head === undefined || separator <= 0) {
      continue; // "none": the server checked nothing
    }
    const properties = new Map<string, string>();
    for (const token of rest) {
      const at = token.indexOf("=");
      if (at > 0) {
        properties.set(token.slice(0, at).toLowerCase(), token.slice(at + 1).replace(/^"|"$/g, ""));
      }
    }
    results.push({ method: head.slice(0, separator).toLowerCase().replace(/\/.*$/, ""), result: head.slice(separator + 1).toLowerCase(), properties });
  }
  return results;
}

/** The registrable domain a property names, or null. An identity such as "@mail.example.com" names its domain. */
function domainOf(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const domain = normalizeDomain(value.slice(value.lastIndexOf("@") + 1).replace(/\.$/, ""));
  return domain === null ? null : registrableDomain(domain);
}

/**
 * Checks the sender against the newest Authentication-Results header, the one the receiving server added last.
 * Thunderbird lists the values of a header from the top of the message, so it is the first one; older ones can
 * come from anybody on the way and are never read. `fromHeader` is true when the sender is the From of the message
 * itself, which a DMARC result without `header.from` is about.
 */
export function checkSender(values: readonly string[] | undefined, sender: Sender, fromHeader: boolean): SenderCheck {
  const newest = values?.[0];
  if (newest === undefined) {
    return { kind: "unknown" };
  }
  const results = parseAuthenticationResults(newest);
  const verified = results.some((item) => {
    if (item.result !== "pass") {
      return false;
    }
    if (item.method === "dmarc") {
      const domain = domainOf(item.properties.get("header.from"));
      return domain === null ? fromHeader && !item.properties.has("header.from") : domain === sender.domain;
    }
    return item.method === "dkim" && domainOf(item.properties.get("header.d") ?? item.properties.get("header.i")) === sender.domain;
  });
  if (verified) {
    return { kind: "verified" };
  }
  const summary = results
    .filter((item) => item.method === "dmarc" || item.method === "dkim")
    .map((item) => {
      const name = item.method === "dmarc" ? "header.from" : item.properties.has("header.d") ? "header.d" : "header.i";
      const domain = item.properties.get(name);
      return domain === undefined ? `${item.method}=${item.result}` : `${item.method}=${item.result} ${name}=${domain}`;
    })
    .join(", ");
  return { kind: "unverified", summary: (summary === "" ? "none" : summary).slice(0, SUMMARY_LIMIT) };
}
