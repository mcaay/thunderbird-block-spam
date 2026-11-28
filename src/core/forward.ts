// Effective sender resolution, including wrapped forwards.

import { normalizeAddress, parseSender } from "./address";
import type { Sender } from "./types";

export const DEFAULT_FORWARD_LABELS: readonly string[] = ["From:", "Od:", "Nadawca:"];

/** How many characters of the body are searched for a forwarded-header label. */
export const FORWARD_BODY_LIMIT = 20000;
/**
 * The longest line RFC 5322 allows. A line is cut to it before it is searched, which
 * keeps the address patterns fast on one long line written by a sender.
 */
export const FORWARD_LINE_LIMIT = 998;

/** "unreadable": Thunderbird's parser failed (an exception, not a malformed value), so the sender is not known now. */
export type SenderSource = "from" | "x-original-from" | "x-original-sender" | "attachment" | "body" | "none" | "unreadable";

export interface EffectiveSender {
  /** The sender trust decisions are made about. Null when it could not be determined. */
  sender: Sender | null;
  /** Normalized address of the forwarding mailbox for a wrapped forward, otherwise null. */
  forwarder: string | null;
  source: SenderSource;
}

/** Lazy access to the parts of a message that only wrapped forwards need. */
export interface ForwardSources {
  /** First address of a mailbox header value, or null. */
  parseAddress(raw: string): Promise<string | null>;
  /** All headers, keyed by lowercase name. */
  headers(): Promise<Record<string, string[]>>;
  /** Raw From value of the first attached message (message/rfc822), or null. */
  attachedMessageFrom(): Promise<string | null>;
  /** Plain-text body. */
  bodyText(): Promise<string>;
}

/**
 * The effective sender is the address in From, except when From is a forwarding
 * mailbox. Then it is the first of: X-Original-From, X-Original-Sender, the address
 * on the first body line that starts with a forwarded-header label, the From of the
 * first attached message. The forwarding mailbox itself is never the effective sender.
 *
 * The body line comes before the attachment because the forwarding mailbox writes it,
 * while an attached message is whatever the original sender attached: an inline
 * forward carries those attachments along, so an attached message from a trusted
 * address must not decide whom the forward is from.
 */
export async function resolveEffectiveSender(
  rawFrom: string,
  forwardingMailboxes: ReadonlySet<string>,
  labels: readonly string[],
  sources: ForwardSources,
): Promise<EffectiveSender> {
  let fromAddress: string | null;
  try {
    fromAddress = await sources.parseAddress(rawFrom);
  } catch {
    return { sender: null, forwarder: null, source: "unreadable" };
  }
  const from = fromAddress === null ? null : parseSender(fromAddress);
  if (from === null) {
    return { sender: null, forwarder: null, source: "from" };
  }
  if (!forwardingMailboxes.has(from.address)) {
    return { sender: from, forwarder: null, source: "from" };
  }

  const accept = (raw: string | null): Sender | null => {
    if (raw === null) {
      return null;
    }
    const sender = parseSender(raw);
    return sender !== null && !forwardingMailboxes.has(sender.address) ? sender : null;
  };

  /** Thunderbird's parser failing is not a malformed value: the sender is not known now. */
  const unreadable: EffectiveSender = { sender: null, forwarder: from.address, source: "unreadable" };
  const headers = (await safely(() => sources.headers())) ?? {};
  for (const name of ["x-original-from", "x-original-sender"] as const) {
    for (const value of headers[name] ?? []) {
      let parsed: string | null;
      try {
        parsed = await sources.parseAddress(value);
      } catch {
        return unreadable;
      }
      const sender = accept(parsed);
      if (sender !== null) {
        return { sender, forwarder: from.address, source: name };
      }
    }
  }

  const body = await safely(() => sources.bodyText());
  if (body !== null) {
    const sender = accept(extractForwardedFrom(body, labels));
    if (sender !== null) {
      return { sender, forwarder: from.address, source: "body" };
    }
  }

  const attachedFrom = await safely(() => sources.attachedMessageFrom());
  if (attachedFrom !== null) {
    let parsed: string | null;
    try {
      parsed = await sources.parseAddress(attachedFrom);
    } catch {
      return unreadable;
    }
    const sender = accept(parsed);
    if (sender !== null) {
      return { sender, forwarder: from.address, source: "attachment" };
    }
  }

  return { sender: null, forwarder: from.address, source: "none" };
}

async function safely<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** A line of a forwarded-header block: a short label, a colon and a value ("Subject: Hello", "Wysłano: wtorek"). */
const HEADER_LINE = /^[\p{L}][\p{L}\p{M} .-]{0,30}[*_]*\s*:\s*\S/u;

/**
 * Returns the address on the labelled line of the forwarded-header block at the top of the forwarded part, or
 * null. That block is the first group of header lines in the body: the forwarding mailbox writes it above the
 * forwarded text, after its own note and a separator line, if any. A labelled line further down, in quoted text or
 * in the forwarded text itself, was written by somebody else and never names the sender.
 */
export function extractForwardedFrom(body: string, labels: readonly string[]): string | null {
  const wanted = labels.map(normalizeLabel).filter((label) => label !== "");
  if (wanted.length === 0) {
    return null;
  }
  let inBlock = false;
  for (const rawLine of body.slice(0, FORWARD_BODY_LIMIT).split(/\r?\n/)) {
    // The emphasis marks that HTML to text conversion leaves around bold labels. A quote marker is kept: quoted text
    // is never the forwarding mailbox's block.
    const line = rawLine.slice(0, FORWARD_LINE_LIMIT).replace(/^[\s*_]+/, "");
    if (line === "") {
      continue;
    }
    if (!HEADER_LINE.test(line)) {
      if (inBlock) {
        return null; // the block ended without a labelled line
      }
      continue;
    }
    inBlock = true;
    const lower = line.toLowerCase();
    for (const label of wanted) {
      if (!lower.startsWith(label)) {
        continue;
      }
      const rest = line.slice(label.length).replace(/^[*_]*\s*:/, "");
      if (rest === line.slice(label.length)) {
        continue; // the label is not followed by a colon, for example "Fromage"
      }
      return addressInText(rest);
    }
  }
  return null;
}

/** Label without its colon, lowercased: "From:" becomes "from". */
function normalizeLabel(label: string): string {
  return label.trim().replace(/:$/, "").trim().toLowerCase();
}

function addressInText(text: string): string | null {
  const candidates = [
    /<\s*([^<>\s]+@[^<>\s]+)\s*>/, // Name <address>
    /\[mailto:\s*([^\]\s]+@[^\]\s]+)\s*\]/i, // Name [mailto:address]
    /([^\s<>()[\],;:"]+@[^\s<>()[\],;:"]+)/, // bare address
  ];
  for (const pattern of candidates) {
    const match = pattern.exec(text);
    if (match?.[1] !== undefined) {
      const address = normalizeAddress(match[1].replace(/^mailto:/i, "").replace(/[.*_]+$/, ""));
      if (address !== null) {
        return address;
      }
    }
  }
  return null;
}
