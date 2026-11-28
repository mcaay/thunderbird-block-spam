import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import { checkSender, parseAuthenticationResults } from "../../src/core/authResults";
import type { Sender } from "../../src/core/types";

function sender(address: string): Sender {
  const parsed = parseSender(address);
  if (parsed === null) {
    throw new Error(address);
  }
  return parsed;
}

const supplier = sender("invoices@mail.supplier.example");

describe("the newest Authentication-Results header", () => {
  it("verifies the sender by DMARC for its domain", () => {
    const header = "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dkim=none; dmarc=pass (p=reject dis=none) header.from=supplier.example";
    expect(checkSender([header], supplier, true)).toEqual({ kind: "verified" });
  });

  it("verifies the sender by a DKIM signature of its registrable domain", () => {
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=mail.supplier.example header.s=s1; dmarc=none"], supplier, true)).toEqual({ kind: "verified" });
    // An older server writes the identity of the signature instead of its domain.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.i=@supplier.example"], supplier, true)).toEqual({ kind: "verified" });
  });

  it("does not verify a sender whose DKIM signature belongs to another domain", () => {
    const header = "mx.mycompany.example; dkim=pass header.d=bulkmailer.example; dmarc=fail header.from=supplier.example";
    expect(checkSender([header], supplier, true)).toEqual({ kind: "unverified", summary: "dkim=pass header.d=bulkmailer.example, dmarc=fail header.from=supplier.example" });
  });

  it("does not verify a sender when DMARC and DKIM fail", () => {
    expect(checkSender(["mx.mycompany.example; spf=fail; dkim=fail header.d=supplier.example; dmarc=fail header.from=supplier.example"], supplier, true)).toMatchObject({ kind: "unverified" });
  });

  it("does not verify a sender when the server checked nothing", () => {
    expect(checkSender(["mx.mycompany.example; none"], supplier, true)).toEqual({ kind: "unverified", summary: "none" });
  });

  it("says nothing when the message carries no such header", () => {
    expect(checkSender(undefined, supplier, true)).toEqual({ kind: "unknown" });
    expect(checkSender([], supplier, true)).toEqual({ kind: "unknown" });
  });

  it("reads only the header the receiving server added last, never a forged one below it", () => {
    const real = "mx.mycompany.example; dkim=none; dmarc=fail header.from=supplier.example";
    const forged = "mx.supplier.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(checkSender([real, forged], supplier, true)).toMatchObject({ kind: "unverified" });
    expect(checkSender([forged, real], supplier, true)).toEqual({ kind: "verified" });
  });

  it("counts a DMARC pass without the domain only for the From of the message itself", () => {
    expect(checkSender(["mx.mycompany.example; dmarc=pass"], supplier, true)).toEqual({ kind: "verified" });
    // The sender of a wrapped forward came from the text of the message: the result is about the forwarding mailbox.
    expect(checkSender(["mx.mycompany.example; dmarc=pass"], supplier, false)).toMatchObject({ kind: "unverified" });
  });

  it("parses leniently: comments, case, spaces around the equals sign, quotes and versions", () => {
    const header = 'MX.MyCompany.example 1; (checked (twice)) DKIM = PASS (good signature) Header.D="Supplier.Example"; dmarc/1=Fail';
    expect(parseAuthenticationResults(header)).toEqual([
      { method: "dkim", result: "pass", properties: new Map([["header.d", "Supplier.Example"]]) },
      { method: "dmarc", result: "fail", properties: new Map() },
    ]);
    expect(checkSender([header], supplier, true)).toEqual({ kind: "verified" });
  });
});
