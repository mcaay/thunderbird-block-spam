// The message for the people who run the mail of a sender on the white list whose message the receiving server
// failed (owner decision of 2026-12-01): a real message of somebody the user writes to can fail the server's check
// because the sender's mail server is set up badly, and an AI verdict can then send it to Spam. The Log row of such
// a decision offers a draft that says what the server found. It is built only from what the Log keeps of the server's
// own header, nothing is looked up, and nothing is sent by the add-on: the draft opens in a compose window, and the
// user sends it when they know that the message was real. The server cannot tell a badly set up mail server from
// somebody who forged the address, and neither can the add-on.

import { parseSender, registrableDomain } from "./address";
import { SUMMARY_LIMIT } from "./authResults";
import { serverFailedSender } from "./logAction";
import type { LogEntry, Sender } from "./types";

type Method = "spf" | "dkim" | "dmarc";

/** One result of the server's summary: the check, what it gave, and the domain it was about, when the summary names one. */
export interface Finding {
  method: Method;
  result: string;
  domain: string | null;
}

/** One item of a summary, as summaryOf in core/authResults.ts writes it. */
const ITEM = /^(dmarc|dkim|spf)=([a-z]{1,20})(?: (?:header\.from|header\.d|header\.i|smtp\.mailfrom)=([a-z0-9._-]+))?$/;

/**
 * The results a summary of the Log names, in its order. What is no result of SPF, DKIM or DMARC is left out, and so is
 * the last item of a summary that was cut at its limit, whose domain may be cut too.
 */
export function findings(summary: string): Finding[] {
  const items = summary.split(", ");
  if (summary.length >= SUMMARY_LIMIT) {
    items.pop();
  }
  return items.flatMap((item) => {
    const match = ITEM.exec(item);
    return match === null ? [] : [{ method: match[1] as Method, result: match[2] as string, domain: match[3] ?? null }];
  });
}

/** What a line of the message says: the codes of the messages `itReport_…`. */
export const REPORT_CODES = [
  "spf-fail",
  "spf-softfail",
  "spf-none",
  "spf-neutral",
  "spf-error",
  "spf-foreign",
  "spf-unnamed",
  "dkim-none",
  "dkim-fail",
  "dkim-error",
  "dkim-foreign",
  "dkim-unnamed",
  "dmarc-fail",
  "dmarc-none",
  "dmarc-error",
] as const;
type ReportCode = (typeof REPORT_CODES)[number];

/** One line of the message: what it says, and the values it names. */
export interface ReportLine {
  code: ReportCode;
  args: string[];
}

/**
 * What is wrong, one line per finding, in the order SPF, DKIM, DMARC, each said once. A check that passed for the
 * sender's own domain is no line. One that passed for another domain is: it says nothing of the sender's address, which
 * is why DMARC did not pass. An SPF or DKIM result for which the summary names no domain is told without one (SPF
 * about the name a host announced, for a message without an envelope sender; a signature whose domain was not kept):
 * the sender's domain is never put in its place. A DMARC result is about the From by its nature.
 */
export function reportLines(found: readonly Finding[], sender: Sender): ReportLine[] {
  const lines: ReportLine[] = [];
  const add = (code: ReportCode, ...args: string[]): void => {
    if (!lines.some((line) => line.code === code && line.args.join(" ") === args.join(" "))) {
      lines.push({ code, args });
    }
  };
  const own = (domain: string | null): boolean => domain === null || registrableDomain(domain) === sender.domain;
  for (const method of ["spf", "dkim", "dmarc"] as const) {
    for (const item of found.filter((entry) => entry.method === method)) {
      const domain = item.domain ?? sender.domain;
      if (item.result === "pass") {
        if (method !== "dmarc" && !own(item.domain)) {
          add(`${method}-foreign`, domain, sender.domain);
        }
      } else if (method === "dkim" && item.result === "none") {
        add("dkim-none");
      } else if (method !== "dmarc" && item.domain === null) {
        add(`${method}-unnamed`, item.result);
      } else if (item.result === "fail" || (method !== "dkim" && item.result === "none") || (method === "spf" && (item.result === "softfail" || item.result === "neutral"))) {
        add(`${method}-${item.result}` as ReportCode, domain);
      } else {
        add(`${method}-error`, domain, item.result);
      }
    }
  }
  return lines;
}

/** The sender and the lines of the message a Log row offers, or null when it offers none. */
function reportOf(entry: Pick<LogEntry, "sender" | "via" | "test" | "detail" | "reason" | "decided">): { sender: Sender; lines: ReportLine[] } | null {
  // For a wrapped forward the server's findings are about the forwarding mailbox, not about the sender the row names.
  // Only what the receiving server itself found is told as its finding (see serverFailedSender).
  if (!serverFailedSender(entry) || entry.test || entry.via !== "") {
    return null;
  }
  const sender = parseSender(entry.sender);
  const lines = sender === null ? [] : reportLines(findings(entry.detail), sender);
  return sender === null || lines.length === 0 ? null : { sender, lines };
}

/**
 * Whether a Log row offers the message: the decision is about a direct message of a sender on the white list whose From
 * the receiving server failed, and the Log kept at least one finding to tell.
 */
export function offersReport(entry: Pick<LogEntry, "sender" | "via" | "test" | "detail" | "reason" | "decided">): boolean {
  return reportOf(entry) !== null;
}

/** A draft for a compose window. */
export interface ReportDraft {
  to: string;
  subject: string;
  body: string;
}

type Translate = (key: string, ...substitutions: string[]) => string;
type TranslateCode = (prefix: string, code: string, ...substitutions: string[]) => string;

/**
 * The draft of the message for a Log row, or null when the row offers none. `when` is the time Block Spam handled the
 * message, written for the reader with its time zone: the Log keeps no time of arrival, and the two can lie hours
 * apart, so the draft says which one it gives. `t` and `tCode` give the texts in the language of the interface. The
 * texts are plain text for a message: a no-break space that ties words in the interface is a plain space here. The
 * line of the server's own summary is written from the findings that were read, never from the stored text as it is.
 */
export function senderReport(entry: Pick<LogEntry, "sender" | "via" | "test" | "detail" | "reason" | "decided">, when: string, t: Translate, tCode: TranslateCode): ReportDraft | null {
  const report = reportOf(entry);
  if (report === null) {
    return null;
  }
  const { sender, lines } = report;
  const plain = (text: string): string => text.replace(/\u00a0/g, " ");
  const raw = findings(entry.detail)
    .map((item) => (item.domain === null ? `${item.method}=${item.result}` : `${item.method}=${item.result} (${item.domain})`))
    .join(", ");
  const body = [
    t("itReportIntro", sender.address),
    "",
    t("itReportFound", when),
    ...lines.map((line, index) => `${index + 1}. ${tCode("itReport", line.code, ...line.args)}`),
    "",
    t("itReportRaw", raw),
    "",
    t("itReportEffect", sender.domain),
    t("itReportForged", sender.address),
  ];
  return { to: sender.address, subject: plain(t("itReportSubject", sender.domain)), body: plain(body.join("\n")) };
}
