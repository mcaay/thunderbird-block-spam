import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import {
  AUTHSERV_MIN_SAMPLES,
  AUTHSERV_SAMPLES,
  AuthServMemory,
  authSample,
  checkSender,
  explicitFailure,
  firstAuthservId,
  NO_HEADER,
  NO_ID,
  parseAuthenticationResults,
} from "../../src/core/authResults";
import type { Sender } from "../../src/core/types";

function sender(address: string): Sender {
  const parsed = parseSender(address);
  if (parsed === null) {
    throw new Error(address);
  }
  return parsed;
}

const supplier = sender("invoices@supplier.example");
const victim = sender("billing@victim.example");
/** The id the account's mail usually carries. */
const OWN = "mx.mycompany.example";

describe("the Authentication-Results headers of the account's server", () => {
  it("verifies the sender by DMARC for its domain", () => {
    const header = "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dkim=none; dmarc=pass (p=reject dis=none) header.from=supplier.example";
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
  });

  it("verifies the sender by a DKIM signature of its registrable domain when there is no DMARC result", () => {
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=mail.supplier.example header.s=s1"], supplier, true, OWN)).toEqual({ kind: "verified", domain: false });
    // An older server writes the identity of the signature instead of its domain.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.i=@supplier.example"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
  });

  it("decides by DMARC first: a DMARC result that is not pass leaves the sender unverified whatever DKIM says", () => {
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=none header.from=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=fail header.from=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("leaves the sender unverified when the DMARC results are only about another From domain", () => {
    const header = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=other.example";
    expect(checkSender([header], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("compares header.from with the very host of the From, and says when only a host below the domain is established", () => {
    const news = sender("offers@news.supplier.example");
    // A sibling host, or the parent domain, is another From.
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=shop.supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=shop.supplier.example"], news, OWN)).toBeNull();
    // DMARC passed for the subdomain only: the rest of the domain is not established.
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=News.Supplier.Example."], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    // A signature of the registrable domain itself establishes it.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: true });
  });

  it("leaves the sender unverified when two DMARC results differ", () => {
    const headers = ["mx.mycompany.example; dmarc=pass header.from=supplier.example", "mx.mycompany.example; dmarc=fail header.from=supplier.example"];
    expect(checkSender(headers, supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("does not verify a sender whose DKIM signature belongs to another domain", () => {
    const header = "mx.mycompany.example; dkim=pass header.d=bulkmailer.example; dmarc=fail header.from=supplier.example";
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "unverified", summary: "dkim=pass header.d=bulkmailer.example, dmarc=fail header.from=supplier.example" });
  });

  it("does not verify a sender when the server checked nothing", () => {
    expect(checkSender(["mx.mycompany.example; none"], supplier, true, OWN)).toEqual({ kind: "unverified", summary: "none" });
  });

  it("says nothing when the message carries no such header, or the account's server writes none", () => {
    expect(checkSender(undefined, supplier, true, OWN)).toEqual({ kind: "unknown", why: "no-header" });
    expect(checkSender([], supplier, true, OWN)).toEqual({ kind: "unknown", why: "no-header" });
    // On a server that writes none, any header was written by somebody else.
    expect(checkSender(["mx.forged.example; dmarc=pass header.from=supplier.example"], supplier, true, NO_HEADER)).toEqual({ kind: "unknown", why: "no-header" });
  });

  it("says nothing while the account's server is not known yet", () => {
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=supplier.example"], supplier, true, null)).toEqual({ kind: "unknown", why: "foreign" });
  });

  it("never counts a header of another server, on top or below", () => {
    const real = "mx.mycompany.example; dkim=none; dmarc=fail header.from=supplier.example";
    const forged = "mx.supplier.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(checkSender([real, forged], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender([forged, real], supplier, true, OWN)).toEqual({ kind: "unknown", why: "foreign" });
  });

  it("verifies only by the newest header: more headers of the server than usual, or a pass in a later one, leave the sender unverified", () => {
    const newest = "mx.mycompany.example; dkim=none; dmarc=none";
    const forged = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    // A header with the server's id written below the server's own, by anybody on the way.
    expect(checkSender([newest, forged], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender([newest, forged], supplier, true, OWN, 2)).toMatchObject({ kind: "unverified" });
    // A server that writes one header per check: the later ones can only make the sender unverified.
    const perCheck = ["mx.mycompany.example; dmarc=pass header.from=supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"];
    expect(checkSender(perCheck, supplier, true, OWN, 2)).toEqual({ kind: "verified", domain: true });
    expect(checkSender(perCheck, supplier, true, OWN, 1)).toMatchObject({ kind: "unverified" });
    expect(checkSender([perCheck[0] as string, "mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, true, OWN, 2)).toMatchObject({ kind: "unverified" });
    expect(checkSender([perCheck[0] as string, "mx.other.example; dmarc=fail"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
  });

  it("counts the headers of the newest server from the top", () => {
    expect(authSample(undefined)).toEqual({ id: NO_HEADER, count: 0 });
    expect(authSample(["mx.mycompany.example; dkim=pass", "mx.mycompany.example; spf=pass", "mx.other.example; none", "mx.mycompany.example; none"])).toEqual({ id: OWN, count: 2 });
    expect(authSample(["dkim=pass header.d=supplier.example"])).toEqual({ id: NO_ID, count: 1 });
  });

  it("reads headers that name no server, as some servers write them", () => {
    const header = "spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=supplier.example; dkim=pass (signature was verified) header.d=supplier.example;dmarc=pass action=none header.from=supplier.example;compauth=pass reason=100";
    expect(parseAuthenticationResults(header).authservId).toBeNull();
    expect(firstAuthservId([header])).toBe(NO_ID);
    expect(checkSender([header], supplier, true, NO_ID)).toEqual({ kind: "verified", domain: true });
  });

  it("counts a DMARC result without the domain only for the From of the message itself", () => {
    expect(checkSender(["mx.mycompany.example; dmarc=pass"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
    // The sender of a wrapped forward came from the text of the message: the result is about the forwarding mailbox.
    expect(checkSender(["mx.mycompany.example; dmarc=pass"], supplier, false, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("keeps a quoted value whole: a semicolon inside it never makes a result of its own", () => {
    const header = 'mx.mycompany.example; spf=pass smtp.mailfrom="a; dmarc=pass header.from=victim.example; b"@attacker.example; dmarc=fail header.from=victim.example';
    expect(parseAuthenticationResults(header).results.map((item) => `${item.method}=${item.result}`)).toEqual(["spf=pass", "dmarc=fail"]);
    expect(checkSender([header], victim, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("keeps a quoted value whole: a parenthesis inside it never starts a comment", () => {
    const header = 'mx.mycompany.example; spf=pass smtp.mailfrom="x(y"@attacker.example; dmarc=fail header.from=victim.example; dkim=pass header.d=victim.example';
    const parsed = parseAuthenticationResults(header);
    expect(parsed.results.map((item) => item.method)).toEqual(["spf", "dmarc", "dkim"]);
    expect(parsed.results[0]?.properties.get("smtp.mailfrom")).toBe("x(y");
    expect(checkSender([header], victim, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("parses leniently: comments, case, spaces around the equals sign, quotes, escapes and versions", () => {
    const header = 'MX.MyCompany.example 1; (checked (twice) \\) still) DKIM = PASS (good signature) Header.D="Supplier.Exa\\mple"; dmarc/1=Fail';
    expect(parseAuthenticationResults(header)).toEqual({
      authservId: "mx.mycompany.example",
      results: [
        { method: "dkim", result: "pass", properties: new Map([["header.d", "Supplier.Example"]]) },
        { method: "dmarc", result: "fail", properties: new Map() },
      ],
    });
    // DMARC decides first: its failure outweighs the signature.
    expect(checkSender([header], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("finds an explicit DMARC failure for the From domain, only in the server's own header", () => {
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBe("dmarc=fail header.from=supplier.example");
    expect(explicitFailure(["mx.mycompany.example; dmarc=none header.from=supplier.example"], supplier, OWN)).toBeNull();
    expect(explicitFailure(["mx.forged.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBeNull();
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, null)).toBeNull();
    expect(explicitFailure(undefined, supplier, OWN)).toBeNull();
  });
});

describe("the memory of the server that writes an account's headers", () => {
  it("learns the id more than half of the first messages carry, once there are enough of them", async () => {
    const writes: Record<string, unknown>[] = [];
    const memory = new AuthServMemory({ set: async (items) => void writes.push(items), remove: async () => undefined }, "authservIds", undefined);
    await memory.record("a1", "mx.forged.example");
    for (let index = 0; index < AUTHSERV_MIN_SAMPLES - 2; index += 1) {
      await memory.record("a1", OWN);
    }
    expect(memory.usual("a1")).toBeNull();
    await memory.record("a1", OWN);
    expect(memory.usual("a1")).toBe(OWN);
    expect(memory.usual("a2")).toBeNull();
    expect(writes.at(-1)).toEqual({ authservIds: { a1: { usual: OWN, samples: [["mx.forged.example", 1], [OWN, 1], [OWN, 1], [OWN, 1], [OWN, 1]] } } });
  });

  it("changes an established id only when all of the last 20 messages carry the new one", async () => {
    const memory = new AuthServMemory(null, "authservIds", { a1: { usual: OWN, samples: Array.from({ length: 30 }, () => [OWN, 1]) } });
    for (let index = 0; index < AUTHSERV_SAMPLES - 1; index += 1) {
      await memory.record("a1", "mx.forged.example");
    }
    expect(memory.usual("a1")).toBe(OWN);
    await memory.record("a1", "mx.forged.example");
    expect(memory.usual("a1")).toBe("mx.forged.example");
    // The state that the server writes no header is an established one as well.
    const none = new AuthServMemory(null, "authservIds", { a1: { usual: NO_HEADER, samples: [] } });
    for (let index = 0; index < AUTHSERV_SAMPLES - 1; index += 1) {
      await none.record("a1", "mx.forged.example");
    }
    await none.record("a1", NO_HEADER);
    expect(none.usual("a1")).toBe(NO_HEADER);
  });

  it("knows how many headers with the usual id the account's mail carries", async () => {
    const memory = new AuthServMemory(null, "authservIds", undefined);
    expect(memory.usualCount("a1")).toBe(1);
    for (const count of [2, 2, 2, 1, 3]) {
      await memory.record("a1", OWN, count);
    }
    expect(memory.usualCount("a1")).toBe(2);
  });

  it("learns that a server writes no header, and drops stored data that does not validate, and the samples of earlier versions", async () => {
    const memory = new AuthServMemory(null, "authservIds", {
      a1: { usual: NO_HEADER, samples: [[NO_HEADER, 0]] },
      a2: { usual: OWN, samples: [[1, 2]] },
      a3: [OWN, OWN, OWN, OWN, OWN],
    });
    expect(memory.usual("a1")).toBe(NO_HEADER);
    expect(memory.usual("a2")).toBeNull();
    expect(memory.usual("a3")).toBeNull();
    expect(firstAuthservId(undefined)).toBe(NO_HEADER);
    expect(new AuthServMemory(null, "authservIds", "nonsense").usual("a1")).toBeNull();
  });
});
