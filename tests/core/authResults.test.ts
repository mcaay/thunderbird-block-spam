import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import {
  AUTHSERV_MIN_SAMPLES,
  AUTHSERV_SAMPLES,
  AuthServMemory,
  authSample,
  checkSender,
  explicitFailure,
  NO_HEADER,
  NO_ID,
  parseAuthenticationResults,
  receivingDomains,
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
/** The hop at which the account's server took a message in from the Internet. */
const HOP = "from mail.supplier.example (mail.supplier.example [198.51.100.7]) by mx.mycompany.example (Postfix) with ESMTPS id 4F2; Tue, 24 Nov 2026 10:00:00 +0000";

describe("the Authentication-Results headers of the account's server", () => {
  it("verifies the sender by DMARC for its domain", () => {
    const header = "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dkim=none; dmarc=pass (p=reject dis=none) header.from=supplier.example";
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
  });

  it("verifies the sender by a DKIM signature of its host or a parent of it when there is no DMARC result", () => {
    // A signature of a host below the From's, such as a delegated service, says nothing of the From's own address.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=mail.supplier.example header.s=s1"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    // An older server writes the identity of the signature instead of its domain.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.i=@supplier.example"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
    const news = sender("offers@news.supplier.example");
    // The registrable domain covers its hosts, and a host itself; a sibling or a host below does not.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: true });
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=shop.supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=eu.news.supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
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
    // The subdomain authenticated it only: the rest of the domain is not established.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=News.Supplier.Example."], news, true, OWN)).toEqual({ kind: "verified", domain: false });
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

  it("keeps only the domain of each check for the Log, never the local part of a mailbox", () => {
    // A bounce address made for one recipient, and the identity of a signature, name a mailbox.
    // A bounce address made for one recipient, with "=" in its local part, and the identity of a signature name a mailbox.
    const header =
      'mx.mycompany.example; spf=pass smtp.mailfrom=bounce-4711-anna=mycompany.example@Mail.Bulkmailer.example; dkim=pass header.i=newsletter@bulkmailer.example; dkim=fail header.d=Supplier.example; dmarc=fail header.from=supplier.example';
    const summary = "spf=pass smtp.mailfrom=mail.bulkmailer.example, dkim=pass header.i=bulkmailer.example, dkim=fail header.d=supplier.example, dmarc=fail header.from=supplier.example";
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "unverified", summary });
    expect(explicitFailure([header], supplier, OWN)).toBe(summary);
    // A quoted local part goes too, and a value that names no domain is left out.
    const quoted = 'mx.mycompany.example; spf=pass smtp.mailfrom="anna.smith; x"@attacker.example; spf=none smtp.mailfrom=<>; spf=pass smtp.mailfrom=postmaster; dmarc=fail header.from=victim.example';
    expect(explicitFailure([quoted], victim, OWN)).toBe("spf=pass smtp.mailfrom=attacker.example, spf=none, spf=pass, dmarc=fail header.from=victim.example");
  });

  it("reads a value with \"=\" or a quoted local part to its end, so that its domain is the one after the last \"@\"", () => {
    const news = sender("offers@news.supplier.example");
    // The envelope sender of a mailing service, at the domain of the From: where DMARC passed, its SPF verifies.
    const header = "mx.mycompany.example; spf=pass smtp.mailfrom=bounce=anna=mycompany.example@supplier.example; dmarc=pass header.from=supplier.example";
    expect(parseAuthenticationResults(header).results[0]?.properties.get("smtp.mailfrom")).toBe("bounce=anna=mycompany.example@supplier.example");
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
    // A quoted local part that names another domain is not that domain.
    const quoted = 'mx.mycompany.example; spf=pass smtp.mailfrom="x@supplier.example"@attacker.example; dmarc=pass header.from=supplier.example';
    expect(checkSender([quoted], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    // A space ends a value: what follows is another property.
    expect(parseAuthenticationResults("mx.mycompany.example; dkim=pass header.d=news.supplier.example header.s=s1").results[0]?.properties).toEqual(
      new Map([
        ["header.d", "news.supplier.example"],
        ["header.s", "s1"],
      ]),
    );
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d = news.supplier.example (key) header.i=@news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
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

  it("says that the account's server is still learned while it is not known yet, and foreign only for another server's header once it is", () => {
    const header = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(checkSender([header], supplier, true, null)).toEqual({ kind: "unknown", why: "learning" });
    expect(checkSender(undefined, supplier, true, null)).toEqual({ kind: "unknown", why: "learning" });
    expect(checkSender([header], supplier, true, "mx.other.example")).toEqual({ kind: "unknown", why: "foreign" });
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
    const news = sender("offers@news.supplier.example");
    const perCheck = ["mx.mycompany.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=news.supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"];
    // The domain's own SPF in a later header establishes nothing: only the address.
    expect(checkSender(perCheck, news, true, OWN, 2)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(perCheck, news, true, OWN, 1)).toMatchObject({ kind: "unverified" });
    // Nor does it verify the address next to a DMARC pass alone in the newest header.
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"], supplier, true, OWN, 2)).toMatchObject({ kind: "unverified" });
    expect(checkSender([perCheck[0] as string, "mx.mycompany.example; dmarc=fail header.from=news.supplier.example"], news, true, OWN, 2)).toMatchObject({ kind: "unverified" });
    expect(checkSender([perCheck[0] as string, "mx.other.example; dmarc=fail"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
  });

  it("counts the headers of the newest server from the top", () => {
    expect(authSample(undefined, undefined)).toEqual({ id: NO_HEADER, count: 0 });
    expect(authSample(["mx.mycompany.example; dkim=pass", "mx.mycompany.example; spf=pass", "mx.other.example; none", "mx.mycompany.example; none"], [HOP])).toEqual({ id: OWN, count: 2 });
    expect(authSample(["dkim=pass header.d=supplier.example"], undefined)).toEqual({ id: NO_ID, count: 1 });
  });

  it("takes a server's header for a sample only when one of the receiving server's own hops names that server", () => {
    const header = ["mx.mycompany.example; dmarc=pass header.from=supplier.example"];
    expect(authSample(header, [HOP])).toEqual({ id: OWN, count: 1 });
    // The hops above the one at which the message came in from the Internet: a mailbox server, a filter of the same server.
    const inner = [
      "from mx1.mycompany.example (localhost [127.0.0.1]) by store.corp (Dovecot) with LMTP id 7; Tue, 24 Nov 2026 10:00:02 +0000",
      "from filter.mycompany.example (filter.mycompany.example [10.0.0.5]) by sloti12 (Cyrus) with LMTPA; Tue, 24 Nov 2026 10:00:01 +0000",
      HOP.replace("by mx.mycompany.example", "by mx1.mycompany.example"),
    ];
    expect(authSample(["mx1.mycompany.example; dkim=pass"], inner)).toEqual({ id: "mx1.mycompany.example", count: 1 });
    // A header and a Received that came with the message, below the hop that took it in, name nobody's server.
    const forged = ["mx.forged.example; dmarc=pass header.from=supplier.example"];
    expect(authSample(forged, [HOP, "from x (x [192.0.2.1]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000"])).toBeNull();
    expect(authSample(forged, undefined)).toBeNull();
    expect(authSample(forged, ["by 2002:a05:7300::1 with SMTP id 5; Tue, 24 Nov 2026 10:00:00 +0000"])).toBeNull();
    // A hop named by an address only, or by a name of an internal network, names no server.
    expect(receivingDomains(["from a (a [203.0.113.9]) by [192.0.2.7] with ESMTP; Tue, 24 Nov 2026 10:00:00 +0000"])).toEqual(new Set());
    expect(receivingDomains(["from a (a [127.0.0.1]) by mailmx.nyi.internal (Postfix); x", HOP])).toEqual(new Set(["mycompany.example"]));
    // A "by" inside a comment or in place of the name of the sending host is not the receiving host.
    expect(receivingDomains(["from by (helo by mx.forged.example) by mx.mycompany.example; x"])).toEqual(new Set(["mycompany.example"]));
  });

  it("reads an older hop only while the hop above it came from one of the account's own servers", () => {
    const below = "from x (x [10.0.0.9]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000";
    // A hop that names the host it came from by a name only, which the sender chooses, is where the message came in.
    expect(receivingDomains(["from mail.supplier.example by mx.mycompany.example; x", below])).toEqual(new Set(["mycompany.example"]));
    expect(receivingDomains(["from mx1.mycompany.example (helo mx1.mycompany.example) by store.mycompany.example; x", below])).toEqual(new Set(["mycompany.example"]));
    expect(authSample(["mx.forged.example; dmarc=pass header.from=supplier.example"], ["from mail.supplier.example by mx.mycompany.example; x", below])).toBeNull();
    // A hop of the Internet ends the walk, also when an address of a network of its own stands next to it.
    expect(receivingDomains(["from a (a [10.0.0.1] [198.51.100.7]) by mx.mycompany.example; x", below])).toEqual(new Set(["mycompany.example"]));
    // A local hand-over names no host it came from, and an address of a network of its own is the account's.
    expect(receivingDomains(["by 2002:a05:7300::1 with SMTP id 5; x", HOP])).toEqual(new Set(["mycompany.example"]));
    expect(receivingDomains(["by store.corp (Postfix, from userid 1000) id 7; x", HOP])).toEqual(new Set(["mycompany.example"]));
    expect(receivingDomains(["from filter (filter [fd00::5]) by store.corp; x", HOP])).toEqual(new Set(["mycompany.example"]));
  });

  it("reads the address the receiving server recorded for a hop apart from the name the host announced", () => {
    const below = "from x (x [10.0.0.9]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000";
    const forged = ["mx.forged.example; dmarc=pass header.from=supplier.example"];
    // A name that looks like an address of a network of its own, chosen by the sender, never makes a hop internal.
    for (const hop of [
      "from 10.0.0.1 by mx.mycompany.example; x",
      "from 10.0.0.1.attacker.example by mx.mycompany.example; x",
      "from [10.0.0.1] by mx.mycompany.example; x",
      "from 192.168.1.5-gw.attacker.example (helo 10.0.0.1) by mx.mycompany.example; x",
      "from unknown (HELO [10.0.0.1]) by mx.mycompany.example; x",
      "from [203.0.113.5] (helo=[10.0.0.1]) by mx.mycompany.example; x",
      "from 10.0.0.1 (10-0-0-1.attacker.example [203.0.113.5]) by mx.mycompany.example; x",
      "from mail.attacker.example (10.0.0.1-gw.attacker.example) by mx.mycompany.example; x",
    ]) {
      expect(receivingDomains([hop, below])).toEqual(new Set(["mycompany.example"]));
      expect(authSample(forged, [hop, below])).toBeNull();
    }
    // The address the server recorded, in brackets, alone in a comment, or in place of the name, is read.
    for (const hop of [
      "from filter.mycompany.example (filter.mycompany.example [10.0.0.5]) by mx.mycompany.example; x",
      "from filter.mycompany.example ([10.0.0.5] helo=filter) by mx.mycompany.example; x",
      "from [10.0.0.5] (helo=filter) by mx.mycompany.example; x",
      "from filter (10.0.0.5) by mx.mycompany.example; x",
      "from filter (unknown [IPv6:fd00::5]) by mx.mycompany.example; x",
    ]) {
      expect(receivingDomains([hop, "from x (x [198.51.100.7]) by mx.inner.example; x"])).toEqual(new Set(["mycompany.example", "inner.example"]));
    }
  });

  it("reads headers that name no server, as some servers write them, and never lets them verify anybody", () => {
    const header = "spf=pass (sender IP is 192.0.2.1) smtp.mailfrom=supplier.example; dkim=pass (signature was verified) header.d=supplier.example;dmarc=pass action=none header.from=supplier.example;compauth=pass reason=100";
    expect(parseAuthenticationResults(header).authservId).toBeNull();
    expect(authSample([header], undefined)?.id).toBe(NO_ID);
    // Nothing but its shape says that the account's server wrote it: anybody on the way can write one as well.
    expect(checkSender([header], supplier, true, NO_ID)).toEqual({ kind: "unknown", why: "unnamed" });
    expect(checkSender([header], supplier, true, OWN)).toEqual({ kind: "unknown", why: "foreign" });
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=supplier.example"], supplier, true, NO_ID)).toEqual({ kind: "unknown", why: "foreign" });
    expect(checkSender([], supplier, true, NO_ID)).toEqual({ kind: "unknown", why: "no-header" });
    // A failure it reports still withholds trust.
    expect(explicitFailure(["dmarc=fail header.from=supplier.example"], supplier, NO_ID)).toBe("dmarc=fail header.from=supplier.example");
  });

  it("verifies the address only by a DKIM signature or SPF of the From's host or a parent of it in the newest header, never by a DMARC pass alone", () => {
    const news = sender("offers@news.supplier.example");
    // Relaxed alignment: a subdomain the domain delegated signs or sends, and DMARC passes for the domain's From. That
    // says nothing of the address: the message is moved, and nobody is listed or trusted.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=bounce.supplier.example; dmarc=pass header.from=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=shop.supplier.example; dkim=pass header.d=shop.supplier.example; dmarc=pass header.from=news.supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; spf=softfail smtp.mailfrom=supplier.example; dmarc=pass header.from=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(explicitFailure(["mx.mycompany.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=supplier.example"], supplier, OWN)).toBeNull();
    // The From's own SPF, by the envelope sender's address or domain, or its own signature: the domain is the registrable
    // domain's own authentication.
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=bounce@supplier.example; dmarc=pass header.from=supplier.example"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dmarc=pass header.from=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: true });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=news.supplier.example; dmarc=pass header.from=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    // Without a DMARC result only the signature verifies, and only a signature of the registrable domain establishes it:
    // an SPF pass of the parent never widens what a signature of the subdomain established.
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dkim=pass header.d=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=bounce@supplier.example; dkim=pass header.d=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=news.supplier.example; dkim=pass header.d=supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: true });
    // Where DMARC passed, SPF of the registrable domain establishes it next to a signature of the subdomain.
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=news.supplier.example"], news, true, OWN)).toEqual({ kind: "verified", domain: true });
    // SPF never verifies a sender by itself.
    expect(checkSender(["mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("counts a DMARC result without the domain only for the From of the message itself", () => {
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass"], supplier, true, OWN)).toEqual({ kind: "verified", domain: true });
    // The sender of a wrapped forward came from the text of the message: the result is about the forwarding mailbox.
    expect(checkSender(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass"], supplier, false, OWN)).toMatchObject({ kind: "unverified" });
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
    // The quoted local part and the domain after it are one value.
    expect(parsed.results[0]?.properties.get("smtp.mailfrom")).toBe("x(y@attacker.example");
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

  it("finds an explicit DMARC failure for the From domain in the server's own header, or in the newest one before the server is known", () => {
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBe("dmarc=fail header.from=supplier.example");
    expect(explicitFailure(["mx.mycompany.example; dmarc=none header.from=supplier.example"], supplier, OWN)).toBeNull();
    expect(explicitFailure(["mx.forged.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBeNull();
    // Before the server is known, the newest header is taken at its word for a failure: it only withholds trust.
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, null)).toBe("dmarc=fail header.from=supplier.example");
    expect(explicitFailure(["mx.mycompany.example; dmarc=pass header.from=supplier.example", "x; dmarc=fail header.from=supplier.example"], supplier, null)).toBeNull();
    // A server known to write no such header: any header is somebody else's.
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, NO_HEADER)).toBeNull();
    expect(explicitFailure(undefined, supplier, OWN)).toBeNull();
  });
});

describe("the memory of the server that writes an account's headers", () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** The sample of a message from a sender at domain number `domain`, handled on day `day`. */
  const at = (id: string, day: number, domain = day, count = id === NO_HEADER ? 0 : 1) => ({ id, count, domain: `client${domain}.example`, time: day * DAY + 1000 });

  it("learns the id more than half of the first messages carry, once they come from three sender domains on three days", async () => {
    const writes: Record<string, unknown>[] = [];
    const memory = new AuthServMemory({ set: async (items) => void writes.push(items), remove: async () => undefined }, "authservIds", undefined);
    await memory.record("a1", at("mx.forged.example", 0));
    for (let index = 0; index < AUTHSERV_MIN_SAMPLES - 1; index += 1) {
      await memory.record("a1", at(OWN, 0, index));
    }
    // Enough samples from enough domains, but all of one day.
    expect(memory.usual("a1")).toBeNull();
    await memory.record("a1", at(OWN, 1, 0));
    expect(memory.usual("a1")).toBeNull();
    await memory.record("a1", at(OWN, 2, 0));
    expect(memory.usual("a1")).toBe(OWN);
    expect(memory.usual("a2")).toBeNull();
    const stored = (writes.at(-1)?.authservIds as Record<string, { usual: string; samples: unknown[][] }>).a1;
    expect(stored?.usual).toBe(OWN);
    expect(stored?.samples.map((sample) => [sample[0], sample[1], sample[3]])).toEqual([["mx.forged.example", 1, 0], [OWN, 1, 0], [OWN, 1, 0], [OWN, 1, 0], [OWN, 1, 0], [OWN, 1, 1], [OWN, 1, 2]]);
    // The memory holds no domain, only a digest of it.
    expect(JSON.stringify(writes)).not.toContain("client");
  });

  it("is not established by a burst of messages of one day, or by messages of one sender domain", async () => {
    const burst = new AuthServMemory(null, "authservIds", undefined);
    for (let index = 0; index < 40; index += 1) {
      await burst.record("a1", at("mx.forged.example", 0, index));
    }
    expect(burst.usual("a1")).toBeNull();
    const one = new AuthServMemory(null, "authservIds", undefined);
    for (let day = 0; day < 30; day += 1) {
      await one.record("a1", at("mx.forged.example", day, 7));
    }
    expect(one.usual("a1")).toBeNull();
  });

  it("changes an established id only when all of the last 20 messages carry the new one, from three domains on three days", async () => {
    const memory = new AuthServMemory(null, "authservIds", { a1: { usual: OWN, samples: [] } });
    // A burst on one day keeps at most six samples of it, which never make 20.
    for (let index = 0; index < 30; index += 1) {
      await memory.record("a1", at("mx.forged.example", 0, index % 4));
    }
    expect(memory.usual("a1")).toBe(OWN);
    for (let index = 0; index < AUTHSERV_SAMPLES; index += 1) {
      await memory.record("a1", at("mx.new.example", 1 + Math.floor(index / 6), index % 4));
    }
    expect(memory.usual("a1")).toBe("mx.new.example");
  });

  it("learns no server while a kept sample carries no header: forged headers never out-vote real mail without one", async () => {
    const memory = new AuthServMemory(null, "authservIds", undefined);
    // Real mail of clients carries no header of the server; mail forged in their names carries one of a server it names.
    for (let day = 0; day < 6; day += 1) {
      await memory.record("a1", at(NO_HEADER, day, day));
      await memory.record("a1", at(OWN, day, day + 1));
      await memory.record("a1", at(OWN, day, day + 2));
    }
    expect(memory.usual("a1")).toBeNull();
    // The state that the server writes none is still learned from a majority.
    for (let day = 6; day < 12; day += 1) {
      await memory.record("a1", at(NO_HEADER, day, day));
      await memory.record("a1", at(NO_HEADER, day, day + 1));
    }
    expect(memory.usual("a1")).toBe(NO_HEADER);
    // Once no kept sample is without a header, agreeing samples establish the server as before.
    const clean = new AuthServMemory(null, "authservIds", undefined);
    await clean.record("a1", at(NO_HEADER, 0, 9));
    for (let index = 0; index < AUTHSERV_SAMPLES; index += 1) {
      await clean.record("a1", at(OWN, 1 + Math.floor(index / 4), index % 5));
      if (index === AUTHSERV_SAMPLES - 2) {
        expect(clean.usual("a1")).toBeNull();
      }
    }
    expect(clean.usual("a1")).toBe(OWN);
    // An established server is never taken over while one does.
    const known = new AuthServMemory(null, "authservIds", { a1: { usual: OWN, samples: [] } });
    for (let index = 0; index < 3 * AUTHSERV_SAMPLES; index += 1) {
      await known.record("a1", at(index % 10 === 0 ? NO_HEADER : "mx.new.example", 1 + Math.floor(index / 4), index % 5));
    }
    expect(known.usual("a1")).toBe(OWN);
  });

  it("never changes the state that the server writes no header through samples, until it is learned again", async () => {
    const writes: Record<string, unknown>[] = [];
    const memory = new AuthServMemory({ set: async (items) => void writes.push(items), remove: async () => undefined }, "authservIds", { a1: { usual: NO_HEADER, samples: [] } });
    for (let index = 0; index < 60; index += 1) {
      await memory.record("a1", at("mx.forged.example", Math.floor(index / 3), index % 5));
    }
    expect(memory.usual("a1")).toBe(NO_HEADER);
    await memory.forget();
    expect(memory.usual("a1")).toBeNull();
    expect(writes.at(-1)).toEqual({ authservIds: {} });
  });

  it("knows how many headers with the usual id the account's mail carries", async () => {
    const memory = new AuthServMemory(null, "authservIds", undefined);
    expect(memory.usualCount("a1")).toBe(1);
    for (const [day, count] of [2, 2, 2, 1, 3].entries()) {
      await memory.record("a1", at(OWN, day, day, count));
    }
    expect(memory.usualCount("a1")).toBe(2);
  });

  it("drops stored data that does not validate, and learns it anew", async () => {
    const sample = [OWN, 1, "0000000a", 3];
    const writes: Record<string, unknown>[] = [];
    const memory = new AuthServMemory({ set: async (items) => void writes.push(items), remove: async () => undefined }, "authservIds", {
      a1: { usual: NO_HEADER, samples: [[NO_HEADER, 0]] },
      a2: { usual: OWN, samples: [[1, 2]] },
      a3: [OWN, OWN, OWN, OWN, OWN],
      a4: { usual: OWN, samples: [[OWN, 1]] },
      a6: { usual: OWN, samples: [sample] },
    });
    for (const account of ["a1", "a2", "a3", "a4"]) {
      expect(memory.usual(account)).toBeNull();
    }
    expect(memory.usual("a6")).toBe(OWN);
    expect(memory.usualCount("a6")).toBe(1);
    await memory.record("a7", at(OWN, 1));
    expect(writes.at(-1)).toEqual({ authservIds: { a6: { usual: OWN, samples: [sample] }, a7: { usual: null, samples: [[OWN, 1, expect.any(String), 1]] } } });
    expect(authSample(undefined, undefined)?.id).toBe(NO_HEADER);
    expect(new AuthServMemory(null, "authservIds", "nonsense").usual("a1")).toBeNull();
  });
});
