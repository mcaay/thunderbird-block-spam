// The only text an AI access point ever receives about a message.

export const BODY_LIMIT = 20000;
export const MAX_BODY_MESSAGE_SIZE = 5 * 1024 * 1024;
/** The longest line a header may have by RFC 5322: a longer subject is cut there. */
export const SUBJECT_LIMIT = 998;
/** To and Reply-To name at most this many addresses, then how many more there are. */
export const ADDRESS_LIMIT = 20;

export interface PayloadInput {
  /** Effective sender, or the forwarding mailbox when the original sender was not found. */
  from: string;
  /** The addresses of the Reply-To header, without names, separated by commas. */
  replyTo: string | null;
  /** The addresses of the recipients, without names. */
  to: readonly string[];
  subject: string;
  /** Epoch milliseconds, 0 when unknown. */
  date: number;
  body: string;
}

/**
 * The text sent to the AI. A hostile message cannot make it much larger than its body: the subject is cut at 998
 * characters, and To and Reply-To name their first 20 addresses and how many more there are.
 */
export function buildPayload(input: PayloadInput): string {
  const lines = [`From: ${oneLine(input.from)}`];
  if (input.replyTo !== null && input.replyTo.trim() !== "") {
    lines.push(`Reply-To: ${addressLine(oneLine(input.replyTo).split(",").map((address) => address.trim()))}`);
  }
  lines.push(`To: ${addressLine(input.to.map((address) => oneLine(address)))}`);
  lines.push(`Subject: ${cut(oneLine(input.subject), SUBJECT_LIMIT)}`);
  lines.push(`Date: ${input.date > 0 ? new Date(input.date).toISOString() : ""}`);
  return `${lines.join("\n")}\n\n${truncateBody(input.body)}`;
}

/** The first 20 addresses, then "(and N more)". */
function addressLine(addresses: readonly string[]): string {
  const present = addresses.filter((address) => address !== "");
  const shown = present.slice(0, ADDRESS_LIMIT).join(", ");
  return present.length > ADDRESS_LIMIT ? `${shown} (and ${present.length - ADDRESS_LIMIT} more)` : shown;
}

/** First 20,000 characters, never ending in half of a surrogate pair. */
export function truncateBody(body: string): string {
  return cut(body, BODY_LIMIT);
}

/** The first characters of a text, never ending in half of a surrogate pair. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const part = text.slice(0, limit);
  const last = part.charCodeAt(part.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? part.slice(0, -1) : part;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/** Built-in sample email scored by the Test button of an access point. */
export const SAMPLE_PAYLOAD = buildPayload({
  from: "growth@rankboost-agency.example",
  replyTo: null,
  to: ["office@example.org"],
  subject: "Quick question about your website traffic",
  date: Date.UTC(2026, 0, 15, 9, 30),
  body: [
    "Hi there,",
    "",
    "I came across your website and noticed it is not ranking on the first page of Google",
    "for your main keywords. We are an SEO and link-building agency that has helped more",
    "than 300 companies triple their organic traffic in 90 days.",
    "",
    "Can I send you a free audit and our pricing? We also offer lead generation and",
    "outsourced web development at very competitive rates.",
    "",
    "Best regards,",
    "Mike",
    "Senior Growth Consultant",
  ].join("\n"),
});
