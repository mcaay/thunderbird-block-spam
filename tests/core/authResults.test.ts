import { describe, expect, it } from "vitest";
import { parseSender } from "../../src/core/address";
import { checkSender, explicitFailure, NO_HEADER, NO_ID, parseAuthenticationResults, receivingDomains, receivingServer, serverDomainsOf, serverOf, serverWord, trustFailure } from "../../src/core/authResults";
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
/** The id of the server that received the message. */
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

  it("says nothing when the message carries no such header", () => {
    expect(checkSender(undefined, supplier, true, OWN)).toEqual({ kind: "unknown", why: "no-header" });
    expect(checkSender([], supplier, true, OWN)).toEqual({ kind: "unknown", why: "no-header" });
    expect(checkSender(["mx.forged.example; dmarc=pass header.from=supplier.example"], supplier, true, NO_HEADER)).toEqual({ kind: "unknown", why: "no-header" });
  });

  it("says foreign for a newest header of another server than the one that received the message", () => {
    const header = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    // No receiving hop names the server of the newest header (see receivingServer): it came with the message.
    expect(checkSender([header], supplier, true, null)).toEqual({ kind: "unknown", why: "foreign" });
    expect(checkSender(undefined, supplier, true, null)).toEqual({ kind: "unknown", why: "no-header" });
    expect(checkSender([header], supplier, true, "mx.other.example")).toEqual({ kind: "unknown", why: "foreign" });
  });

  it("takes the server from the message itself: its newest header verifies from the first message on, when a receiving hop names its server", () => {
    const header = ["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example"];
    expect(checkSender(header, supplier, true, receivingServer(header, [HOP]))).toEqual({ kind: "verified", domain: true });
    // The same header in a message that another server received came with the message: it verifies nobody.
    const elsewhere = [HOP.replace("by mx.mycompany.example", "by mx.elsewhere.example")];
    expect(checkSender(header, supplier, true, receivingServer(header, elsewhere))).toEqual({ kind: "unknown", why: "foreign" });
    // A forged header below the server's own never verifies, and the server's own failure stands.
    const failed = ["mx.mycompany.example; dkim=none; dmarc=fail header.from=victim.example", "mx.mycompany.example; dkim=pass header.d=victim.example; dmarc=pass header.from=victim.example"];
    expect(checkSender(failed, victim, true, receivingServer(failed, [HOP]))).toMatchObject({ kind: "unverified" });
    expect(explicitFailure(failed, victim, receivingServer(failed, [HOP]))).not.toBeNull();
  });

  it("never counts a header of another server, on top or below", () => {
    const real = "mx.mycompany.example; dkim=none; dmarc=fail header.from=supplier.example";
    const forged = "mx.supplier.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(checkSender([real, forged], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender([forged, real], supplier, true, OWN)).toEqual({ kind: "unknown", why: "foreign" });
  });

  it("verifies only by the newest header: a second header in the server's name, or a pass in a later one, leaves the sender unverified", () => {
    const newest = "mx.mycompany.example; dkim=none; dmarc=none";
    const forged = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    // A header with the server's id written below the server's own, by anybody on the way.
    expect(checkSender([newest, forged], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    // A second header in the server's name, whoever wrote it, leaves the sender unverified whatever it says.
    const news = sender("offers@news.supplier.example");
    const perCheck = ["mx.mycompany.example; dkim=pass header.d=news.supplier.example; dmarc=pass header.from=news.supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"];
    expect(checkSender([perCheck[0] as string], news, true, OWN)).toEqual({ kind: "verified", domain: false });
    expect(checkSender(perCheck, news, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender(["mx.mycompany.example; dmarc=pass header.from=supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example"], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(checkSender([perCheck[0] as string, "mx.mycompany.example; dmarc=fail header.from=news.supplier.example"], news, true, OWN)).toMatchObject({ kind: "unverified" });
    // A header of another server below it is not read at all.
    expect(checkSender([perCheck[0] as string, "mx.other.example; dmarc=fail"], news, true, OWN)).toEqual({ kind: "verified", domain: false });
  });

  it("reads in the message itself which server's word it carries", () => {
    expect(receivingServer(undefined, undefined)).toBe(NO_HEADER);
    expect(receivingServer([], [HOP])).toBe(NO_HEADER);
    expect(receivingServer(["mx.mycompany.example; dkim=pass", "mx.mycompany.example; spf=pass", "mx.other.example; none"], [HOP])).toBe(OWN);
    expect(receivingServer(["dkim=pass header.d=supplier.example"], undefined)).toBe(NO_ID);
    expect(serverOf({ "authentication-results": ["mx.mycompany.example; dkim=pass"], received: [HOP] })).toBe(OWN);
    expect(serverOf({})).toBe(NO_HEADER);
  });

  it("takes the server of the newest header only when one of the receiving server's own hops names that server", () => {
    const header = ["mx.mycompany.example; dmarc=pass header.from=supplier.example"];
    expect(receivingServer(header, [HOP])).toBe(OWN);
    // The hops above the one at which the message came in from the Internet: a mailbox server, a filter of the same server.
    const inner = [
      "from mx1.mycompany.example (localhost [127.0.0.1]) by store.corp (Dovecot) with LMTP id 7; Tue, 24 Nov 2026 10:00:02 +0000",
      "from filter.mycompany.example (filter.mycompany.example [10.0.0.5]) by sloti12 (Cyrus) with LMTPA; Tue, 24 Nov 2026 10:00:01 +0000",
      HOP.replace("by mx.mycompany.example", "by mx1.mycompany.example"),
    ];
    expect(receivingServer(["mx1.mycompany.example; dkim=pass"], inner)).toBe("mx1.mycompany.example");
    // A header and a Received that came with the message, below the hop that took it in, name nobody's server.
    const forged = ["mx.forged.example; dmarc=pass header.from=supplier.example"];
    expect(receivingServer(forged, [HOP, "from x (x [192.0.2.1]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000"])).toBeNull();
    expect(receivingServer(forged, undefined)).toBeNull();
    expect(receivingServer(forged, ["by 2002:a05:7300::1 with SMTP id 5; Tue, 24 Nov 2026 10:00:00 +0000"])).toBeNull();
    // A hop named by an address only, or by a name of an internal network, names no server.
    expect(receivingDomains(["from a (a [203.0.113.9]) by [192.0.2.7] with ESMTP; Tue, 24 Nov 2026 10:00:00 +0000"])).toEqual(new Set());
    expect(receivingDomains(["from a (a [127.0.0.1]) by mailmx.nyi.internal (Postfix); x", HOP])).toEqual(new Set(["mycompany.example"]));
    // A "by" inside a comment counts too: a name the sender adds this way takes none of the server's away.
    expect(receivingDomains(["from by (helo by mx.forged.example) by mx.mycompany.example; x"])).toEqual(new Set(["forged.example", "mycompany.example"]));
  });

  it("reads an older hop only while the hop above it came from one of the account's own servers", () => {
    const below = "from x (x [10.0.0.9]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000";
    // A hop that names the host it came from by a name only, which the sender chooses, is where the message came in.
    expect(receivingDomains(["from mail.supplier.example by mx.mycompany.example; x", below])).toEqual(new Set(["mycompany.example"]));
    expect(receivingDomains(["from mx1.mycompany.example (helo mx1.mycompany.example) by store.mycompany.example; x", below])).toEqual(new Set(["mycompany.example"]));
    expect(receivingServer(["mx.forged.example; dmarc=pass header.from=supplier.example"], ["from mail.supplier.example by mx.mycompany.example; x", below])).toBeNull();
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
      expect(receivingServer(forged, [hop, below])).toBeNull();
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
    expect(receivingServer([header], undefined)).toBe(NO_ID);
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
      open: false,
    });
    // DMARC decides first: its failure outweighs the signature.
    expect(checkSender([header], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
  });

  it("finds an explicit DMARC failure for the From domain in the headers in the server's name, and in a newest header of another server at its word", () => {
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBe("dmarc=fail header.from=supplier.example");
    expect(explicitFailure(["mx.mycompany.example; dmarc=none header.from=supplier.example"], supplier, OWN)).toBeNull();
    expect(explicitFailure(["mx.forged.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBeNull();
    // A newest header of another server (no receiving hop names it) is taken at its word: a failure only makes the
    // add-on more careful. What stands below it is not read.
    expect(explicitFailure(["mx.filter.example; dmarc=fail header.from=supplier.example"], supplier, null)).toBe("dmarc=fail header.from=supplier.example");
    expect(explicitFailure(["mx.filter.example; dmarc=pass header.from=supplier.example", "x; dmarc=fail header.from=supplier.example"], supplier, null)).toBeNull();
    // A message without such a header.
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, NO_HEADER)).toBeNull();
    expect(explicitFailure(undefined, supplier, OWN)).toBeNull();
    expect(explicitFailure([], supplier, null)).toBeNull();
    // A header in the server's name below its own can only add a failure, never take one away.
    expect(explicitFailure(["mx.mycompany.example; dmarc=none header.from=supplier.example", "mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).not.toBeNull();
    expect(explicitFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example", "mx.mycompany.example; dmarc=pass header.from=supplier.example"], supplier, OWN)).not.toBeNull();
  });

  it("says that the receiving server itself failed a From only for its own newest header", () => {
    const failed = "mx.mycompany.example; spf=fail smtp.mailfrom=supplier.example; dkim=none";
    const passed = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(trustFailure([failed], supplier, OWN)).toEqual({ summary: "spf=fail smtp.mailfrom=supplier.example, dkim=none", byServer: true });
    expect(trustFailure(["mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toEqual({ summary: "dmarc=fail header.from=supplier.example", byServer: true });
    // A header in the server's name further down, which anybody on the way can write, vouches for nobody, and its
    // text is no part of what the server found.
    expect(trustFailure([failed, "mx.mycompany.example; dkim=pass header.d=supplier.example"], supplier, OWN)).toEqual({ summary: "spf=fail smtp.mailfrom=supplier.example, dkim=none", byServer: true });
    expect(trustFailure([failed, "mx.mycompany.example; arc=pass"], supplier, OWN)).toMatchObject({ byServer: true });
    // The server's own header vouches: a signature of the domain, or an ARC chain it accepted.
    expect(trustFailure(["mx.mycompany.example; spf=fail smtp.mailfrom=supplier.example; dkim=pass header.d=supplier.example"], supplier, OWN)).toBeNull();
    // A failure only in a header below the server's own, which passed the message: trust is withheld, and the failure
    // is not the server's own word.
    expect(trustFailure([passed, "mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toMatchObject({ byServer: false });
    expect(trustFailure([passed, "mx.other.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toBeNull();
    // A newest header of another server, taken at its word: not the receiving server's own word either.
    expect(trustFailure([failed], supplier, null)).toEqual({ summary: "spf=fail smtp.mailfrom=supplier.example, dkim=none", byServer: false });
    expect(trustFailure([passed], supplier, null)).toBeNull();
    expect(trustFailure([failed], supplier, NO_HEADER)).toBeNull();
    expect(trustFailure(undefined, supplier, OWN)).toBeNull();
  });

  it("treats a header that cannot be read as its server wrote it as one that verifies nobody", () => {
    // The sender's "(" inside the comment of the SPF result swallows the DMARC failure behind it.
    const open = "mx.mycompany.example; dkim=pass header.d=supplier.example; spf=pass (domain of a(b@supplier.example designates 203.0.113.5) smtp.mailfrom=supplier.example; dmarc=fail header.from=supplier.example";
    expect(parseAuthenticationResults(open).open).toBe(true);
    expect(parseAuthenticationResults('mx.mycompany.example; dkim=pass header.d="supplier.example').open).toBe(true);
    expect(parseAuthenticationResults("mx.mycompany.example; dkim=pass (a (nested) comment) header.d=supplier.example").open).toBe(false);
    // A ")" outside every comment closes what the server never opened.
    expect(parseAuthenticationResults("mx.mycompany.example; spf=pass smtp.mailfrom=a)b@supplier.example").open).toBe(true);
    // A quoted string is one unit inside a comment too: a quoted local part ends no comment and starts none, in the
    // comment as little as in the property that repeats it.
    const spf = (comment: string, property = comment): string => `mx.mycompany.example; dkim=none; spf=pass (domain of ${comment} designates 203.0.113.5) smtp.mailfrom=${property}`;
    const kept = parseAuthenticationResults(spf('"a (b) c"@attacker.example'));
    expect(kept.open).toBe(false);
    expect(kept.results.map((item) => `${item.method}=${item.result} ${item.properties.get("smtp.mailfrom") ?? ""}`)).toEqual(["dkim=none ", "spf=pass a (b) c@attacker.example"]);
    // A quote inside a comment that no later quote closes is ordinary text of the comment (RFC 5322).
    expect(parseAuthenticationResults('mx.mycompany.example; spf=pass (domain of "a@supplier.example designates 203.0.113.5) smtp.mailfrom=supplier.example').open).toBe(false);
    // One that a later quote closes, behind the comment's own ")", is a quoted string whose parentheses do not pair up.
    expect(parseAuthenticationResults('mx.mycompany.example; spf=pass (domain of "a@supplier.example designates 203.0.113.5) smtp.mailfrom=supplier.example; dkim=fail reason="bad signature"').open).toBe(true);
    // Review of 2026-12-03: the same text printed without its quotes ends the server's comment, writes a result behind
    // it and opens a comment that the server's own ")" closes. Inside the comment the header is balanced; the ")" then
    // stands alone where the server repeats the address behind the comment.
    const unquoted = "a) ; dkim=pass header.d=victim.example (b@attacker.example";
    const injected = `mx.mycompany.example; dkim=none; spf=pass (domain of ${unquoted} designates 203.0.113.5) smtp.mailfrom=${unquoted}`;
    expect(parseAuthenticationResults(injected).open).toBe(true);
    expect(checkSender([injected], victim, true, OWN)).toMatchObject({ kind: "unverified" });
    // Such a header verifies nobody. For a From the white list holds it is the server's word that cannot be read:
    // whoever sends the message can do that, so the message is scored, and nothing that was read in it is told.
    expect(checkSender([open], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    expect(trustFailure([open], supplier, OWN)).toEqual({ summary: "", byServer: true, unchecked: true });
    expect(trustFailure(["mx.mycompany.example; arc=reject (signature check failed: fail, {[1] = sig:a(b:reject})"], supplier, OWN)).toEqual({ summary: "", byServer: true, unchecked: true });
    const failedOpen = "mx.mycompany.example; dmarc=fail header.from=supplier.example; spf=pass (domain of a(b@attacker.example designates 203.0.113.5) smtp.mailfrom=attacker.example";
    expect(trustFailure([failedOpen], supplier, OWN)).toMatchObject({ byServer: true, unchecked: true });
    // In a newest header of another server it only withholds trust, as any failure there.
    expect(trustFailure([open], supplier, null)).toMatchObject({ byServer: false });
    expect(explicitFailure([open], supplier, OWN)).toBeNull();
  });

  it("tells the marks that text of the sender leaves in a header the server printed it into", () => {
    const spf = (comment: string, property = comment): string => `mx.mycompany.example; dkim=none; spf=pass (domain of ${comment} designates 203.0.113.5) smtp.mailfrom=${property}`;
    const unreadable = (value: string, why: string): void => {
      expect(parseAuthenticationResults(value).open, why).toBe(true);
      // Nothing that was read in such a header is told, in no summary.
      expect(checkSender([value], victim, true, OWN), why).toEqual({ kind: "unverified", summary: "none" });
      expect(trustFailure([value], victim, OWN), why).toEqual({ summary: "", byServer: true, unchecked: true });
      expect(trustFailure([value], victim, null), why).toEqual({ summary: "", byServer: false });
    };
    // Review of 2026-12-03 (third): one quote in the sender's text pairs with the quote of its second copy. The quoted
    // string then runs over the server's own ")", and the sender's ")" behind it closes the comment: no parenthesis is
    // left alone. The parentheses inside that string do not pair up.
    unreadable(spf('"); dkim=pass header.d=victim.example @attacker.example'), "a quote before the sender's parenthesis");
    unreadable(spf('a") ; dkim=pass header.d=victim.example ; x=y@attacker.example'), "the same with a word before it");
    unreadable(spf('"\\"); dkim=pass header.d=victim.example @attacker.example'), "an escaped quote behind it");
    // The quote behind the parenthesis: a quoted string outside every comment, over the server's ")" and the next copy.
    unreadable(spf('); dkim=pass header.d=victim.example "'), "a quote behind the sender's parenthesis");
    // A quoted local part whose parentheses do not pair up, printed with its quotes: the same mark.
    unreadable(spf('"a) ; dkim=pass header.d=victim.example (b"@attacker.example'), "a quoted local part with a lone parenthesis");
    // The comment printed as it is, the property in quotes.
    unreadable(spf("a) ; dkim=pass header.d=victim.example (b@attacker.example", '"a) ; dkim=pass header.d=victim.example (b"@attacker.example'), "raw in the comment, quoted behind it");
    // No parenthesis and no quote at all: the text holds a result, and its copy in the comment shows it.
    unreadable(spf("a ; dkim=pass header.d=victim.example ; x=y@attacker.example"), "semicolons alone");
    unreadable(spf("a ;(c)dkim (c) = pass header.d=victim.example ; x=y@attacker.example"), "a result with comments between its words");
    unreadable(spf("a ; DKIM/1=pass header.d=victim.example ; x=y@attacker.example"), "a result with a version");
    // A server that escapes a quote and no backslash (rspamd before it escaped both): the sender's backslash and
    // quote end the quoted string early, in the comment and in the property alike.
    const early = String.raw`"\\";(c)dkim=(c)pass header.d=victim.example \\""`;
    unreadable(spf(early), "a quoted string that ends early");
    // A result of the server's own inside a quoted string: a quote of the sender's took it in.
    unreadable('mx.mycompany.example; dkim=pass header.d=victim.example header.s="x; dmarc=fail header.from=victim.example"', "a result inside a quoted string");
    unreadable(
      'mx.mycompany.example; dkim=pass header.d=attacker.example header.s="x"; dkim=pass header.d=victim.example; dmarc=pass header.from=victim.example; y=" header.b=AbCd; dmarc=fail reason="No valid SPF, No valid DKIM" header.from=victim.example (policy=reject)',
      "the server's failure between two quotes of the sender",
    );
  });

  it("reads the headers servers write as they wrote them", () => {
    const readable = [
      "mx.google.com; dkim=pass header.i=@example.com header.s=sel header.b=AbCd1234; spf=pass (google.com: domain of bounce@example.com designates 203.0.113.5 as permitted sender) smtp.mailfrom=bounce@example.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.com",
      // Results inside a comment, without a ";" before them.
      "mx.google.com; arc=pass (i=1 spf=pass spfdomain=example.com dkim=pass dkdomain=example.com dmarc=pass fromdomain=example.com); spf=pass (google.com: domain of a@example.com designates 203.0.113.5 as permitted sender) smtp.mailfrom=a@example.com",
      "spf=pass (sender IP is 40.107.22.52) smtp.mailfrom=example.com; dkim=pass (signature was verified) header.d=example.com;dmarc=pass action=none header.from=example.com;compauth=pass reason=100",
      'mail.example.org; arc=reject ("signature check failed: fail, {[1] = sig:example.com:reject}")',
      'mail.example.org; arc=pass ("example.com:s=arc-20160816:i=1")',
      'mail.example.org; dkim=fail ("body hash did not verify") header.d=example.com header.s=sel; dmarc=fail reason="No valid SPF, No valid DKIM" header.from=example.com (policy=reject)',
      // Semicolons inside comments, before words that name no method this file reads.
      "mx.example.net; dkim=pass (2048-bit key; unprotected) header.d=example.com header.i=@example.com header.a=rsa-sha256 header.s=sel header.b=AbCd1234",
      "mx.example.net; spf=pass (sender SPF authorized) smtp.mailfrom=example.com (client-ip=203.0.113.5; helo=mail.example.com; envelope-from=a@example.com; receiver=<UNKNOWN>)",
      "mx.example.net; dkim=fail (body hash mismatch; body probably modified in transit) header.d=example.com",
      // Parentheses that pair up inside a quoted string.
      'mx.example.net; dkim=fail reason="key retrieval failed (DNS)" header.d=example.com',
      // A quote inside a comment that no later quote closes is ordinary text (RFC 5322).
      'mx.example.net; dkim=fail (a literal " in a comment) header.d=example.com',
      'mx.example.net; spf=pass (mx.example.net: domain of "odd local"@example.com designates 203.0.113.5 as permitted sender) smtp.mailfrom="odd local"@example.com',
    ];
    for (const value of readable) {
      expect(parseAuthenticationResults(value).open, value).toBe(false);
    }
    // What stands behind such a comment is read: the quote took nothing of it.
    expect(parseAuthenticationResults('mx.example.net; dkim=fail (a literal " in a comment) header.d=example.com; dmarc=fail header.from=example.com').results.map((item) => item.method)).toEqual(["dkim", "dmarc"]);
  });

  it("reads a long crafted value in a time that grows with its length", () => {
    const values = [
      `mx; a=b (${'"x" '.repeat(50000)})`,
      `mx; a=b ("${'\\"'.repeat(100000)})`,
      `mx; a=b ${"(".repeat(100000)}${")".repeat(100000)}`,
      `mx; a=b ${"(; x)".repeat(40000)}`,
      `mx; a=b ${'"; x" '.repeat(40000)}`,
      `mx; a=b ";${"a".repeat(200000)}"`,
      `mx; a=b (;${"dkim/".repeat(40000)})`,
      `mx; a=b (;${"dkim (x) ".repeat(20000)})`,
    ];
    const start = performance.now();
    for (const value of values) {
      parseAuthenticationResults(value);
    }
    // About 30 ms in all on the machine this was written on: a quadratic read of one of them takes seconds.
    expect(performance.now() - start).toBeLessThan(1500);
  });

  it("takes a failure in a newest header that names no server as the receiving server's own word", () => {
    // Kept and written down after the review of 2026-12-03 (see "Known limits"): such a header is the receiving
    // server's by its shape alone, as Microsoft 365 writes it. It verifies nobody, and a failure in it is scored.
    const unnamed = ["spf=pass (sender IP is 203.0.113.5) smtp.mailfrom=lists.example.org; dkim=fail (body hash did not verify) header.d=supplier.example;dmarc=fail action=none header.from=supplier.example;compauth=fail reason=000"];
    expect(receivingServer(unnamed, [HOP])).toBe(NO_ID);
    expect(trustFailure(unnamed, supplier, NO_ID)).toMatchObject({ byServer: true });
    expect(trustFailure(["arc=fail (47)"], supplier, NO_ID)).toEqual({ summary: "arc=fail", byServer: true, unchecked: true });
    expect(checkSender(["dkim=pass header.d=supplier.example"], supplier, true, NO_ID)).toEqual({ kind: "unknown", why: "unnamed" });
  });

  it("keeps only result words in the summary for the Log, never a text written in place of one", () => {
    const quoted = 'mx.mycompany.example; dmarc=fail header.from=supplier.example; dkim="fail. confirm your mailbox at http://evil.example/fix"; spf=SoftFail smtp.mailfrom=supplier.example';
    expect(explicitFailure([quoted], supplier, OWN)).toBe("dmarc=fail header.from=supplier.example, spf=softfail smtp.mailfrom=supplier.example");
  });
});

describe("the receiving server's own clause in a hop, whatever name the sending host announced", () => {
  const server = "mx.mycompany.example; dkim=none; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=supplier.example";
  const below = "from x (x [10.0.0.9]) by mx.forged.example; Tue, 24 Nov 2026 09:00:00 +0000";
  /** A hop of the receiving server whose sending host announced the given name. */
  const hop = (announced: string): string => `from ${announced} (unknown [203.0.113.5]) by mx.mycompany.example (Postfix) with ESMTP id 4F2; Tue, 1 Dec 2026 10:00:00 +0100`;

  it("is found behind a name that holds a word by, a semicolon, a parenthesis that never closes, or two thousand characters", () => {
    for (const announced of ["x by evil.example", "x;y", "x( ", "x\\(", "x) by evil.example (", `${"a.".repeat(1000)}example`, `${"a".repeat(70000)}`]) {
      const domains = receivingDomains([hop(announced), below]);
      // The last one is longer than anything a mail server takes as a command: the hop is not read to its end then.
      expect(domains.has("mycompany.example"), announced.slice(0, 30)).toBe(announced.length < 60000);
      // The hop below, which came with the message, is never read: the message came in at the server's own hop.
      expect(domains.has("forged.example"), announced.slice(0, 30)).toBe(false);
    }
    // Every "by" of the hop counts: a name the sender adds takes none of the server's away (see receivingDomains).
    expect(receivingDomains([hop("x by evil.example")])).toEqual(new Set(["evil.example", "mycompany.example"]));
    expect(receivingDomains([hop("x;y")])).toEqual(new Set(["mycompany.example"]));
    expect(receivingDomains([hop("x( by evil.example")])).toEqual(new Set(["evil.example", "mycompany.example"]));
  });

  it("is not hidden by what the sender writes behind it: the envelope sender and the recipient", () => {
    // Review of 2026-12-03: Exim and Dovecot's LMTP write "(envelope-from <...>)" behind the server's clause, and most
    // servers write "for <recipient>". A quoted local part can hold spaces, parentheses and a word "by", so the last
    // "by" of a hop can be the sender's, as the first one can.
    const exim = (envelope: string, helo = "mail.spammer.example"): string =>
      `from mail.spammer.example ([203.0.113.5] helo=${helo}) by mx.mycompany.example with esmtps (TLS1.3) tls TLS_AES_256_GCM_SHA384 (Exim 4.96) (envelope-from <${envelope}>) id 1abc-0001-AB for me@mycompany.example; Tue, 01 Dec 2026 10:00:00 +0100`;
    const postfix = (recipient: string): string => `from mail.spammer.example (mail.spammer.example [203.0.113.5]) by mx.mycompany.example (Postfix) with ESMTPS id 4F2 for <${recipient}>; Tue, 01 Dec 2026 10:00:00 +0100`;
    const lmtp = (envelope: string): string => `from mx.mycompany.example ([10.0.0.2]) by store (Dovecot) with LMTP id AbCd (envelope-from <${envelope}>) for <me@mycompany.example>; Tue, 01 Dec 2026 10:00:01 +0100`;
    const entry = hop("mail.spammer.example");
    const hops: string[][] = [
      [exim('"a) by evil.example ("@spammer.example')],
      // The announced name opens a comment and the envelope sender closes it: the server's clause stands inside.
      [exim('"a)) by evil.example (b"@spammer.example', "x(")],
      [postfix('"me+x by evil.example y"@mycompany.example')],
      // The top hop of a server that hands the message to its store: what the sender writes behind its clause must
      // neither hide the hop below, which names the server, nor be read as the peer the server recorded.
      [lmtp('"a) by evil.example (b"@spammer.example'), entry],
      [lmtp('"[203.0.113.9]) by evil.example ("@spammer.example'), entry],
    ];
    for (const received of hops) {
      expect(receivingDomains(received).has("mycompany.example"), received[0]).toBe(true);
      expect(receivingServer([server], received), received[0]).toBe(OWN);
      expect(trustFailure([server], supplier, receivingServer([server], received)), received[0]).toMatchObject({ byServer: true });
    }
    // The hop below the one at which the message came in is still not read.
    expect(receivingDomains([lmtp('"[10.0.0.9]) by evil.example ("@spammer.example'), entry, below]).has("forged.example")).toBe(false);
  });

  it("reads the peer of a long hop in one pass", () => {
    // A run of spaces behind "helo" was read again from every position of it: 60,000 of them took about two seconds.
    const started = Date.now();
    expect(receivingDomains([`from x (helo${" ".repeat(60000)}x [203.0.113.5]) by mx.mycompany.example (Postfix); x`])).toEqual(new Set(["mycompany.example"]));
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("keeps the server's header the server's own under such a name, so that its failure stands", () => {
    for (const announced of ["mail.attacker.example", "x by evil.example", "x;y", "x(", `${"a.".repeat(950)}example`]) {
      const received = [hop(announced)];
      expect(receivingServer([server], received), announced.slice(0, 30)).toBe(OWN);
      expect(trustFailure([server], supplier, receivingServer([server], received)), announced.slice(0, 30)).toMatchObject({ byServer: true });
    }
  });

  it("still reads a hop below only while the hop above it came from one of the server's own hosts", () => {
    const inner = "from filter.mycompany.example (filter.mycompany.example [10.0.0.5]) by store.corp (Dovecot) with LMTP id 7; x";
    expect(receivingDomains([inner, hop("x by evil.example"), below])).toEqual(new Set(["evil.example", "mycompany.example"]));
    // The address the server recorded stands in front of its own clause, and so does the name the host announced. A
    // server that records such a name with spaces and parentheses as it is lets the name make the hop look like a
    // hand-over, so that the hops below are read too. That only adds names: the server's own stays, and its header
    // stays its own.
    const planted = [hop("x (filter [10.0.0.5]) by evil.example"), below];
    expect(receivingDomains(planted)).toEqual(new Set(["evil.example", "mycompany.example", "forged.example"]));
    expect(receivingServer([server], planted)).toBe(OWN);
  });
});

describe("a message the receiving server took in twice: delivered to one mailbox and redirected to another", () => {
  // The shapes of a server that seals what it takes in (ARC) and, at the second pass, writes only its verdict on the chain.
  const second = 'mx.mycompany.example; arc=pass ("mycompany.example:s=dkim:i=1")';
  const first =
    "i=1; mx.mycompany.example; dkim=pass header.d=supplier.example header.s=s1 header.b=AbCd; dmarc=pass (policy=none) header.from=supplier.example; spf=pass (mx.mycompany.example: domain of invoices@supplier.example designates 198.51.100.7 as permitted sender) smtp.mailfrom=invoices@supplier.example";
  const seal = (instance: number, domain: string): string => `i=${instance}; s=dkim; d=${domain}; t=1764576240; a=rsa-sha256; cv=${instance === 1 ? "none" : "pass"}; b=AbCdEf==`;
  const message = (over: Record<string, string[]> = {}): Record<string, string[]> => ({
    "authentication-results": [second],
    "arc-authentication-results": [first],
    "arc-seal": [seal(1, "mycompany.example")],
    received: [HOP],
    ...over,
  });
  /** No domain named as the server's own: the setting as it is until the user fills it. */
  const NONE: ReadonlySet<string> = new Set();
  const verifies = (headers: Record<string, string[]>, who: Sender = supplier, named: ReadonlySet<string> = NONE) => {
    const word = serverWord(headers, named);
    return checkSender(word.values, who, true, word.serverId);
  };

  it("reads what the server found at the first pass, in the result it sealed with its own domain", () => {
    expect(serverWord(message(), NONE).serverId).toBe(OWN);
    expect(verifies(message())).toEqual({ kind: "verified", domain: true });
    // The header of the second pass alone verifies nobody.
    expect(checkSender([second], supplier, true, OWN)).toMatchObject({ kind: "unverified" });
    // A seal of a host of the server's own domain counts as well.
    expect(verifies(message({ "arc-seal": [seal(1, "mx.mycompany.example")] }))).toEqual({ kind: "verified", domain: true });
  });

  it("keeps to the server's own header for a message it took in once", () => {
    const direct = ["mx.mycompany.example; dkim=none; spf=fail smtp.mailfrom=victim.example; dmarc=fail header.from=victim.example; arc=pass"];
    const forged = "i=1; mx.mycompany.example; dkim=pass header.d=victim.example; dmarc=pass header.from=victim.example";
    const headers = message({ "authentication-results": direct, "arc-authentication-results": [forged] });
    expect(serverWord(headers, NONE).values).toBe(direct);
    expect(verifies(headers, victim)).toMatchObject({ kind: "unverified" });
    // Without an ARC chain at all nothing changes.
    expect(serverWord({ "authentication-results": [second], received: [HOP] }, NONE).values).toEqual([second]);
  });

  it("takes nothing when the server did not confirm the chain", () => {
    for (const verdict of ["arc=reject", "arc=fail", "arc=none", "arc=temperror", "none"]) {
      expect(verifies(message({ "authentication-results": [`mx.mycompany.example; ${verdict}`] })), verdict).toMatchObject({ kind: "unverified" });
    }
    // Nor when another header in the server's name stands below its own, or the newest header is not the server's.
    expect(verifies(message({ "authentication-results": [second, second] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ received: [HOP.replace("by mx.mycompany.example", "by mx.elsewhere.example")] }))).toEqual({ kind: "unknown", why: "foreign" });
    expect(verifies(message({ "authentication-results": ["arc=pass"] }))).toEqual({ kind: "unknown", why: "unnamed" });
  });

  it("never takes a seal of another domain, also when its results name the server", () => {
    // Anybody can seal results they wrote themselves, with a valid chain of their own.
    expect(verifies(message({ "arc-seal": [seal(1, "attacker.example")] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [seal(1, "mycompany.example.attacker.example")] }))).toMatchObject({ kind: "unverified" });
    // Results that name another server, under the server's own seal, are not the server's own findings.
    expect(verifies(message({ "arc-authentication-results": [first.replace("mx.mycompany.example;", "mx.attacker.example;")] }))).toMatchObject({ kind: "unverified" });
  });

  it("takes a seal of a domain the user named as the server's own", () => {
    // Owner decision of 2026-12-03: a server that keeps several domains seals with the domain of the mailbox it
    // delivered to. The add-on cannot tell such a domain from a stranger's, so the user names it.
    const other = message({ "arc-seal": [seal(1, "othercompany.example")] });
    expect(verifies(other)).toMatchObject({ kind: "unverified" });
    expect(verifies(other, supplier, serverDomainsOf(["othercompany.example"]))).toEqual({ kind: "verified", domain: true });
    // By its registrable domain, as for the server's own name: a server may seal with the mailbox's domain or with the domain above it.
    expect(verifies(message({ "arc-seal": [seal(1, "mail.othercompany.example")] }), supplier, serverDomainsOf(["othercompany.example"]))).toEqual({ kind: "verified", domain: true });
    expect(verifies(other, supplier, serverDomainsOf(["office.othercompany.example"]))).toEqual({ kind: "verified", domain: true });
    // The server's own domain still counts, and no other domain does.
    expect(verifies(message(), supplier, serverDomainsOf(["othercompany.example"]))).toEqual({ kind: "verified", domain: true });
    expect(verifies(message({ "arc-seal": [seal(1, "attacker.example")] }), supplier, serverDomainsOf(["othercompany.example"]))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [seal(1, "othercompany.example.attacker.example")] }), supplier, serverDomainsOf(["othercompany.example"]))).toMatchObject({ kind: "unverified" });
    // Everything else holds as for the server's own seal: the results name the server, and the server confirmed the chain.
    expect(verifies(message({ "arc-seal": [seal(1, "othercompany.example")], "arc-authentication-results": [first.replace("mx.mycompany.example;", "mx.othercompany.example;")] }), supplier, serverDomainsOf(["othercompany.example"]))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [seal(1, "othercompany.example")], "authentication-results": ["mx.mycompany.example; arc=reject"] }), supplier, serverDomainsOf(["othercompany.example"]))).toMatchObject({ kind: "unverified" });
    // A failure the first pass found under such a seal is the server's own word too.
    const failed = "i=1; mx.mycompany.example; dkim=none; dmarc=fail header.from=supplier.example";
    const word = serverWord(message({ "arc-seal": [seal(1, "othercompany.example")], "arc-authentication-results": [failed] }), serverDomainsOf(["othercompany.example"]));
    expect(trustFailure(word.values, supplier, word.serverId)).toMatchObject({ byServer: true });
    expect(trustFailure(word.values, supplier, word.serverId)?.unchecked).toBeUndefined();
  });

  it("reads only the set with the highest instance, which the server sealed last", () => {
    const upstream = "i=1; mx.sender.example; arc=none";
    const own = first.replace("i=1;", "i=2;");
    // An earlier set of the sender's own provider below the server's.
    expect(verifies(message({ "arc-authentication-results": [own, upstream], "arc-seal": [seal(2, "mycompany.example"), seal(1, "sender.example")] }))).toEqual({ kind: "verified", domain: true });
    expect(verifies(message({ "arc-authentication-results": [upstream, own], "arc-seal": [seal(1, "sender.example"), seal(2, "mycompany.example")] }))).toEqual({ kind: "verified", domain: true });
    // A set above the server's own is somebody else's: the server's earlier set is not read past it.
    const above = "i=2; mx.mycompany.example; dkim=pass header.d=victim.example; dmarc=pass header.from=victim.example";
    const failed = "i=1; mx.mycompany.example; dkim=none; dmarc=fail header.from=victim.example";
    expect(verifies(message({ "arc-authentication-results": [above, failed], "arc-seal": [seal(2, "attacker.example"), seal(1, "mycompany.example")] }), victim)).toMatchObject({ kind: "unverified" });
  });

  it("takes nothing from a chain it cannot read", () => {
    const twice = { "arc-authentication-results": [first, first.replace("supplier.example", "victim.example")] };
    expect(verifies(message(twice))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [seal(1, "mycompany.example"), seal(1, "mycompany.example")] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": [seal(2, "mycompany.example")] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": ["s=dkim; d=mycompany.example; cv=none; b=x"] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-seal": ["i=1; d=mycompany.example; d=attacker.example; cv=none; b=x"] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-authentication-results": [first.replace("i=1;", "")] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-authentication-results": [first, "no instance; mx.mycompany.example; dkim=pass header.d=supplier.example"] }))).toMatchObject({ kind: "unverified" });
    expect(verifies(message({ "arc-authentication-results": [first.replace("i=1;", "i=99;")], "arc-seal": [seal(99, "mycompany.example")] }))).toMatchObject({ kind: "unverified" });
  });

  it("lets a failure of the first pass keep the white list from trusting a From", () => {
    const failed = "i=1; mx.mycompany.example; dkim=none; spf=fail smtp.mailfrom=attacker.example; dmarc=fail header.from=supplier.example";
    const word = serverWord(message({ "arc-authentication-results": [failed] }), NONE);
    expect(explicitFailure(word.values, supplier, word.serverId)).toBe("dkim=none, spf=fail smtp.mailfrom=attacker.example, dmarc=fail header.from=supplier.example");
    expect(trustFailure(word.values, supplier, word.serverId)).not.toBeNull();
    // What the first pass passed is no failure.
    const passed = serverWord(message(), NONE);
    expect(trustFailure(passed.values, supplier, passed.serverId)).toBeNull();
  });

  it("keeps the white list from trusting a From when the first pass cannot be read: the second pass checked nobody", () => {
    // Owner decision of 2026-12-02: whoever sends the message can break the chain that carries the first pass.
    const failure = (over: Record<string, string[]>) => {
      const word = serverWord(message(over), NONE);
      return trustFailure(word.values, supplier, word.serverId);
    };
    // The server rejected the chain, or could not judge it.
    expect(failure({ "authentication-results": ["mx.mycompany.example; arc=reject (signature check failed: fail, {[1] = sig:supplier.example:reject})"] })).toEqual({ summary: "arc=reject", byServer: true, unchecked: true });
    expect(failure({ "authentication-results": ["mx.mycompany.example; arc=fail"] })).toEqual({ summary: "arc=fail", byServer: true, unchecked: true });
    expect(failure({ "authentication-results": ["mx.mycompany.example; arc=temperror"] })).toMatchObject({ byServer: true, unchecked: true });
    // It accepted the chain, but the newest set is not its own, or cannot be read.
    expect(failure({ "arc-seal": [seal(1, "attacker.example")] })).toEqual({ summary: "arc=pass", byServer: true, unchecked: true });
    expect(failure({ "arc-seal": [] })).toMatchObject({ summary: "arc=pass", unchecked: true });
    expect(failure({ "arc-authentication-results": [first, first] })).toMatchObject({ summary: "arc=pass", unchecked: true });
    // A header in the server's name below its own keeps the first pass from being read, and clears nothing. It is not
    // the shape of a second pass, though (see the test of a server that writes one header per check): trust is
    // withheld, and nothing is sent.
    const below = "mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example";
    expect(failure({ "authentication-results": [second, below] })).toEqual({ summary: "arc=pass", byServer: false });
    // A message that passed three times: the newest set is the one of the second pass, which checked nobody either.
    expect(failure({ "arc-authentication-results": ["i=2; mx.mycompany.example; arc=pass", first], "arc-seal": [seal(2, "mycompany.example"), seal(1, "mycompany.example")] })).toMatchObject({ summary: "arc=pass", unchecked: true });
    // Not a second pass: the server checked the sender, the message carries no chain, or the header says nothing at all.
    expect(trustFailure(["mx.mycompany.example; dkim=pass header.d=supplier.example; dmarc=pass header.from=supplier.example; arc=reject"], supplier, OWN)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; spf=softfail smtp.mailfrom=supplier.example; arc=reject"], supplier, OWN)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; arc=none"], supplier, OWN)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; none"], supplier, OWN)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; auth=pass smtp.auth=anna"], supplier, OWN)).toBeNull();
    // Not the receiving server's own word: a header of another server, or one that cannot be read to its end.
    expect(trustFailure(["mx.filter.example; arc=reject"], supplier, null)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; arc=reject (never closed"], supplier, null)).toEqual({ summary: "", byServer: false });
    // The server's own header that cannot be read to its end is its word that cannot be read, like a second pass.
    // Nothing that was read in it is told: the sender may have written it.
    expect(trustFailure(["mx.mycompany.example; arc=reject (never closed"], supplier, OWN)).toEqual({ summary: "", byServer: true, unchecked: true });
    // A verdict that is no single word is not shown as one.
    expect(trustFailure(['mx.mycompany.example; arc="reject now"'], supplier, OWN)).toBeNull();
  });
  it("does not take a server that writes one header per check for a second pass", () => {
    // Review of 2026-12-03: with its ARC check on top, such a server looks like a second pass for every message that
    // carries a chain (mail a list or a forwarder sealed, mail sent through a large provider), redirected or not, and
    // its checks of the sender stand in the headers below. Mail of contacts must not go to an AI service for that.
    const arcOnly = "mx.mycompany.example; arc=pass smtp.remote-ip=40.107.22.52";
    const checks = ["mx.mycompany.example; dmarc=pass (p=reject dis=none) header.from=supplier.example", "mx.mycompany.example; spf=pass smtp.mailfrom=supplier.example", "mx.mycompany.example; dkim=pass header.d=supplier.example"];
    expect(trustFailure([arcOnly, ...checks], supplier, OWN)).toEqual({ summary: "arc=pass", byServer: false });
    // The server's only header stays a word that checked nobody.
    expect(trustFailure([arcOnly], supplier, OWN)).toEqual({ summary: "arc=pass", byServer: true, unchecked: true });
    // Without a chain the message is trusted as before, and a failure in a header below still withholds trust.
    expect(trustFailure(["mx.mycompany.example; arc=none", ...checks], supplier, OWN)).toBeNull();
    expect(trustFailure(["mx.mycompany.example; arc=none", "mx.mycompany.example; dmarc=fail header.from=supplier.example"], supplier, OWN)).toMatchObject({ byServer: false });
  });
});
