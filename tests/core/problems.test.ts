import { describe, expect, it } from "vitest";
import { actsOnUnknownSenders, findProblems, folderMissing, missingFolders, protectionState, remedyFor, scanIsComplete, scanStep, unknownSenderEffects, UnresolvedForwardIndex } from "../../src/core/problems";
import type { AccountFacts, ProblemInput } from "../../src/core/problems";
import { defaultSettings } from "../../src/core/settings";
import { accessPoint } from "../helpers/harness";

const NOW = 1_000_000;

function account(id: string, partial: Partial<AccountFacts> = {}): AccountFacts {
  return { id, inboxes: [{ accountId: id, path: "/INBOX" }], hasJunk: true, ...partial };
}

function input(partial: Partial<ProblemInput> = {}): ProblemInput {
  return {
    settings: defaultSettings(NOW),
    accessPoints: [],
    accounts: [account("work")],
    scanNeeded: false,
    now: NOW,
    ...partial,
  };
}

describe("a scan that ran to its end", () => {
  const scan = { running: false, cancelled: false, errors: [] as string[] };

  it("counts as complete, also when it found nobody", () => {
    expect(scanIsComplete(scan)).toBe(true);
  });

  it("does not count before it ran, while it runs, after Cancel or after an error", () => {
    expect(scanIsComplete(null)).toBe(false);
    expect(scanIsComplete({ ...scan, running: true })).toBe(false);
    expect(scanIsComplete({ ...scan, cancelled: true })).toBe(false);
    expect(scanIsComplete({ ...scan, errors: ["Sent: could not be read"] })).toBe(false);
  });
});

describe("setup step 1, the scan of sent mail", () => {
  const scan = { running: false, cancelled: false, errors: [] as string[], scanned: 12 };

  it("is to do until a scan has run to its end, and done when one did before this session", () => {
    expect(scanStep(null, false, false)).toBe("todo");
    expect(scanStep(null, true, true)).toBe("done");
  });

  it("is not done by contacts learned in other ways: a message sent, the Sent folders watched, a trust by hand", () => {
    expect(scanStep(null, false, true)).toBe("todo");
  });

  it("is not done while a scan runs, also when the scan has learned entries already", () => {
    expect(scanStep({ ...scan, running: true }, false, true)).toBe("running");
    expect(scanStep({ ...scan, running: true }, true, true)).toBe("running");
  });

  it("is incomplete after Cancel and after a folder that could not be read", () => {
    expect(scanStep({ ...scan, cancelled: true }, true, true)).toBe("incomplete");
    expect(scanStep({ ...scan, errors: ["/Sent: could not be read"] }, true, true)).toBe("incomplete");
  });

  it("is incomplete after a scan limited by an end date, which leaves the newest sent mail unread", () => {
    // The background remembers only a scan with no end date, so the scan of this session did not complete the step.
    expect(scanStep(scan, false, true)).toBe("incomplete");
  });

  it("is done after a scan that ran to its end", () => {
    expect(scanStep(scan, true, true)).toBe("done");
  });

  it("is empty, not done, after a scan that found no sent mail at all", () => {
    expect(scanStep({ ...scan, scanned: 0 }, true, false)).toBe("empty");
    // Contacts learned from live sending are on the list, also when the Sent folders are empty.
    expect(scanStep({ ...scan, scanned: 0 }, true, true)).toBe("done");
  });
});

describe("what to do about a service that needs attention", () => {
  it("asks for a key that is missing or was rejected", () => {
    expect(remedyFor(accessPoint({ apiKey: "", lastError: "" }), true)).toBe("key-missing");
    expect(remedyFor(accessPoint({ apiKey: "sk-wrong", lastError: "HTTP 401" }), true)).toBe("key-rejected");
  });

  it("asks to save the service again when the permission to send mail was withdrawn in Thunderbird", () => {
    const withdrawn = "the permission to send mail to AI services was withdrawn in Thunderbird";
    expect(remedyFor(accessPoint({ apiKey: "sk-1", lastError: withdrawn }), true)).toBe("consent");
    expect(remedyFor(accessPoint({ type: "chatgpt", lastError: withdrawn }), true)).toBe("consent");
  });

  it("asks to check the model and the prompt of a service that scored a normal customer email as spam", () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: 0, earliestRefreshAt: 0, scopes: [] };
    expect(remedyFor(accessPoint({ apiKey: "sk-1", lastError: "a normal customer email scored above the cutoff" }), true)).toBe("all-spam");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth, lastError: "a normal customer email scored above the cutoff" }), true)).toBe("all-spam");
  });

  it("asks for the permission first when this computer has not allowed the host", () => {
    expect(remedyFor(accessPoint({ apiKey: "" }), false)).toBe("permission");
  });

  it("asks a ChatGPT plan service to sign in, or says that the plan was refused", () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: 0, earliestRefreshAt: 0, scopes: [] };
    expect(remedyFor(accessPoint({ type: "chatgpt", auth: null }), true)).toBe("sign-in");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth: { ...auth, refreshToken: "" } }), true)).toBe("sign-in");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth }), true)).toBe("plan-refused");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth }), false)).toBe("permission");
  });

  it("asks for a plain model after an answer that asked to use a tool, of every LLM type", () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: 0, earliestRefreshAt: 0, scopes: [] };
    const tool = "the answer asked to use a tool";
    expect(remedyFor(accessPoint({ type: "openai-chat", apiKey: "sk-1", lastError: tool }), true)).toBe("tool-call");
    expect(remedyFor(accessPoint({ type: "anthropic", apiKey: "sk-1", lastError: tool }), true)).toBe("tool-call");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth, lastError: tool }), true)).toBe("tool-call");
    // A host that is not allowed, or a missing sign-in, comes first: nothing is sent before it is put right.
    expect(remedyFor(accessPoint({ type: "openai-chat", lastError: tool }), false)).toBe("permission");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth: null, lastError: tool }), true)).toBe("sign-in");
  });

  it("asks to check the settings after a failure that does not depend on the message", () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: 0, earliestRefreshAt: 0, scopes: [] };
    for (const lastError of ["HTTP 400", "HTTP 404: model_not_found", "HTTP 422", "the answer is not a number from 0.00 to 1.00", "the answer is not a probability", "the answer is missing", "the answer is empty", "the answer is too long", "the answer was cut off", "the answer is incomplete", "the answer is too large"]) {
      expect(remedyFor(accessPoint({ apiKey: "sk-1", lastError }), true), lastError).toBe("edit");
    }
    for (const lastError of ["HTTP 401", "HTTP 403", "HTTP 500", "the model refused to answer"]) {
      expect(remedyFor(accessPoint({ apiKey: "sk-1", lastError }), true), lastError).toBe("key-rejected");
    }
    // The plan: an answer without a score or a known code such as a model it does not offer; a code Block Spam does not
    // know is kept as the status alone and stays a refusal of the plan.
    expect(remedyFor(accessPoint({ type: "chatgpt", auth, lastError: "the answer is not a number from 0.00 to 1.00" }), true)).toBe("edit");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth, lastError: "HTTP 400: subscription_sharing_unsupported_capability" }), true)).toBe("edit");
    expect(remedyFor(accessPoint({ type: "chatgpt", auth, lastError: "HTTP 400" }), true)).toBe("plan-refused");
  });
});

describe("problems that keep protection from working as set up", () => {
  it("finds none in a healthy setup", () => {
    expect(findProblems(input({ accessPoints: [accessPoint()] }))).toEqual([]);
    expect(findProblems(input())).toEqual([]);
  });

  it("warns once about consent given before Thunderbird asked, while a service is switched on", () => {
    expect(findProblems(input({ accessPoints: [accessPoint()], consentCarried: true }))).toEqual([{ kind: "consent-carried" }]);
    expect(findProblems(input({ accessPoints: [accessPoint(), accessPoint({ id: "b" })], consentCarried: true }))).toEqual([{ kind: "consent-carried" }]);
    // Nothing is sent on it without a service that is switched on.
    expect(findProblems(input({ accessPoints: [accessPoint({ enabled: false })], consentCarried: true }))).toEqual([]);
    expect(findProblems(input({ accessPoints: [accessPoint()], consentCarried: false }))).toEqual([]);
  });

  it("warns when an AI service is on before anyone but the user is on the white list", () => {
    expect(findProblems(input({ accessPoints: [accessPoint()], scanNeeded: true }))).toEqual([{ kind: "before-scan", acting: true, accountIds: [], sent: true, moved: null }]);
    // Without a service that is switched on, nothing would be sent, and mail without a verdict stays where it is.
    expect(findProblems(input({ scanNeeded: true }))).toEqual([]);
    expect(findProblems(input({ accessPoints: [accessPoint({ enabled: false })], scanNeeded: true }))).toEqual([]);
  });

  it("warns as well when mail without a verdict is moved before anyone was learned, with no AI service at all", () => {
    const junk = { ...defaultSettings(NOW), noVerdictAction: "junk" as const };
    const screening = { ...defaultSettings(NOW), noVerdictAction: "screening" as const, screeningFolders: [{ accountId: "work", path: "/Screening" }] };
    // The README's own use without AI: every message from people the user writes to would be moved.
    expect(findProblems(input({ settings: junk, scanNeeded: true }))).toEqual([{ kind: "before-scan", acting: true, accountIds: [], sent: false, moved: "junk" }]);
    expect(findProblems(input({ settings: screening, scanNeeded: true }))).toEqual([{ kind: "before-scan", acting: true, accountIds: [], sent: false, moved: "screening" }]);
    expect(findProblems(input({ settings: junk, accessPoints: [accessPoint({ enabled: false })], scanNeeded: true }))).toEqual([{ kind: "before-scan", acting: true, accountIds: [], sent: false, moved: "junk" }]);
    // One cause is one problem, also when a service is on and all of them can fail: it names both things that happen.
    expect(findProblems(input({ settings: junk, accessPoints: [accessPoint()], scanNeeded: true }))).toEqual([{ kind: "before-scan", acting: true, accountIds: [], sent: true, moved: "junk" }]);
    // Once the sent mail is scanned, the choice is no problem.
    expect(findProblems(input({ settings: junk }))).toEqual([]);
    expect(findProblems(input({ settings: screening }))).toEqual([]);
  });

  it("knows what acts on unknown senders: a service that is switched on, and a choice that moves mail without a verdict", () => {
    const settings = defaultSettings(NOW);
    expect(unknownSenderEffects(settings, [])).toEqual({ sent: false, moved: null });
    expect(unknownSenderEffects(settings, [accessPoint({ enabled: false })])).toEqual({ sent: false, moved: null });
    expect(unknownSenderEffects(settings, [accessPoint({ enabled: false }), accessPoint({ id: "b" })])).toEqual({ sent: true, moved: null });
    expect(unknownSenderEffects({ noVerdictAction: "junk" }, [])).toEqual({ sent: false, moved: "junk" });
    expect(unknownSenderEffects({ noVerdictAction: "screening" }, [accessPoint()])).toEqual({ sent: true, moved: "screening" });
    expect(actsOnUnknownSenders({ sent: false, moved: null })).toBe(false);
    expect(actsOnUnknownSenders({ sent: true, moved: null })).toBe(true);
    expect(actsOnUnknownSenders({ sent: false, moved: "junk" })).toBe(true);
    expect(actsOnUnknownSenders({ sent: false, moved: "screening" })).toBe(true);
  });

  it("asks nothing of an account whose protection is switched off", () => {
    const accounts = [account("work", { hasJunk: false }), account("home", { hasJunk: false })];
    const settings = { ...defaultSettings(NOW), noVerdictAction: "screening" as const, accountSwitches: [{ accountId: "work", on: false, at: NOW }] };
    expect(findProblems(input({ accounts, settings }))).toEqual([
      { kind: "no-junk", accountIds: ["home"] },
      { kind: "no-screening", accountIds: ["home"] },
    ]);
  });

  it("names every monitored account without a Junk folder, as one problem", () => {
    const accounts = [account("work", { hasJunk: false }), account("home"), account("feeds", { inboxes: [], hasJunk: false })];
    // An account without an Inbox and without added folders is not monitored at all.
    expect(findProblems(input({ accounts }))).toEqual([{ kind: "no-junk", accountIds: ["work"] }]);
    const settings = { ...defaultSettings(NOW), monitoredFoldersAdded: [{ accountId: "feeds", path: "/News" }] };
    // One cause is one problem, however many accounts share it.
    expect(findProblems(input({ accounts, settings }))).toEqual([{ kind: "no-junk", accountIds: ["work", "feeds"] }]);
  });

  it("names every service that is switched on and needs the user, with what to do about it", () => {
    const accessPoints = [
      accessPoint({ id: "a", needsAttention: true, lastError: "HTTP 401" }),
      accessPoint({ id: "b" }),
      accessPoint({ id: "c", needsAttention: true, enabled: false }),
    ];
    expect(findProblems(input({ accessPoints }))).toEqual([{ kind: "attention", remedy: "key-rejected", accessPointIds: ["a"] }]);
  });

  it("puts services with the same cause and remedy into one problem, and keeps different remedies apart", () => {
    const accessPoints = [
      accessPoint({ id: "a", needsAttention: true, lastError: "HTTP 401" }),
      accessPoint({ id: "b", needsAttention: true, apiKey: "", lastError: "" }),
      accessPoint({ id: "c", needsAttention: true, lastError: "HTTP 403" }),
      accessPoint({ id: "d", needsAttention: true, lastError: "HTTP 401" }),
    ];
    expect(findProblems(input({ accessPoints }))).toEqual([
      { kind: "attention", remedy: "key-rejected", accessPointIds: ["a", "c", "d"] },
      { kind: "attention", remedy: "key-missing", accessPointIds: ["b"] },
    ]);
    // A host this computer has not allowed needs the permission first, whatever else is wrong with the service.
    expect(findProblems(input({ accessPoints, hostGranted: (point) => point.id !== "d" }))).toEqual([
      { kind: "attention", remedy: "key-rejected", accessPointIds: ["a", "c"] },
      { kind: "attention", remedy: "key-missing", accessPointIds: ["b"] },
      { kind: "attention", remedy: "permission", accessPointIds: ["d"] },
    ]);
  });

  it("says that no service is working only when waiting can change that", () => {
    const paused = accessPoint({ id: "a", cooldownUntil: NOW + 180_000 });
    const rejected = accessPoint({ id: "b", needsAttention: true, lastError: "HTTP 401" });
    const attention = { kind: "attention", remedy: "key-rejected", accessPointIds: ["b"] };
    // One paused, one working: the next service takes over.
    expect(findProblems(input({ accessPoints: [paused, accessPoint({ id: "c" })] }))).toEqual([]);
    // All paused or waiting for the user.
    expect(findProblems(input({ accessPoints: [paused, rejected] }))).toEqual([attention, { kind: "ai-down" }]);
    // Only services that need the user: their own warnings say all there is to say.
    expect(findProblems(input({ accessPoints: [rejected] }))).toEqual([attention]);
    // The pause is over, or so soon that the mail waits for it.
    expect(findProblems(input({ accessPoints: [paused], now: NOW + 180_000 }))).toEqual([]);
    expect(findProblems(input({ accessPoints: [paused, rejected], now: NOW + 60_000 }))).toEqual([attention]);
  });

  it("names monitored accounts without a screening folder when mail without a verdict goes there", () => {
    const accounts = [account("work"), account("home"), account("club")];
    const screening = { ...defaultSettings(NOW), noVerdictAction: "screening" as const, screeningFolders: [{ accountId: "work", path: "/Screening" }] };
    expect(findProblems(input({ accounts, settings: screening }))).toEqual([{ kind: "no-screening", accountIds: ["home", "club"] }]);
    // With another setting for such mail, a missing screening folder does not matter.
    expect(findProblems(input({ accounts, settings: { ...screening, noVerdictAction: "leave" } }))).toEqual([]);
  });

  it("lists the problems in the order the settings page shows them", () => {
    const settings = { ...defaultSettings(NOW), noVerdictAction: "screening" as const };
    const problems = findProblems(
      input({
        settings,
        accounts: [account("work", { hasJunk: false })],
        accessPoints: [accessPoint({ id: "a", needsAttention: true }), accessPoint({ id: "b", cooldownUntil: NOW + 600_000 })],
        scanNeeded: true,
      }),
    );
    expect(problems.map((problem) => problem.kind)).toEqual(["before-scan", "no-junk", "attention", "ai-down", "no-screening"]);
  });
});

describe("folders that are gone or could not be read", () => {
  const at = (path: string, accountId = "work") => ({ accountId, path });
  const known = (...paths: string[]) => account("work", { folders: ["/INBOX", ...paths].map((path) => ({ path })) });
  const on = { ...defaultSettings(NOW), protection: true };

  it("says that a folder is gone only when the folders of its account are known", () => {
    expect(folderMissing(known("/Clients"), at("/Clients"))).toBe(false);
    expect(folderMissing(known(), at("/Clients"))).toBe(true);
    expect(folderMissing(account("work"), at("/Clients"))).toBe(false);
    expect(folderMissing(account("work", { folders: null }), at("/Clients"))).toBe(false);
    expect(folderMissing(account("work", { folders: [], foldersUnread: true }), at("/Clients"))).toBe(false);
  });

  it("names a chosen folder that is gone where that changes something", () => {
    const settings = { ...on, monitoredFoldersAdded: [at("/Clients"), at("/INBOX")], sentFoldersAdded: [at("/Old"), at("/Copies")], screeningFolders: [at("/Screening")] };
    const accounts = [known("/Copies")];
    const clients = { ...at("/Clients"), list: "monitored" };
    const old = { ...at("/Old"), list: "sent" };
    expect(missingFolders(settings, accounts)).toEqual([clients, old]);
    expect(findProblems(input({ settings, accounts }))).toEqual([{ kind: "folder-missing", folders: [clients, old] }]);
    // The screening folder is missed while mail is to go there.
    expect(missingFolders({ ...settings, noVerdictAction: "screening" }, accounts)).toContainEqual({ ...at("/Screening"), list: "screening" });
    // An account without protection misses only the folder its contacts come from; a Sent folder taken off again is not missed.
    const off = { ...settings, noVerdictAction: "screening" as const, accountSwitches: [{ accountId: "work", on: false, at: 1 }] };
    expect(missingFolders(off, accounts)).toEqual([old]);
    expect(missingFolders({ ...off, sentFoldersRemoved: [at("/Old")] }, accounts)).toEqual([]);
    // A folder of an account that is gone belongs to no account there is.
    expect(missingFolders({ ...on, monitoredFoldersAdded: [at("/Clients", "gone")] }, accounts)).toEqual([]);
  });

  it("names a folder the last check could not read while it is still one to read", () => {
    const inbox = { ...at("/INBOX"), list: "monitored" as const, last: 5 };
    const sentUnread = { ...at("/Sent"), list: "sent" as const, last: null };
    const unreadFolders = [inbox, sentUnread];
    const problems = (partial: Partial<ProblemInput>) => findProblems(input({ settings: on, accounts: [known("/Sent")], unreadFolders, ...partial }));
    expect(problems({})).toEqual([{ kind: "folder-unread", folders: unreadFolders }]);
    // Nothing is checked while protection is off; the Sent folders are read all the same.
    expect(problems({ settings: { ...on, protection: false } })).toEqual([{ kind: "folder-unread", folders: [sentUnread] }]);
    expect(problems({ settings: { ...on, accountSwitches: [{ accountId: "work", on: false, at: 1 }], sentFoldersRemoved: [at("/Sent")] } })).toEqual([]);
    // One that is gone is not one that could not be read, and an account that is gone has none.
    expect(problems({ accounts: [known()] })).toEqual([{ kind: "folder-unread", folders: [inbox] }]);
    expect(problems({ accounts: [account("other")] })).toEqual([]);
  });

  it("names exclusions of another computer that cannot be read, where they hold mail back", () => {
    const exclusionsUnread = [{ by: "AI Responder", accountId: "work" }, { by: "AI Responder", accountId: "shop" }, { by: "AI Translator", accountId: "gone" }];
    const accounts = [account("work"), account("shop")];
    const problems = (partial: Partial<ProblemInput>) => findProblems(input({ settings: on, accounts, exclusionsUnread, ...partial }));
    expect(problems({ accessPoints: [accessPoint()] })).toEqual([{ kind: "exclusions-unread", items: exclusionsUnread.slice(0, 2) }]);
    expect(problems({ settings: { ...on, noVerdictAction: "junk" } })).toEqual([{ kind: "exclusions-unread", items: exclusionsUnread.slice(0, 2) }]);
    expect(problems({ accessPoints: [accessPoint()], settings: { ...on, accountSwitches: [{ accountId: "shop", on: false, at: 1 }] } })).toEqual([{ kind: "exclusions-unread", items: exclusionsUnread.slice(0, 1) }]);
    // Nothing acts on unknown senders: nothing is held back.
    expect(problems({})).toEqual([]);
  });
});

describe("the state of protection", () => {
  const facts = { invalid: false, accounts: 1, protection: false, observation: false, problems: 0, waiting: false };

  it("is off after installation and on once protection is switched on", () => {
    expect(protectionState(facts)).toBe("off");
    expect(protectionState({ ...facts, protection: true })).toBe("on");
  });

  it("shows one state at a time, the most important first", () => {
    const everything = { invalid: true, accounts: 0, protection: true, observation: true, problems: 2, waiting: true };
    expect(protectionState(everything)).toBe("invalid");
    expect(protectionState({ ...everything, invalid: false })).toBe("no-account");
    expect(protectionState({ ...everything, invalid: false, accounts: 2 })).toBe("problems");
    expect(protectionState({ ...everything, invalid: false, accounts: 2, problems: 0 })).toBe("observing");
    expect(protectionState({ ...everything, invalid: false, accounts: 2, problems: 0, observation: false })).toBe("on");
  });

  it("says that protection waits for the scan only while it is off", () => {
    expect(protectionState({ ...facts, waiting: true })).toBe("waiting");
    expect(protectionState({ ...facts, waiting: true, protection: true })).toBe("on");
  });

  it("counts problems only while protection is on, and observation only then", () => {
    expect(protectionState({ ...facts, problems: 3 })).toBe("off");
    expect(protectionState({ ...facts, observation: true })).toBe("off");
  });
});

describe("forwarded mail sent without its original sender", () => {
  const forwarding = { ...defaultSettings(NOW), forwardingMailboxes: ["office@partner.example", "desk@partner.example"] };
  const entry = (partial: Partial<{ time: number; sender: string; via: string; test: boolean; sentTo: string[] }>) => ({
    time: NOW,
    sender: "",
    via: "office@partner.example",
    test: false,
    sentTo: ["OpenAI"],
    ...partial,
  });

  it("is remembered from the decisions of the log that went to a service, per forwarding mailbox", () => {
    const index = new UnresolvedForwardIndex();
    index.add(entry({}));
    index.add(entry({ time: NOW + 1 }));
    index.add(entry({ via: "desk@partner.example" }));
    // Not counted: a test, a forward whose sender was found, mail that went nowhere, direct mail.
    index.add(entry({ test: true }));
    index.add(entry({ sender: "client@customer.example" }));
    index.add(entry({ sentTo: [] }));
    index.add(entry({ via: "" }));
    expect(index.since(NOW - 1)).toEqual([
      { forwarder: "office@partner.example", count: 2 },
      { forwarder: "desk@partner.example", count: 1 },
    ]);
    // Only what was decided after the moment counts.
    expect(index.since(NOW)).toEqual([{ forwarder: "office@partner.example", count: 1 }]);
    index.clear();
    expect(index.since(0)).toEqual([]);
  });

  it("is one warning for every mailbox, only while such mail is still sent and for mailboxes that are still forwarding mailboxes", () => {
    const unresolvedForwards = [
      { forwarder: "office@partner.example", count: 2 },
      { forwarder: "desk@partner.example", count: 1 },
      { forwarder: "gone@partner.example", count: 4 },
    ];
    expect(findProblems(input({ settings: forwarding, unresolvedForwards }))).toEqual([
      { kind: "forward-unresolved", count: 3, forwarders: ["office@partner.example", "desk@partner.example"] },
    ]);
    // The choice never to send such mail ends it, and so does no such mail.
    expect(findProblems(input({ settings: { ...forwarding, forwardUnresolved: "never" }, unresolvedForwards }))).toEqual([]);
    expect(findProblems(input({ settings: forwarding, unresolvedForwards: [] }))).toEqual([]);
    expect(findProblems(input({ settings: forwarding }))).toEqual([]);
  });
});
