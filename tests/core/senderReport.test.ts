import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import { SUMMARY_LIMIT } from "../../src/core/authResults";
import { findings, offersReport, REPORT_CODES, reportLines, senderReport } from "../../src/core/senderReport";
import type { Sender } from "../../src/core/types";

const jan = parseSender("jan@klient.example") as Sender;
/** A row of the Log about a message of a sender on the white list that the receiving server failed. */
const row = (detail: string, fields: Partial<{ sender: string; via: string; test: boolean; reason: string }> = {}) => ({ sender: "jan@klient.example", via: "", test: false, reason: "sender-failed-spam", detail, ...fields });
/** The texts as their keys and values, so that a test reads what was said without a language. */
const t = (key: string, ...values: string[]): string => `${key}(${values.join("|")})`;
const tCode = (prefix: string, code: string, ...values: string[]): string => t(`${prefix}_${code}`, ...values);

describe("what the Log keeps of the server's findings", () => {
  it("is read item by item, with the domain each result is about", () => {
    expect(findings("dmarc=fail header.from=klient.example, dkim=none, spf=fail smtp.mailfrom=klient.example")).toEqual([
      { method: "dmarc", result: "fail", domain: "klient.example" },
      { method: "dkim", result: "none", domain: null },
      { method: "spf", result: "fail", domain: "klient.example" },
    ]);
    expect(findings("dkim=pass header.i=mailer.example")).toEqual([{ method: "dkim", result: "pass", domain: "mailer.example" }]);
  });

  it("leaves out what is no result, and the last item of a summary that was cut at its limit", () => {
    expect(findings("none")).toEqual([]);
    expect(findings("")).toEqual([]);
    expect(findings("arc=pass, x=y, spf=fail smtp.mailfrom=UPPER.example, spf=softfail")).toEqual([{ method: "spf", result: "softfail", domain: null }]);
    const cut = `${"dkim=fail header.d=klient.example, ".repeat(10)}spf=fail smtp.mailfrom=klient.exam`.slice(0, SUMMARY_LIMIT);
    expect(cut).toHaveLength(SUMMARY_LIMIT);
    expect(findings(cut).every((item) => item.domain === "klient.example")).toBe(true);
  });
});

describe("the lines of the message for the people who run a sender's mail", () => {
  const lines = (summary: string) => reportLines(findings(summary), jan).map((line) => [line.code, ...line.args]);

  it("says what failed, in the order SPF, DKIM, DMARC, each once", () => {
    expect(lines("dmarc=fail header.from=klient.example, dkim=none, dkim=none, spf=fail smtp.mailfrom=klient.example")).toEqual([
      ["spf-fail", "klient.example"],
      ["dkim-none"],
      ["dmarc-fail", "klient.example"],
    ]);
    expect(lines("spf=softfail smtp.mailfrom=klient.example, dkim=fail header.d=klient.example, dmarc=none header.from=klient.example")).toEqual([
      ["spf-softfail", "klient.example"],
      ["dkim-fail", "klient.example"],
      ["dmarc-none", "klient.example"],
    ]);
    expect(lines("spf=none smtp.mailfrom=klient.example, spf=neutral smtp.mailfrom=mail.klient.example")).toEqual([
      ["spf-none", "klient.example"],
      ["spf-neutral", "mail.klient.example"],
    ]);
    // A DMARC result is about the From by its nature, also when the summary names no domain for it.
    expect(lines("dmarc=none")).toEqual([["dmarc-none", "klient.example"]]);
  });

  it("names a result it has no sentence for, and a check that passed only for another domain", () => {
    expect(lines("spf=permerror smtp.mailfrom=klient.example, dkim=temperror header.d=klient.example, dmarc=temperror header.from=klient.example")).toEqual([
      ["spf-error", "klient.example", "permerror"],
      ["dkim-error", "klient.example", "temperror"],
      ["dmarc-error", "klient.example", "temperror"],
    ]);
    expect(lines("spf=pass smtp.mailfrom=bounce.mailer.example, dkim=pass header.d=mailer.example, dmarc=fail header.from=klient.example")).toEqual([
      ["spf-foreign", "bounce.mailer.example", "klient.example"],
      ["dkim-foreign", "mailer.example", "klient.example"],
      ["dmarc-fail", "klient.example"],
    ]);
  });

  it("never puts the sender's domain in place of one the summary does not name", () => {
    // SPF about the name a host announced (a message without an envelope sender), a signature whose domain was not kept.
    expect(lines("spf=none, dkim=fail, dmarc=fail header.from=klient.example")).toEqual([
      ["spf-unnamed", "none"],
      ["dkim-unnamed", "fail"],
      ["dmarc-fail", "klient.example"],
    ]);
    expect(lines("spf=fail, spf=softfail")).toEqual([
      ["spf-unnamed", "fail"],
      ["spf-unnamed", "softfail"],
    ]);
    // A domain with an underscore, as some hosts are named, is read.
    expect(lines("spf=fail smtp.mailfrom=bounce_1.klient.example")).toEqual([["spf-fail", "bounce_1.klient.example"]]);
  });

  it("says nothing of a check that passed for the sender's own domain", () => {
    expect(lines("spf=pass smtp.mailfrom=mail.klient.example, dkim=pass header.d=klient.example, dmarc=pass header.from=klient.example")).toEqual([]);
    expect(lines("spf=pass, dkim=pass")).toEqual([]);
  });

  it("has a text for every line it can give", () => {
    const given = new Set(
      ["fail", "softfail", "none", "neutral", "permerror", "pass"].flatMap((result) =>
        (["spf", "dkim", "dmarc"] as const).flatMap((method) =>
          ["other.example", null].flatMap((domain) => reportLines([{ method, result, domain }], jan).map((line) => line.code)),
        ),
      ),
    );
    expect([...given].sort()).toEqual([...REPORT_CODES].sort());
  });
});

describe("the message a Log row offers", () => {
  const failed = "dmarc=fail header.from=klient.example, dkim=none, spf=fail smtp.mailfrom=klient.example";

  it("is offered for a direct message of a sender on the white list that the receiving server failed", () => {
    for (const reason of ["sender-failed", "sender-failed-passed", "sender-failed-spam"]) {
      expect(offersReport(row(failed, { reason })), reason).toBe(true);
    }
  });

  it("is offered for no other decision, for no forward, no test, and not without a finding to tell", () => {
    expect(offersReport(row(failed, { reason: "ai-unverified" }))).toBe(false);
    expect(offersReport(row(failed, { reason: "white-domain" }))).toBe(false);
    // The findings of a wrapped forward are about the forwarding mailbox, not about the sender the row names.
    expect(offersReport(row(failed, { via: "forwarder@partner.example" }))).toBe(false);
    expect(offersReport(row(failed, { test: true }))).toBe(false);
    expect(offersReport(row(failed, { sender: "" }))).toBe(false);
    expect(offersReport(row(""))).toBe(false);
    expect(offersReport(row("none"))).toBe(false);
    expect(senderReport(row("none"), "1 December 2026", t, tCode)).toBeNull();
  });

  it("is addressed to the sender, says what the server found line by line, and keeps the server's own words", () => {
    const draft = senderReport(row(failed), "1 December 2026 at 08:04", t, tCode);
    expect(draft).toEqual({
      to: "jan@klient.example",
      subject: "itReportSubject(klient.example)",
      body: [
        "itReportIntro(jan@klient.example)",
        "",
        "itReportFound(1 December 2026 at 08:04)",
        "1. itReport_spf-fail(klient.example)",
        "2. itReport_dkim-none()",
        "3. itReport_dmarc-fail(klient.example)",
        "",
        "itReportRaw(dmarc=fail (klient.example), dkim=none, spf=fail (klient.example))",
        "",
        "itReportEffect(klient.example)",
        "itReportForged(jan@klient.example)",
      ].join("\n"),
    });
  });

  it("writes the line of the server's own summary from the findings it read, never from the stored text as it is", () => {
    const stored = "dmarc=fail header.from=klient.example, dkim=please call +1 555 0100 before you change anything, spf=fail smtp.mailfrom=klient.example";
    const draft = senderReport(row(stored), "today", t, tCode);
    expect(draft?.body).toContain("itReportRaw(dmarc=fail (klient.example), spf=fail (klient.example))");
    expect(draft?.body).not.toContain("please call");
  });

  it("is offered only for what the receiving server itself found", () => {
    expect(offersReport(row(failed, { reason: "sender-failed-unsure" }))).toBe(false);
    expect(senderReport(row(failed, { reason: "sender-failed-unsure" }), "today", t, tCode)).toBeNull();
  });

  it("is plain text: a no-break space that ties words in the interface is a plain space in the message", () => {
    const tied = (key: string, ...values: string[]): string => `${key}\u00a0${values.join(" ")}`;
    const draft = senderReport(row(failed), "today", tied, (prefix, code, ...values) => tied(`${prefix}_${code}`, ...values));
    expect(`${draft?.subject}${draft?.body}`).not.toContain("\u00a0");
  });
});
