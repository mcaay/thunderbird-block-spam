import { describe, expect, it } from "vitest";
import { buildPublicDomains, parseSender } from "../../src/core/address";
import { deliveredBy, learnRecipient, learnRecipients, PENDING_SENT_LIMIT, PendingSentCopies, sentByUser, sentCopyByUser, syncIdentities, targetDigest } from "../../src/core/learning";
import type { LearnContext } from "../../src/core/learning";
import { RECEIVED_HOP } from "../helpers/fakes";
import { addEntry, entryKey } from "../../src/core/lists";
import type { EntryMap, NewEntry } from "../../src/core/lists";

const publicDomains = buildPublicDomains(["gmail.com", "wp.pl"], [], []);

function context(entries: EntryMap, partial: Partial<LearnContext> = {}): LearnContext {
  return {
    entries,
    publicDomains,
    ownAddresses: new Set(["me@mycompany.example"]),
    accountId: "account1",
    scope: "all",
    source: "sent",
    now: 50,
    ...partial,
  };
}

function black(map: EntryMap, partial: Partial<NewEntry>): void {
  addEntry(map, { list: "black", kind: "address", value: "x@example.com", scope: "all", source: "manual", ...partial }, 1);
}

describe("learning from recipients", () => {
  it("whitelists the domain of a custom domain recipient", () => {
    const entries: EntryMap = new Map();
    expect(learnRecipient(context(entries), "Jan.Kowalski@Sales.Example.com")).toBe("added");
    expect(entries.get(entryKey("domain", "example.com", "all"))).toMatchObject({
      list: "white",
      source: "sent",
      addedAt: 50,
    });
  });

  it("whitelists the address of a public domain recipient", () => {
    const entries: EntryMap = new Map();
    expect(learnRecipient(context(entries), "someone@gmail.com")).toBe("added");
    expect(entries.get(entryKey("address", "someone@gmail.com", "all"))?.list).toBe("white");
    expect(entries.has(entryKey("domain", "gmail.com", "all"))).toBe(false);
  });

  it("skips the user's own addresses", () => {
    const entries: EntryMap = new Map();
    expect(learnRecipient(context(entries), "Me@MyCompany.example")).toBe("own");
    expect(entries.size).toBe(0);
  });

  it("ignores what is not an address", () => {
    const entries: EntryMap = new Map();
    expect(learnRecipient(context(entries), "undisclosed-recipients")).toBe("invalid");
    expect(entries.size).toBe(0);
  });

  it("uses the account as scope when new entries are per account", () => {
    const entries: EntryMap = new Map();
    learnRecipient(context(entries, { scope: "account1" }), "a@example.com");
    expect(entries.has(entryKey("domain", "example.com", "account1"))).toBe(true);
  });

  it("records the scan source", () => {
    const entries: EntryMap = new Map();
    learnRecipient(context(entries, { source: "scan" }), "a@example.com");
    expect([...entries.values()][0]?.source).toBe("scan");
  });

  it("reports known recipients without changing them", () => {
    const entries: EntryMap = new Map();
    learnRecipient(context(entries, { now: 1 }), "a@example.com");
    expect(learnRecipient(context(entries, { now: 2 }), "b@example.com")).toBe("known");
    expect([...entries.values()][0]?.addedAt).toBe(1);
  });

  it("counts changed entries for a list of recipients", () => {
    const entries: EntryMap = new Map();
    const summary = learnRecipients(context(entries), [
      "a@example.com",
      "b@example.com",
      "c@gmail.com",
      "me@mycompany.example",
      "nonsense",
    ]);
    expect(summary.changed).toBe(2);
    expect(entries.size).toBe(2);
  });
});

describe("black list conflicts", () => {
  it("rule 1: a manual block of the address stops learning", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "address", value: "x@example.com" });
    expect(learnRecipient(context(entries), "x@example.com")).toBe("manual-block");
    expect(entries.size).toBe(1);
    expect(entries.has(entryKey("domain", "example.com", "all"))).toBe(false);
  });

  it("rule 1: a manual block of the domain stops learning and adds no exception", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "example.com" });
    expect(learnRecipient(context(entries), "john@mail.example.com")).toBe("manual-block");
    expect(entries.size).toBe(1);
    expect([...entries.values()][0]).toMatchObject({ list: "black", source: "manual" });
  });

  it("rule 1: a manual block of a public domain stops learning an address there", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "gmail.com" });
    expect(learnRecipient(context(entries), "someone@gmail.com")).toBe("manual-block");
    expect(entries.size).toBe(1);
  });

  it("rule 1: a manual block scoped to the account of the sent message counts", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "example.com", scope: "account1" });
    expect(learnRecipient(context(entries), "x@example.com")).toBe("manual-block");
  });

  it("rule 1: a manual block scoped to another account does not count", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "example.com", scope: "account2" });
    expect(learnRecipient(context(entries), "x@example.com")).toBe("added");
    expect(entries.get(entryKey("domain", "example.com", "all"))?.list).toBe("white");
    expect(entries.get(entryKey("domain", "example.com", "account2"))?.list).toBe("black");
  });

  it("a manual block of another address in the domain does not stop learning the domain", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "address", value: "newsletter@example.com" });
    expect(learnRecipient(context(entries), "john@example.com")).toBe("added");
    expect(entries.get(entryKey("domain", "example.com", "all"))?.list).toBe("white");
    expect(entries.get(entryKey("address", "newsletter@example.com", "all"))?.list).toBe("black");
  });

  it("rule 2: an AI block with the same key is replaced", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "example.com", source: "ai" });
    expect(learnRecipient(context(entries), "john@example.com")).toBe("replaced");
    expect(entries.size).toBe(1);
    expect(entries.get(entryKey("domain", "example.com", "all"))).toMatchObject({ list: "white", source: "sent" });
  });

  it("rule 2: an AI block of the address is replaced for a public domain", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "address", value: "someone@gmail.com", source: "ai" });
    expect(learnRecipient(context(entries), "someone@gmail.com")).toBe("replaced");
    expect(entries.get(entryKey("address", "someone@gmail.com", "all"))?.list).toBe("white");
  });

  it("rule 2: an AI block with a different key stays, and the white list entry is added", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "address", value: "sales@example.com", source: "ai" });
    expect(learnRecipient(context(entries), "john@example.com")).toBe("added");
    expect(entries.get(entryKey("address", "sales@example.com", "all"))?.list).toBe("black");
    expect(entries.get(entryKey("domain", "example.com", "all"))?.list).toBe("white");
  });

  it("rule 2: an AI block with another key that still decides the recipient is removed", () => {
    // From when example.com was a public domain: the AI blocked the address.
    const address: EntryMap = new Map();
    black(address, { kind: "address", value: "john@example.com", source: "ai" });
    expect(learnRecipient(context(address), "john@example.com")).toBe("added");
    expect([...address.values()]).toMatchObject([{ list: "white", kind: "domain", value: "example.com" }]);

    // From when new entries were per account: the AI blocked the domain in account1.
    const scoped: EntryMap = new Map();
    black(scoped, { kind: "domain", value: "example.com", scope: "account1", source: "ai" });
    expect(learnRecipient(context(scoped), "john@example.com")).toBe("added");
    expect(scoped.has(entryKey("domain", "example.com", "account1"))).toBe(false);

    // An entry that already existed counts as replaced when an AI block behind it goes.
    const known: EntryMap = new Map();
    addEntry(known, { list: "white", kind: "domain", value: "example.com", scope: "all", source: "scan" }, 1);
    black(known, { kind: "domain", value: "example.com", scope: "account1", source: "ai" });
    expect(learnRecipient(context(known), "john@example.com")).toBe("replaced");
    expect(known.size).toBe(1);
  });
});

describe("identities", () => {
  it("adds own addresses as smart targets with scope all", () => {
    const entries: EntryMap = new Map();
    expect(syncIdentities(entries, ["Me@MyCompany.example", "private@gmail.com"], publicDomains, 7)).toBe(2);
    expect(entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({
      list: "white",
      source: "identity",
      addedAt: 7,
    });
    expect(entries.get(entryKey("address", "private@gmail.com", "all"))?.source).toBe("identity");
  });

  it("adds nothing when an entry with that key exists on the white list", () => {
    const entries: EntryMap = new Map();
    addEntry(entries, { list: "white", kind: "address", value: "private@gmail.com", scope: "all", source: "manual" }, 1);
    addEntry(entries, { list: "white", kind: "domain", value: "mycompany.example", scope: "all", source: "sent" }, 1);
    expect(syncIdentities(entries, ["me@mycompany.example", "private@gmail.com"], publicDomains, 7)).toBe(0);
    expect(entries.get(entryKey("address", "private@gmail.com", "all"))?.source).toBe("manual");
    expect(entries.get(entryKey("domain", "mycompany.example", "all"))?.source).toBe("sent");
  });

  it("never keeps one of the user's own addresses on the black list, in any scope", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "address", value: "private@gmail.com" });
    addEntry(entries, { list: "black", kind: "address", value: "private@gmail.com", scope: "account2", source: "ai" }, 1);
    addEntry(entries, { list: "black", kind: "address", value: "me@mycompany.example", scope: "account1", source: "manual" }, 1);
    addEntry(entries, { list: "black", kind: "address", value: "other@gmail.com", scope: "all", source: "manual" }, 1);
    // The identity entry takes the place of the one with its key, the others go.
    expect(syncIdentities(entries, ["me@mycompany.example", "private@gmail.com"], publicDomains, 7)).toBe(4);
    expect(entries.get(entryKey("address", "private@gmail.com", "all"))).toMatchObject({ list: "white", source: "identity" });
    expect(entries.has(entryKey("address", "private@gmail.com", "account2"))).toBe(false);
    expect(entries.has(entryKey("address", "me@mycompany.example", "account1"))).toBe(false);
    expect(entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({ list: "white", source: "identity" });
    // Somebody else's address at a public provider stays blocked.
    expect(entries.get(entryKey("address", "other@gmail.com", "all"))?.list).toBe("black");
    expect(syncIdentities(entries, ["me@mycompany.example", "private@gmail.com"], publicDomains, 8)).toBe(0);
  });

  it("never keeps the user's own domain on the black list, in any scope", () => {
    const entries: EntryMap = new Map();
    black(entries, { kind: "domain", value: "mycompany.example" });
    addEntry(entries, { list: "black", kind: "domain", value: "mycompany.example", scope: "account1", source: "ai" }, 1);
    addEntry(entries, { list: "black", kind: "address", value: "it@mycompany.example", scope: "all", source: "manual" }, 1);
    expect(syncIdentities(entries, ["me@mycompany.example"], publicDomains, 7)).toBe(2);
    expect(entries.get(entryKey("domain", "mycompany.example", "all"))).toMatchObject({ list: "white", source: "identity" });
    expect(entries.has(entryKey("domain", "mycompany.example", "account1"))).toBe(false);
    // A blocked address of the own domain stays blocked.
    expect(entries.get(entryKey("address", "it@mycompany.example", "all"))?.list).toBe("black");
  });

  it("adds the entry again after the user removed it", () => {
    const entries: EntryMap = new Map();
    syncIdentities(entries, ["me@mycompany.example"], publicDomains, 1);
    entries.clear();
    expect(syncIdentities(entries, ["me@mycompany.example"], publicDomains, 2)).toBe(1);
  });
});

describe("a copy in a Sent folder", () => {
  const own = new Set(["me@mycompany.example"]);
  const me = parseSender("me@mycompany.example");
  const copy = (headers: Record<string, string[]>) => sentByUser([me], async () => headers, { own, publicDomains, serverDomains: new Set<string>() });
  const verified = "mx.mycompany.example; dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example";

  it("counts as delivered by the headers of delivery, also SPF, ARC, the marks of a spam filter and Exchange's anonymous mark", () => {
    for (const name of ["delivered-to", "x-original-to", "authentication-results", "received-spf", "arc-seal", "arc-authentication-results", "x-spam-status", "x-spam-flag"]) {
      expect(deliveredBy({ [name]: ["x"] }), name).toBe(true);
    }
    expect(deliveredBy({ "x-ms-exchange-organization-authas": [" anonymous "] })).toBe(true);
    expect(deliveredBy({ "x-ms-exchange-organization-authas": ["Internal"], received: ["by smtp.mycompany.example; x"] })).toBe(false);
    expect(deliveredBy({ "x-spam-flag": ["  "] })).toBe(false);
  });

  it("is the user's own when delivered only while the server that received it verified the user's From, never by a header that names no server", async () => {
    await expect(copy({ received: ["by smtp.mycompany.example; x"] })).resolves.toBe(true);
    await expect(copy({ "received-spf": ["Pass"], "authentication-results": [verified], received: [RECEIVED_HOP] })).resolves.toBe(true);
    await expect(copy({ "received-spf": ["Pass"] })).resolves.toBe(false);
    await expect(copy({ "authentication-results": ["dkim=pass header.d=mycompany.example; dmarc=pass header.from=mycompany.example"], received: [RECEIVED_HOP] })).resolves.toBe(false);
    // A header in the name of a server that no receiving hop names came with the message.
    await expect(copy({ "authentication-results": [verified] })).resolves.toBe(false);
    await expect(copy({ "authentication-results": [verified], received: [RECEIVED_HOP.replace("by mx.mycompany.example", "by mx.elsewhere.example")] })).resolves.toBe(false);
  });

  it("goes by the domains the user named as they are once its headers are read", async () => {
    // Review of 2026-12-03 (third): the set was taken before the read, so a domain the user removed while the headers
    // of a copy were read still counted for it, and its recipients were learned.
    const redirected = {
      "delivered-to": ["me@mycompany.example"],
      received: [RECEIVED_HOP],
      "authentication-results": ["mx.mycompany.example; arc=pass"],
      "arc-authentication-results": [`i=1; ${verified}`],
      "arc-seal": ["i=1; s=dkim; d=retired.example; cv=none; b=AbCd=="],
    };
    const parse = async (raw: string): Promise<string[]> => [raw];
    const state = { publicDomains, serverDomains: new Set(["retired.example"]) };
    await expect(sentCopyByUser(state, own, "me@mycompany.example", async () => redirected, parse)).resolves.toBe(true);
    const removedMeanwhile = sentCopyByUser(state, own, "me@mycompany.example", async () => {
      state.serverDomains = new Set();
      return redirected;
    }, parse);
    await expect(removedMeanwhile).resolves.toBe(false);
  });

  it("never waits: a delivered copy that the server did not verify is not the user's, from the first message on", async () => {
    await expect(copy({ "delivered-to": ["me@mycompany.example"] })).resolves.toBe(false);
    // A colleague at the user's own domain, or an automatic reply, is not the user's either.
    const colleague = parseSender("anna@mycompany.example");
    await expect(sentByUser([colleague], async () => ({ "delivered-to": ["x"] }), { own, publicDomains, serverDomains: new Set<string>() })).resolves.toBe(false);
    await expect(copy({ "authentication-results": [verified], received: [RECEIVED_HOP], "auto-submitted": ["auto-replied"] })).resolves.toBe(false);
  });
});

describe("the Sent copies that an earlier version kept waiting for the server of their account", () => {
  const copy = (index: number, targets: string[]) => ({ accountId: "account1", messageId: `m${index}@mycompany.example`, copy: `account1 =${index}`, folder: null, targets });

  it("reads them as stored, holds the smart targets of their recipients by their digests, and forgets the ones that were decided", async () => {
    const data: Record<string, unknown> = {};
    const store = { set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)), remove: async () => undefined };
    const stored = [
      copy(1, [targetDigest("domain", "client.example"), targetDigest("address", "b@gmail.com")]),
      copy(2, [targetDigest("address", "c@gmail.com")]),
      // What does not validate is left out.
      { accountId: 1 },
      "x",
      copy(3, ["client.example"]),
    ];
    const record = new PendingSentCopies(store, "pendingSentCopies", stored);
    expect(record.all().map((item) => item.copy)).toEqual(["account1 =1", "account1 =2"]);
    for (const [address, held] of [["bob@client.example", true], ["b@gmail.com", true], ["c@gmail.com", true], ["d@gmail.com", false], ["e@other.example", false]] as const) {
      expect(record.holds(parseSender(address) as NonNullable<ReturnType<typeof parseSender>>), address).toBe(held);
    }
    await record.remove(["account1 =1"]);
    expect(record.holds(parseSender("bob@client.example") as NonNullable<ReturnType<typeof parseSender>>)).toBe(false);
    expect(data.pendingSentCopies).toEqual([copy(2, [targetDigest("address", "c@gmail.com")])]);
    await record.remove(["account1 =2"]);
    expect(data.pendingSentCopies).toEqual([]);
    // At most PENDING_SENT_LIMIT of them are read, the newest ones.
    const many = Array.from({ length: PENDING_SENT_LIMIT + 5 }, (_, index) => copy(100 + index, []));
    const bounded = new PendingSentCopies(null, "pendingSentCopies", many);
    expect(bounded.all()).toHaveLength(PENDING_SENT_LIMIT);
    expect(bounded.all()[0]?.copy).toBe("account1 =105");
  });
});
