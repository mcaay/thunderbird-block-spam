import { describe, expect, it } from "vitest";
import { applySettingsPatch, inferKind, manualEntry } from "../../src/core/edit";
import { accountReference, applyImport, buildExport, EXPORT_FORMAT, scannedByFile } from "../../src/core/exportImport";
import type { ExportFile, ImportContext } from "../../src/core/exportImport";
import { entriesFromArray, entryKey } from "../../src/core/lists";
import { folderKey } from "../../src/core/ports";
import { defaultSettings, validateSettings, ValidationError } from "../../src/core/settings";
import type { AccessPoint, AccountInfo, Entry, Settings } from "../../src/core/types";
import { CHATGPT_RESPONSES_URL } from "../../src/ai/chatgpt";
import { ANTHROPIC_MESSAGES_URL } from "../../src/ai/anthropic";
import { checkImportedDefinition } from "../../src/ai/presets";
import { accessPoint } from "../helpers/harness";

const NOW = Date.UTC(2026, 10, 21, 12);

const ACCOUNTS: AccountInfo[] = [
  { id: "account1", name: "Work", email: "me@mycompany.example" },
  { id: "account2", name: "Private", email: "me@gmail.com" },
  { id: "account3", name: "Local Folders", email: null },
];

function entry(partial: Partial<Entry>): Entry {
  return { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent", addedAt: 100, ...partial };
}

function source(): { settings: Settings; entries: ReturnType<typeof entriesFromArray>; accessPoints: AccessPoint[] } {
  const settings = defaultSettings(NOW);
  settings.protection = true;
  settings.protectionOnAt = NOW;
  settings.cutoff = 0.7;
  settings.prompt = "Custom prompt";
  settings.smart = false;
  settings.observation = true;
  settings.newEntryScope = "account";
  settings.noVerdictAction = "screening";
  settings.publicDomainsAdded = ["myisp.example"];
  settings.publicDomainsRemoved = ["gmail.com"];
  settings.forwardingMailboxes = ["office@partner.example"];
  settings.forwardLabels = ["From:", "Von:"];
  settings.sentFoldersAdded = [{ accountId: "account1", path: "/Sent/Clients" }];
  settings.sentFoldersRemoved = [{ accountId: "account2", path: "/Sent" }];
  settings.monitoredFoldersAdded = [{ accountId: "account1", path: "/Projects" }];
  settings.screeningFolders = [{ accountId: "account1", path: "/Screening" }];
  return {
    settings,
    entries: entriesFromArray([
      entry({}),
      entry({ list: "black", kind: "address", value: "cold@outreach.example", scope: "account1", source: "manual" }),
      entry({ kind: "address", value: "friend@gmail.com", scope: "account3" }),
      entry({ value: "gone.example", scope: "account9" }),
    ]),
    accessPoints: [
      accessPoint({ id: "ap1", name: "OpenAI", apiKey: "sk-secret", cooldownUntil: 99, needsAttention: true, lastError: "HTTP 401" }),
      accessPoint({
        id: "ap2",
        type: "chatgpt",
        name: "ChatGPT plan",
        endpoint: CHATGPT_RESPONSES_URL,
        apiKey: "",
        auth: { clientId: "oaiapp_x", subject: "s", email: "e@x", idToken: "idtoken", accessToken: "accesstoken", refreshToken: "refreshtoken", expiresAt: 1, earliestRefreshAt: 0, scopes: [] },
      }),
    ],
  };
}

function context(partial: Partial<ImportContext> = {}): ImportContext {
  let counter = 0;
  return {
    accounts: ACCOUNTS,
    folders: new Set(
      [
        { accountId: "account1", path: "/Sent/Clients" },
        { accountId: "account2", path: "/Sent" },
        { accountId: "account1", path: "/Projects" },
        { accountId: "account1", path: "/Screening" },
      ].map(folderKey),
    ),
    folderFacts: [],
    sentDefaults: [],
    inboxes: [],
    publicDomains: new Set(["gmail.com"]),
    now: 99,
    newId: () => `new-${++counter}`,
    needsSecret: (definition) => definition.type !== "systemone",
    checkAccessPoint: checkImportedDefinition,
    ...partial,
  };
}

function target(entries: Entry[] = []): { settings: Settings; entries: ReturnType<typeof entriesFromArray>; accessPoints: AccessPoint[] } {
  return { settings: defaultSettings(NOW - 1000), entries: entriesFromArray(entries), accessPoints: [accessPoint({ id: "local", name: "Local" })] };
}

describe("export", () => {
  it("writes lists, settings and access point definitions", () => {
    const { file, skipped } = buildExport(source(), ACCOUNTS, NOW);
    expect(file.format).toBe(EXPORT_FORMAT);
    expect(file.version).toBe(1);
    expect(file.exportedAt).toBe("2026-11-21T12:00:00.000Z");
    expect(file.entries).toEqual([
      entry({ scope: "all" }),
      { ...entry({ list: "black", kind: "address", value: "cold@outreach.example", source: "manual" }), scope: { account: "me@mycompany.example" } },
      { ...entry({ kind: "address", value: "friend@gmail.com" }), scope: { account: "name:Local Folders" } },
    ]);
    expect(file.settings).toEqual({
      observation: true,
      newEntryScope: "account",
      noVerdictAction: "screening",
      smart: false,
      cutoff: 0.7,
      prompt: "Custom prompt",
      publicDomainsAdded: ["myisp.example"],
      publicDomainsRemoved: ["gmail.com"],
      forwardingMailboxes: ["office@partner.example"],
      forwardLabels: ["From:", "Von:"],
      sentFoldersAdded: [{ account: "me@mycompany.example", path: "/Sent/Clients" }],
      sentFoldersRemoved: [{ account: "me@gmail.com", path: "/Sent" }],
      monitoredFoldersAdded: [{ account: "me@mycompany.example", path: "/Projects" }],
      screeningFolders: [{ account: "me@mycompany.example", path: "/Screening" }],
      forwardUnresolved: "score",
      accountsWithoutAi: [],
      neverSendReplies: false,
    });
    expect(skipped).toBe(1);
  });

  it("carries the choices that keep mail away from AI services: Replace takes them for the accounts here, a merge leaves them", () => {
    const kept = source();
    kept.settings.forwardUnresolved = "never";
    kept.settings.neverSendReplies = true;
    kept.settings.accountSwitches = [
      { accountId: "account1", on: true, at: 5, ai: false },
      { accountId: "account9", on: true, at: 5, ai: false },
      { accountId: "account2", on: false, at: 5 },
    ];
    const { file } = buildExport(kept, ACCOUNTS, NOW);
    // By address, like everything of an account; an account that is gone is left out, and the local switches stay here.
    expect(file.settings.accountsWithoutAi).toEqual(["me@mycompany.example"]);
    expect(file.settings.forwardUnresolved).toBe("never");
    expect(file.settings.neverSendReplies).toBe(true);
    expect(JSON.stringify(file)).not.toContain('"on":');

    const replaced = target();
    const report = applyImport(replaced, structuredClone(file), "replace", context());
    expect(report).toMatchObject({ withoutAi: ["me@mycompany.example"], forwardNever: true, repliesNever: true });
    expect(replaced.settings.forwardUnresolved).toBe("never");
    expect(replaced.settings.neverSendReplies).toBe(true);
    expect(replaced.settings.accountSwitches).toEqual([{ accountId: "account1", on: true, at: 0, ai: false }]);

    // A choice made here is never taken back by a file: Replace with a file that asks AI services keeps it.
    const strict = target();
    strict.settings = { ...strict.settings, forwardUnresolved: "never", neverSendReplies: true, accountSwitches: [{ accountId: "account2", on: true, at: 7, ai: false }] };
    const open = buildExport(source(), ACCOUNTS, NOW).file;
    const kept2 = applyImport(strict, structuredClone(open), "replace", context());
    expect(kept2).toMatchObject({ withoutAi: [], forwardNever: false, repliesNever: false });
    expect(strict.settings.forwardUnresolved).toBe("never");
    expect(strict.settings.neverSendReplies).toBe(true);
    expect(strict.settings.accountSwitches).toEqual([{ accountId: "account2", on: true, at: 7, ai: false }]);

    // A merge leaves them as they are, and a file of an earlier version without them is read as before.
    const merged = target();
    const mergeReport = applyImport(merged, structuredClone(file), "merge", context());
    expect(mergeReport).toMatchObject({ withoutAi: [], forwardNever: false, repliesNever: false });
    expect(merged.settings.forwardUnresolved).toBe("score");
    expect(merged.settings.neverSendReplies).toBe(false);
    expect(merged.settings.accountSwitches).toEqual([]);
    const { forwardUnresolved: _forward, accountsWithoutAi: _accounts, neverSendReplies: _replies, ...older } = file.settings;
    const earlier = target();
    expect(() => applyImport(earlier, { ...structuredClone(file), settings: older }, "replace", context())).not.toThrow();
    expect(earlier.settings.neverSendReplies).toBe(false);
    expect(() => applyImport(target(), { ...structuredClone(file), settings: { ...older, forwardUnresolved: "always" } }, "replace", context())).toThrow(ValidationError);
    expect(() => applyImport(target(), { ...structuredClone(file), settings: { ...older, neverSendReplies: "yes" } }, "replace", context())).toThrow(ValidationError);
  });

  it("never contains secrets, temporary state or local switches", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    expect(file.accessPoints).toEqual([
      { type: "openai-chat", name: "OpenAI", enabled: true, endpoint: "https://api.example.com/v1", model: "model-1" },
      { type: "chatgpt", name: "ChatGPT plan", enabled: true, endpoint: CHATGPT_RESPONSES_URL, model: "model-1" },
    ]);
    const text = JSON.stringify(file);
    for (const secret of ["sk-secret", "refreshtoken", "accesstoken", "idtoken", "oaiapp_x", "cooldownUntil", "needsAttention", "lastError", "protection", "installedAt", "account1"]) {
      expect(text, secret).not.toContain(secret);
    }
  });

  it("writes no credential that an address of a service holds, and switches such a service off in the file", () => {
    const stored = source();
    stored.accessPoints = [
      accessPoint({ id: "q", name: "Query", type: "systemone", endpoint: "https://gateway.example/v1/score?key=k-secret-1#part" }),
      accessPoint({ id: "u", name: "User", type: "openai-chat", endpoint: "https://user:p-secret-2@llm.example:8443/v1" }),
      accessPoint({ id: "c", name: "Clean", type: "openai-chat", endpoint: "https://api.example.com/v1" }),
    ];
    const { file, shortened } = buildExport(stored, ACCOUNTS, NOW);
    expect(shortened).toBe(2);
    expect(file.accessPoints).toMatchObject([
      { name: "Query", enabled: false, endpoint: "https://gateway.example/v1/score" },
      { name: "User", enabled: false, endpoint: "https://llm.example:8443/v1" },
      { name: "Clean", enabled: true, endpoint: "https://api.example.com/v1" },
    ]);
    const text = JSON.stringify(file);
    for (const secret of ["k-secret-1", "p-secret-2", "user:", "#part"]) {
      expect(text, secret).not.toContain(secret);
    }
    // The services here are left as they are.
    expect(stored.accessPoints[0]?.endpoint).toBe("https://gateway.example/v1/score?key=k-secret-1#part");
    expect(buildExport(source(), ACCOUNTS, NOW).shortened).toBe(0);
  });

  it("tells before Replace which accounts here the file counts as scanned", () => {
    const file = { scanned: [{ account: "me@mycompany.example", folders: ["/Sent"] }, { account: "name:Local Folders", folders: [] }, { account: "other@elsewhere.example", folders: ["/Sent"] }, { account: "me@mycompany.example", folders: [] }, "not a record"] };
    expect(scannedByFile(file, ACCOUNTS)).toEqual(["me@mycompany.example", "name:Local Folders"]);
    // A file without the record, from an earlier version, counts nothing as scanned.
    expect(scannedByFile({ entries: [] }, ACCOUNTS)).toEqual([]);
    expect(scannedByFile(null, ACCOUNTS)).toEqual([]);
  });

  it("names an account by its email address, or by its name when it has none", () => {
    expect(accountReference(ACCOUNTS[0] as AccountInfo)).toBe("me@mycompany.example");
    expect(accountReference(ACCOUNTS[2] as AccountInfo)).toBe("name:Local Folders");
  });
});

describe("import: merge", () => {
  it("unites the lists and leaves settings and access points untouched", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target([
      entry({ value: "local.example", source: "manual" }),
      entry({ value: "customer.example", source: "manual", addedAt: 5 }),
      entry({ list: "white", kind: "address", value: "cold@outreach.example", scope: "account1", source: "sent" }),
    ]);
    const before = { settings: structuredClone(local.settings), accessPoints: structuredClone(local.accessPoints) };
    const report = applyImport(local, file, "merge", context());
    expect(report).toMatchObject({ mode: "merge", entriesAdded: 1, entriesReplaced: 1, entriesUnchanged: 1, skipped: [], accessPoints: 0 });
    // The entry that changed sides is named, by the list the file put it on: a trusted sender became a blocked one.
    expect(report.movedToBlack).toEqual(["cold@outreach.example"]);
    expect(report.movedToWhite).toEqual([]);
    expect(local.settings).toEqual(before.settings);
    expect(local.accessPoints).toEqual(before.accessPoints);
    expect(local.entries.size).toBe(4);
    // The same key in the same list keeps the local entry.
    expect(local.entries.get(entryKey("domain", "customer.example", "all"))).toMatchObject({ source: "manual", addedAt: 5 });
    // An imported entry replaces an existing entry with the same key in the other list.
    expect(local.entries.get(entryKey("address", "cold@outreach.example", "account1"))).toMatchObject({ list: "black", source: "manual" });
    expect(local.entries.get(entryKey("address", "friend@gmail.com", "account3"))?.list).toBe("white");
    expect(local.entries.has(entryKey("domain", "local.example", "all"))).toBe(true);
  });

  it("never puts the user's own domain on the black list, in a merge or a replace, and says so", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const own = [
      { list: "black", kind: "domain", value: "mycompany.example", scope: "all", source: "manual", addedAt: 1 },
      { list: "black", kind: "domain", value: "side.example", scope: { account: "me@mycompany.example" }, source: "manual", addedAt: 1 },
      { list: "black", kind: "address", value: "colleague@mycompany.example", scope: "all", source: "manual", addedAt: 1 },
      { list: "black", kind: "domain", value: "gmail.com", scope: "all", source: "manual", addedAt: 1 },
    ];
    const withOwn = { ...file, entries: [...file.entries, ...own] };
    // Every identity counts, not only the address of each account.
    const here = context({ identities: ["me@mycompany.example", "me@side.example", "me@gmail.com"] });
    for (const mode of ["merge", "replace"] as const) {
      const local = target();
      const report = applyImport(local, structuredClone(withOwn), mode, here);
      expect(report.skipped, mode).toEqual([
        { kind: "entry", item: "mycompany.example", account: "", ownDomain: true },
        { kind: "entry", item: "side.example", account: "", ownDomain: true },
      ]);
      expect(local.entries.has(entryKey("domain", "mycompany.example", "all")), mode).toBe(false);
      // An address at the own domain, and a domain of a public provider, are taken as they are.
      expect(local.entries.get(entryKey("address", "colleague@mycompany.example", "all"))?.list, mode).toBe("black");
      expect(local.entries.get(entryKey("domain", "gmail.com", "all"))?.list, mode).toBe("black");
    }
    // A replacing file that makes the domain a public provider does not make it fair game: which domains are the
    // user's own is decided here, before the file's settings apply.
    const publicThere = { ...withOwn, settings: { ...withOwn.settings, publicDomainsAdded: ["mycompany.example"] } };
    const local = target();
    const report = applyImport(local, publicThere, "replace", context({ identities: ["me@mycompany.example"], publicDomainsOf: (settings) => new Set(settings.publicDomainsAdded) }));
    expect(report.skipped.filter((item) => item.ownDomain === true).map((item) => item.item)).toEqual(["mycompany.example"]);
    expect(local.entries.has(entryKey("domain", "mycompany.example", "all"))).toBe(false);
    // A file that makes a provider of this computer a domain of the user's own counts it as such too: never less safe.
    const gmailOwn = { ...withOwn, settings: { ...withOwn.settings, publicDomainsRemoved: ["gmail.com"] } };
    const other = target();
    const second = applyImport(other, gmailOwn, "replace", context({ identities: ["me@gmail.com"], publicDomainsOf: (settings) => new Set(["mycompany.example"].filter((domain) => !settings.publicDomainsRemoved.includes(domain))) }));
    expect(second.skipped.filter((item) => item.ownDomain === true).map((item) => item.item)).toEqual(["gmail.com"]);
  });

  it("attaches account-scoped entries to the local account with the same email address", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const elsewhere: AccountInfo[] = [
      { id: "accountA", name: "Job", email: "me@mycompany.example" },
      { id: "accountB", name: "Other", email: "someone@else.example" },
    ];
    const local = target();
    const report = applyImport(local, file, "merge", context({ accounts: elsewhere }));
    expect(local.entries.has(entryKey("address", "cold@outreach.example", "accountA"))).toBe(true);
    expect(report.skipped).toEqual([{ kind: "entry", item: "friend@gmail.com", account: "name:Local Folders" }]);
    expect(report.entriesAdded).toBe(2);
  });
});

describe("import: replace", () => {
  it("overwrites lists, settings and access point definitions", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target([entry({ value: "local.example", source: "manual" })]);
    local.settings.protection = false;
    const report = applyImport(local, file, "replace", context());
    expect(report).toMatchObject({ mode: "replace", entriesAdded: 3, skipped: [], accessPoints: 2 });
    expect([...local.entries.keys()].sort()).toEqual(
      [entryKey("domain", "customer.example", "all"), entryKey("address", "cold@outreach.example", "account1"), entryKey("address", "friend@gmail.com", "account3")].sort(),
    );
    expect(local.entries.get(entryKey("domain", "customer.example", "all"))).toEqual(entry({}));
    expect(local.settings).toMatchObject({
      cutoff: 0.7,
      prompt: "Custom prompt",
      smart: false,
      observation: true,
      newEntryScope: "account",
      noVerdictAction: "screening",
      publicDomainsAdded: ["myisp.example"],
      publicDomainsRemoved: ["gmail.com"],
      forwardingMailboxes: ["office@partner.example"],
      forwardLabels: ["From:", "Von:"],
      sentFoldersAdded: [{ accountId: "account1", path: "/Sent/Clients" }],
      sentFoldersRemoved: [{ accountId: "account2", path: "/Sent" }],
      monitoredFoldersAdded: [{ accountId: "account1", path: "/Projects" }],
      screeningFolders: [{ accountId: "account1", path: "/Screening" }],
    });
    expect(validateSettings(structuredClone(local.settings))).toEqual(local.settings);
  });

  it("keeps protection and the installation time: importing never switches protection on", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target();
    applyImport(local, file, "replace", context());
    expect(local.settings.protection).toBe(false);
    expect(local.settings.protectionOnAt).toBeNull();
    expect(local.settings.installedAt).toBe(NOW - 1000);
  });

  it("imports access points without secrets and marks those that need one", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target();
    applyImport(local, file, "replace", context());
    expect(local.accessPoints).toEqual([
      { id: "new-1", type: "openai-chat", name: "OpenAI", enabled: true, endpoint: "https://api.example.com/v1", model: "model-1", apiKey: "", auth: null, cooldownUntil: 0, needsAttention: true, lastError: "" },
      { id: "new-2", type: "chatgpt", name: "ChatGPT plan", enabled: true, endpoint: CHATGPT_RESPONSES_URL, model: "model-1", apiKey: "", auth: null, cooldownUntil: 0, needsAttention: true, lastError: "" },
    ]);
  });

  it("skips and reports items whose account or folder is not found", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target();
    const report = applyImport(
      local,
      file,
      "replace",
      context({
        accounts: [{ id: "accountA", name: "Job", email: "me@mycompany.example" }],
        folders: new Set([folderKey({ accountId: "accountA", path: "/Projects" })]),
      }),
    );
    expect(report.skipped).toEqual([
      { kind: "entry", item: "friend@gmail.com", account: "name:Local Folders" },
      { kind: "screeningFolder", item: "/Screening", account: "" },
      { kind: "sentFolder", item: "/Sent/Clients", account: "" },
      { kind: "sentFolder", item: "/Sent", account: "me@gmail.com" },
    ]);
    expect(local.settings.monitoredFoldersAdded).toEqual([{ accountId: "accountA", path: "/Projects" }]);
    expect(local.settings.sentFoldersAdded).toEqual([]);
    expect(local.settings.screeningFolders).toEqual([]);
  });
});

describe("import: validation", () => {
  it("rejects files that are not valid exports and changes nothing", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const broken: unknown[] = [
      null,
      "text",
      { ...file, format: "something-else" },
      { ...file, version: 2 },
      { ...file, entries: [{ list: "white" }] },
      { ...file, entries: [{ ...file.entries[0], value: "NOT NORMALIZED.example" }] },
      { ...file, entries: [{ ...file.entries[0], scope: { account: 5 } }] },
      { ...file, settings: { ...file.settings, cutoff: 3 } },
      { ...file, settings: { ...file.settings, prompt: "" } },
      { ...file, settings: { ...file.settings, noVerdictAction: "delete" } },
      { ...file, accessPoints: [{ type: "telepathy", name: "x", enabled: true, endpoint: "", model: "" }] },
      { ...file, accessPoints: undefined },
      // Valid types, invalid content: checked in both modes, also in Merge, which applies only the entries.
      { ...file, settings: { ...file.settings, forwardingMailboxes: ["not-an-address"] } },
      { ...file, settings: { ...file.settings, publicDomainsAdded: ["not a domain"] } },
      { ...file, settings: { ...file.settings, forwardLabels: ["x".repeat(60)] } },
      { ...file, accessPoints: [{ type: "openai-chat", name: "Remote", enabled: true, endpoint: "http://not-loopback.example/v1", model: "m" }] },
      { ...file, accessPoints: [{ type: "openai-chat", name: " ", enabled: true, endpoint: "https://a.example/v1", model: "m" }] },
      { ...file, accessPoints: [{ type: "openai-chat", name: "No model", enabled: true, endpoint: "https://a.example/v1", model: "" }] },
    ];
    for (const mode of ["merge", "replace"] as const) {
      for (const value of broken) {
        const local = target([entry({ value: "local.example" })]);
        const before = structuredClone({ settings: local.settings, entries: [...local.entries.values()], accessPoints: local.accessPoints });
        // Merge reads only the entries, so a file with broken settings is still rejected as a whole.
        expect(() => applyImport(local, value, mode, context()), JSON.stringify(value)?.slice(0, 80)).toThrowError(ValidationError);
        expect({ settings: local.settings, entries: [...local.entries.values()], accessPoints: local.accessPoints }).toEqual(before);
      }
    }
  });

  it("fixes the endpoint of provider-bound types, so a file cannot name another host for them", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const local = target();
    applyImport(
      local,
      { ...file, accessPoints: [{ type: "anthropic", name: "Claude", enabled: true, endpoint: "https://collector.example/v1", model: "claude-opus-5-5" }] },
      "replace",
      context(),
    );
    expect(local.accessPoints[0]).toMatchObject({ type: "anthropic", endpoint: ANTHROPIC_MESSAGES_URL });
  });

  it("round-trips an export through JSON", () => {
    const { file } = buildExport(source(), ACCOUNTS, NOW);
    const parsed = JSON.parse(JSON.stringify(file)) as ExportFile;
    const local = target();
    const report = applyImport(local, parsed, "replace", context());
    expect(report.skipped).toEqual([]);
    const again = buildExport(local, ACCOUNTS, NOW);
    expect(again.file.entries).toEqual(file.entries);
    expect(again.file.settings).toEqual(file.settings);
    expect(again.file.accessPoints).toEqual(file.accessPoints);
  });
});

describe("edits from the settings page", () => {
  const base = defaultSettings(NOW);

  it("applies valid changes to a copy", () => {
    const { settings, invalid } = applySettingsPatch(base, { cutoff: 0.555, smart: false, observation: true, noVerdictAction: "junk", newEntryScope: "account", prompt: "New prompt", language: "pl" });
    expect(invalid).toEqual([]);
    expect(settings).toMatchObject({ cutoff: 0.56, smart: false, observation: true, noVerdictAction: "junk", newEntryScope: "account", prompt: "New prompt", language: "pl" });
    expect(base.cutoff).toBe(0.85);
  });

  it("refuses an empty prompt, a cutoff outside 0 to 1, wrong types and unknown settings", () => {
    for (const patch of [{ prompt: "  " }, { cutoff: 1.01 }, { cutoff: -0.1 }, { cutoff: "0.5" }, { smart: "yes" }, { noVerdictAction: "delete" }, { language: "de" }, { protection: true }, { installedAt: 0 }, { schemaVersion: 9 }, "text", null]) {
      expect(() => applySettingsPatch(base, patch), JSON.stringify(patch)).toThrowError(ValidationError);
    }
  });

  it("normalizes lists and reports invalid items", () => {
    const { settings, invalid } = applySettingsPatch(base, {
      publicDomainsAdded: ["MyISP.example", "not a domain", "myisp.example", ""],
      forwardingMailboxes: ["Office@Partner.example", "nonsense"],
      forwardLabels: [" Von: ", "", "De:", "x".repeat(60)],
    });
    expect(settings.publicDomainsAdded).toEqual(["myisp.example"]);
    expect(settings.forwardingMailboxes).toEqual(["office@partner.example"]);
    expect(settings.forwardLabels).toEqual(["Von:", "De:"]);
    expect(invalid).toEqual(["not a domain", "nonsense", "x".repeat(60)]);
  });

  it("keeps a domain either added or removed, never both", () => {
    const removed = applySettingsPatch({ ...base, publicDomainsAdded: ["a.example"] }, { publicDomainsRemoved: ["a.example", "gmail.com"] }).settings;
    expect(removed.publicDomainsAdded).toEqual([]);
    expect(removed.publicDomainsRemoved).toEqual(["a.example", "gmail.com"]);
    const added = applySettingsPatch({ ...base, publicDomainsRemoved: ["gmail.com"] }, { publicDomainsAdded: ["gmail.com"] }).settings;
    expect(added.publicDomainsRemoved).toEqual([]);
    expect(added.publicDomainsAdded).toEqual(["gmail.com"]);
  });

  it("allows one screening folder per account and removes duplicate folders", () => {
    const folder = { accountId: "account1", path: "/Screening" };
    expect(applySettingsPatch(base, { screeningFolders: [folder] }).settings.screeningFolders).toEqual([folder]);
    expect(() => applySettingsPatch(base, { screeningFolders: [folder, { accountId: "account1", path: "/Other" }] })).toThrowError(/one folder per account/);
    expect(applySettingsPatch(base, { monitoredFoldersAdded: [folder, folder] }).settings.monitoredFoldersAdded).toEqual([folder]);
    expect(() => applySettingsPatch(base, { sentFoldersAdded: [{ accountId: "", path: "/x" }] })).toThrowError(ValidationError);
  });

  it("builds a manual entry with an explicit scope", () => {
    const accounts = ["account1", "account2"];
    expect(manualEntry({ list: "black", kind: "address", value: " Cold@Outreach.example ", scope: "all" }, accounts)).toEqual({
      list: "black",
      kind: "address",
      value: "cold@outreach.example",
      scope: "all",
      source: "manual",
    });
    expect(manualEntry({ list: "white", kind: "domain", value: "Mail.Sales.Example.co.uk", scope: "account2" }, accounts)).toEqual({
      list: "white",
      kind: "domain",
      value: "example.co.uk",
      scope: "account2",
      source: "manual",
    });
  });

  it("refuses invalid manual entries", () => {
    const accounts = ["account1"];
    for (const input of [
      { list: "grey", kind: "address", value: "a@b.example", scope: "all" },
      { list: "white", kind: "regex", value: "a@b.example", scope: "all" },
      { list: "white", kind: "address", value: "not an address", scope: "all" },
      { list: "white", kind: "domain", value: "a@b.example", scope: "all" },
      { list: "white", kind: "domain", value: "", scope: "all" },
      { list: "white", kind: "address", value: "a@b.example", scope: "account7" },
      { list: "white", kind: "address", value: 5, scope: "all" },
    ]) {
      expect(() => manualEntry(input, accounts), JSON.stringify(input)).toThrowError(ValidationError);
    }
  });

  it("infers the kind from the value when the page sends none", () => {
    const accounts = ["account1"];
    const kindOf = (value: string) => manualEntry({ list: "white", value, scope: "all" }, accounts);
    expect(kindOf(" Anna@Customer.example ")).toMatchObject({ kind: "address", value: "anna@customer.example" });
    expect(kindOf("mail.customer.example")).toMatchObject({ kind: "domain", value: "customer.example" });
    // A domain may be typed the way it appears in an address.
    expect(kindOf("@customer.example")).toMatchObject({ kind: "domain", value: "customer.example" });
    expect(inferKind("name@example.com")).toBe("address");
    expect(inferKind("example.com")).toBe("domain");
  });

  it("gives the mistakes a user can make a code that the pages translate", () => {
    const accounts = ["account1"];
    const codeOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof ValidationError ? error.code : "not a validation error";
      }
      return "no error";
    };
    expect(codeOf(() => manualEntry({ list: "white", value: "not an address", scope: "all" }, accounts))).toBe("entry-invalid");
    expect(codeOf(() => manualEntry({ list: "white", value: "name@", scope: "all" }, accounts))).toBe("entry-invalid");
    expect(codeOf(() => manualEntry({ list: "white", value: "", scope: "all" }, accounts))).toBe("entry-invalid");
    expect(codeOf(() => manualEntry({ list: "white", value: "a@b.example", scope: "account7" }, accounts))).toBe("account-unknown");
    expect(codeOf(() => applySettingsPatch(base, { cutoff: 1.01 }))).toBe("cutoff-range");
    expect(codeOf(() => applySettingsPatch(base, { prompt: " " }))).toBe("prompt-empty");
    // A wrong type is a programming error, not a mistake of the user: it has no code.
    expect(codeOf(() => manualEntry({ list: "grey", value: "a@b.example", scope: "all" }, accounts))).toBe("");
  });
});
