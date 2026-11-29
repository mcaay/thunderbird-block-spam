import { describe, expect, it } from "vitest";
import { rawDataWithoutSecrets } from "../../src/core/rawData";
import {
  KEY_APPROVED_DESTINATIONS,
  KEY_ATTENTION_NOTIFIED,
  KEY_AUTHSERV,
  KEY_CONSENT_BEFORE_PROMPT,
  KEY_CONSENT_RECORDED,
  KEY_LAST_COMMAND,
  KEY_LAST_IMPORT,
  KEY_PASSED,
  KEY_PENDING_DISPATCHES,
  KEY_PROTECTION_WISH,
  KEY_SCORING_LEDGER,
  KEY_SENT_WATCHED,
} from "../../src/core/keys";

describe("the raw data offered for download", () => {
  const auth = { clientId: "oaiapp_1", subject: "user-1", email: "user@example.com", idToken: "id-1", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 5, earliestRefreshAt: 0, scopes: ["openid"] };

  it("keeps the lists, the settings and the log, and leaves out keys, sign-in tokens and a pending sign-in", () => {
    const raw = {
      settings: { schemaVersion: 1 },
      entries: [{ list: "white", value: "customer.example" }],
      "log:0": [{ sender: "anna@customer.example" }],
      accessPoints: [
        { id: "openai", type: "openai-chat", apiKey: "sk-secret" },
        { id: "plan", type: "chatgpt", apiKey: "", auth },
      ],
      pendingSignIn: { state: "s", verifier: "pkce-verifier" },
    };
    const cleaned = rawDataWithoutSecrets(raw);
    expect(cleaned).toEqual({
      settings: raw.settings,
      entries: raw.entries,
      "log:0": raw["log:0"],
      accessPoints: [
        { id: "openai", type: "openai-chat", apiKey: "" },
        { id: "plan", type: "chatgpt", apiKey: "", auth: { expiresAt: 5, earliestRefreshAt: 0, scopes: ["openid"], idToken: "", accessToken: "", refreshToken: "" } },
      ],
    });
    const text = JSON.stringify(cleaned);
    // Neither the tokens nor what names the ChatGPT account (its e-mail address and its subject at OpenAI) or the
    // client it registered as.
    for (const secret of ["sk-secret", "id-1", "access-1", "refresh-1", "pkce-verifier", "user@example.com", "user-1", "oaiapp_1"]) {
      expect(text).not.toContain(secret);
    }
    // The stored data itself is not changed.
    expect(raw.accessPoints[0]?.apiKey).toBe("sk-secret");
  });

  it("leaves out the index of senders whose mail passed, whose digests can be matched against guessed contacts", () => {
    const passed = { addresses: ["0123456789abcdef"], domains: ["fedcba9876543210"] };
    const raw = { entries: [{ list: "white", value: "customer.example" }], [KEY_PASSED]: passed };
    expect(rawDataWithoutSecrets(raw)).toEqual({ entries: raw.entries });
    // The stored data itself is not changed: there the index keeps a later verdict from blocking those senders.
    expect(raw[KEY_PASSED]).toBe(passed);
  });

  it("leaves out the installation id and the samples the server of each account is learned from, and keeps the rest", () => {
    const meta = { lastTick: 7, hostId: "urn:uuid:1234", scanned: [{ accountId: "account1", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: true, forwardingChangedAt: null, joinedAi: [], joinedNotice: [] };
    const servers = { account1: { usual: "mx.mycompany.example", samples: [["mx.mycompany.example", 1, "0a1b2c3d", 20400]] }, account2: { usual: null, samples: [] } };
    const raw = { meta, [KEY_AUTHSERV]: servers, entries: [] };
    const cleaned = rawDataWithoutSecrets(raw);
    const { hostId: _hostId, ...rest } = meta;
    expect(cleaned).toEqual({ meta: rest, [KEY_AUTHSERV]: { account1: { usual: "mx.mycompany.example" }, account2: { usual: null } }, entries: [] });
    expect(JSON.stringify(cleaned)).not.toContain("0a1b2c3d");
    expect(JSON.stringify(cleaned)).not.toContain("urn:uuid:1234");
    // Malformed, it is left out, never copied.
    expect(rawDataWithoutSecrets({ [KEY_AUTHSERV]: "0a1b2c3d" })).toEqual({});
    expect(rawDataWithoutSecrets({ [KEY_AUTHSERV]: { account1: "0a1b2c3d", account2: { usual: 5, samples: [] } } })).toEqual({ [KEY_AUTHSERV]: { account2: {} } });
    // The stored data itself is not changed.
    expect(meta.hostId).toBe("urn:uuid:1234");
    expect(servers.account1.samples).toHaveLength(1);
  });

  it("is built from an explicit list of what rescues the settings, the lists, the services and the log, and leaves out the rest", () => {
    const kept = {
      settings: { schemaVersion: 1 },
      entries: [{ list: "white", value: "customer.example" }],
      accessPoints: [{ id: "openai", type: "openai-chat", endpoint: "https://api.example.com/v1" }],
      meta: { lastTick: 7, scanned: [], screeningSince: { account1: 5 } },
      [KEY_AUTHSERV]: { account1: { usual: "mx.mycompany.example" } },
      logMeta: { first: 0, last: 1 },
      "log:0": [{ sender: "anna@customer.example" }],
      "log:1": [{ sender: "cold@outreach.example" }],
    };
    const raw = {
      ...kept,
      // When each account was active, which service got a message, and what undoes the last command and import.
      "processed:in:20261128": ["account1 <m1@outreach.example>"],
      "processed:sent:20261128": ["account1 <s1@mycompany.example>"],
      [KEY_SCORING_LEDGER]: [1764316800000],
      [KEY_PENDING_DISPATCHES]: [{ messageId: "m1@outreach.example", service: "openai" }],
      [KEY_LAST_COMMAND]: { id: "c1", undo: { moves: [{ messageId: "m1@outreach.example" }] } },
      [KEY_LAST_IMPORT]: { undo: { remove: ["address all cold@outreach.example"] } },
      [KEY_SENT_WATCHED]: { account1: 1764316800000 },
      [KEY_APPROVED_DESTINATIONS]: ["openai-chat https://api.example.com/v1/chat/completions"],
      [KEY_CONSENT_BEFORE_PROMPT]: true,
      [KEY_CONSENT_RECORDED]: true,
      [KEY_ATTENTION_NOTIFIED]: ["openai"],
      [KEY_PROTECTION_WISH]: { protection: true },
      // A key of a later version, and one whose name an object has itself.
      futureRecord: "sk-future",
      constructor: "sk-constructor",
    };
    expect(rawDataWithoutSecrets(raw)).toEqual(kept);
    // A meta of another shape rescues nothing, and a field nobody named is left out.
    expect(rawDataWithoutSecrets({ meta: "sk-meta" })).toEqual({});
    expect(rawDataWithoutSecrets({ meta: { lastTick: 7, extra: "sk-extra" } })).toEqual({ meta: { lastTick: 7 } });
  });

  it("writes the subjects of the log without codes and the tokens of links, also of entries logged before, and leaves the stored log as it is", () => {
    const entry = { time: 1, sender: "noreply@bank.example", subject: "Your code is 482913, or open https://bank.example/verify?token=Ab3dE9xQ", outcome: "passed" };
    const kept = { sender: "anna@customer.example", subject: "Lunch on Friday? Order 2026" };
    const raw = { "log:0": [entry, kept, 7], "log:1": { 0: { subject: "Kod: 4821" } }, "log:2": "broken" };
    expect(rawDataWithoutSecrets(raw)).toEqual({
      "log:0": [{ ...entry, subject: "Your code is [number], or open https://bank.example/verify?[removed]" }, kept, 7],
      "log:1": { 0: { subject: "Kod: [number]" } },
      "log:2": "broken",
    });
    // The Log keeps its rows: the stored data itself is not changed.
    expect(entry.subject).toContain("482913");
  });

  it("writes the address of a service through the sanitizer of the export, and leaves out one that is no address a request can go to", () => {
    const endpoints = ["Authorization: Bearer sk-header", "http://remote.example/v1", "https://*.example.com/v1", "http://localhost:11434/v1?key=sk-query", "https://api.example.com/v1"];
    const cleaned = rawDataWithoutSecrets({ accessPoints: endpoints.map((endpoint, index) => ({ id: `p${index}`, endpoint })) });
    expect(cleaned).toEqual({
      accessPoints: [{ id: "p0" }, { id: "p1" }, { id: "p2" }, { id: "p3", endpoint: "http://localhost:11434/v1" }, { id: "p4", endpoint: "https://api.example.com/v1" }],
    });
    expect(JSON.stringify(cleaned)).not.toMatch(/sk-/);
  });

  it("reads malformed data leniently, and keeps only fields it knows to be safe, whatever the shape", () => {
    // What is no service record may be a secret: it is left out.
    expect(rawDataWithoutSecrets({ accessPoints: "sk-broken" })).toEqual({});
    expect(rawDataWithoutSecrets({ accessPoints: [null, 3, "sk-loose", { auth: "token", apiKey: 7 }] })).toEqual({ accessPoints: [{ apiKey: "" }] });
    expect(rawDataWithoutSecrets({ accessPoints: { a: { apiKey: "sk-secret" }, b: "sk-loose" } })).toEqual({ accessPoints: { a: { apiKey: "" } } });
    // One service stored on its own, with fields nobody knows.
    const single = rawDataWithoutSecrets({ accessPoints: { id: "x", type: "openai-chat", apiKey: "sk-secret", token: "sk-unknown", endpoint: "https://user:pw@api.example.com/v1?key=sk-query#k", nested: { apiKey: "sk-deep" } } });
    expect(single).toEqual({ accessPoints: { id: "x", type: "openai-chat", apiKey: "", endpoint: "https://api.example.com/v1" } });
    // A field of the wrong type is left out too.
    expect(rawDataWithoutSecrets({ accessPoints: [{ id: 5, name: "sk-name-as-secret?", lastError: ["sk-x"] }] })).toEqual({ accessPoints: [{ name: "sk-name-as-secret?" }] });
    const text = JSON.stringify([single, rawDataWithoutSecrets({ accessPoints: [{ auth: { refreshToken: "sk-r", extra: "sk-e", scopes: ["openid", 3] } }] })]);
    for (const secret of ["sk-secret", "sk-unknown", "sk-query", "sk-deep", "pw@", "sk-r", "sk-e"]) {
      expect(text).not.toContain(secret);
    }
  });
});
