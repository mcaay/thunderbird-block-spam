import { describe, expect, it } from "vitest";
import {
  accountAsksAi,
  accountProtected,
  accountProtectedSince,
  chosenFolders,
  folderCandidates,
  folderFactsOf,
  mayJoin,
  newlyMonitored,
  newScreeningFolders,
  physicalFolder,
  recordFolder,
  refusedFolders,
  resolveMonitoredFolders,
  resolveProtectedFolders,
  scanResult,
  screeningFolderPaths,
  monitoredSinceAfter,
  screeningSinceAfter,
  unreadAfter,
  unscannedAccounts,
  withAccountAi,
  withAccountSwitch,
  withoutSentFolder,
} from "../../src/core/folders";
import type { FolderFacts } from "../../src/core/folders";
import { folderKey } from "../../src/core/ports";
import { defaultSettings } from "../../src/core/settings";
import type { FolderRef, Settings } from "../../src/core/types";

const NOW = 1_000_000;
const ACCOUNT = "work";

function folder(path: string, ...specialUse: string[]): FolderFacts {
  return { accountId: ACCOUNT, path, specialUse };
}

const INBOX = folder("/INBOX", "inbox");
const SENT = folder("/Sent", "sent");
const JUNK = folder("/Junk", "junk");
const TRASH = folder("/Trash", "trash");
const DRAFTS = folder("/Drafts", "drafts");
const TEMPLATES = folder("/Templates", "templates");
const OUTBOX = folder("/Outbox", "outbox");
const ARCHIVE = folder("/Archive", "archives");
const NEWSLETTERS = folder("/Newsletters");
const SENT_PHONE = folder("/Sent from phone");
const SCREENING = folder("/Screening");
const ALL = [INBOX, SENT, JUNK, TRASH, DRAFTS, TEMPLATES, OUTBOX, ARCHIVE, NEWSLETTERS, SENT_PHONE, SCREENING];

const ref = (item: FolderRef): FolderRef => ({ accountId: item.accountId, path: item.path });
const paths = (folders: readonly FolderRef[]): string[] => folders.map((item) => item.path);

function settings(partial: Partial<Settings> = {}): Settings {
  return { ...defaultSettings(NOW), ...partial };
}

function chosen(partial: Partial<Settings> = {}) {
  return chosenFolders([ref(SENT)], [ref(INBOX)], settings(partial));
}

describe("the folders a menu offers", () => {
  it("offers as a Sent folder only what can hold sent mail", () => {
    expect(paths(folderCandidates("sent", ALL, chosen()))).toEqual(["/Archive", "/Newsletters", "/Sent from phone", "/Screening"]);
  });

  it("offers for monitoring only folders that can receive new mail", () => {
    expect(paths(folderCandidates("monitored", ALL, chosen()))).toEqual(["/Archive", "/Newsletters", "/Sent from phone", "/Screening"]);
  });

  it("offers as the screening folder neither the Inbox, nor Sent, nor Junk, Trash or the Archives", () => {
    // The sweep moves mail out of a screening folder: the mail the user put away in the Archives stays there.
    expect(paths(folderCandidates("screening", ALL, chosen()))).toEqual(["/Newsletters", "/Sent from phone", "/Screening"]);
  });

  it("gives a folder one job at most: what is on one list is offered for no other", () => {
    const now = chosen({
      sentFoldersAdded: [ref(SENT_PHONE)],
      monitoredFoldersAdded: [ref(NEWSLETTERS)],
      screeningFolders: [ref(SCREENING)],
    });
    expect(paths(folderCandidates("sent", ALL, now))).toEqual(["/Archive"]);
    expect(paths(folderCandidates("monitored", ALL, now))).toEqual(["/Archive"]);
    expect(paths(folderCandidates("screening", ALL, now))).toEqual([]);
  });

  it("puts a folder that is no real folder on no list: a saved search, a unified folder, a tag or the root", () => {
    for (const kind of [{ isVirtual: true }, { isUnified: true }, { isTag: true }, { isRoot: true }]) {
      expect(physicalFolder(kind)).toBe(false);
      const view = folderFactsOf(ACCOUNT, { path: "/Clients", specialUse: [], ...kind });
      for (const list of ["sent", "monitored", "screening"] as const) {
        expect(mayJoin(list, view, chosen())).toBe(false);
      }
      // The background refuses it too, whatever the page offered.
      expect(paths(refusedFolders(settings(), settings({ screeningFolders: [ref(view)] }), [...ALL, view], [ref(SENT)], [ref(INBOX)]))).toEqual(["/Clients"]);
    }
    expect(physicalFolder({ isRoot: false, isVirtual: false, isUnified: false, isTag: false })).toBe(true);
    expect(physicalFolder({})).toBe(true);
  });

  it.each([
    ["/AI Translator", "AI Translator"],
    ["/INBOX/AI Responder", "AI Responder"],
    ["/Inbox/AI Responder", "AI Responder"],
    ["/AI Responder/2026", null],
    ["/Projects/AI Responder", null],
    ["/AI Responder old", null],
    ["/INBOX", null],
  ])("the records of another add-on are no mail: %s", (path, owner) => {
    expect(recordFolder(path)).toBe(owner);
    expect(physicalFolder({ path })).toBe(owner === null);
    expect(folderFactsOf(ACCOUNT, { path: "/Clients", specialUse: ["archives"] })).toEqual({ accountId: ACCOUNT, path: "/Clients", specialUse: ["archives"], physical: true });
  });

  it("offers a Sent folder again that the user took off the list", () => {
    const now = chosen({ sentFoldersRemoved: [ref(SENT)] });
    expect(paths(folderCandidates("sent", ALL, now))).toContain("/Sent");
    // Its role in Thunderbird still rules it out everywhere else.
    expect(paths(folderCandidates("monitored", ALL, now))).not.toContain("/Sent");
    expect(paths(folderCandidates("screening", ALL, now))).not.toContain("/Sent");
  });

  it("keeps the folders of other accounts apart", () => {
    const other: FolderFacts = { accountId: "home", path: "/Newsletters", specialUse: [] };
    const now = chosen({ monitoredFoldersAdded: [ref(NEWSLETTERS)] });
    expect(mayJoin("screening", other, now)).toBe(true);
    expect(mayJoin("screening", NEWSLETTERS, now)).toBe(false);
  });

  it("can leave nothing to offer", () => {
    expect(folderCandidates("sent", [INBOX, SENT, JUNK, TRASH], chosen())).toEqual([]);
  });
});

describe("the time a screening folder was chosen", () => {
  const work = (path: string): FolderRef => ({ accountId: "work", path });
  const home = (path: string): FolderRef => ({ accountId: "home", path });

  it("starts now for a new folder, stays for a folder kept, and goes with the folder", () => {
    const before = { screeningFolders: [work("/Screening"), home("/Later")] };
    const since = { work: 100, home: 200 };
    expect(screeningSinceAfter(since, before, { screeningFolders: [work("/Screening"), home("/Other")] }, 900)).toEqual({ work: 100, home: 900 });
    expect(screeningSinceAfter(since, before, { screeningFolders: [work("/Screening")] }, 900)).toEqual({ work: 100 });
    expect(newScreeningFolders(before, { screeningFolders: [work("/Screening"), home("/Other")] })).toEqual([home("/Other")]);
  });

  it("has no time for a folder chosen before the time was kept: it counts as 0", () => {
    const before = { screeningFolders: [work("/Screening")] };
    expect(screeningSinceAfter({}, before, before, 900)).toEqual({});
    expect(screeningSinceAfter({}, before, { screeningFolders: [work("/Screening"), home("/Later")] }, 900)).toEqual({ home: 900 });
  });
});

describe("the time a folder was added to the monitored folders", () => {
  const work = (path: string): FolderRef => ({ accountId: "work", path });

  it("starts now for a folder added or added again, stays for a folder kept, goes with the folder, and is missing for one added before it was kept", () => {
    const before = { monitoredFoldersAdded: [work("/Clients"), work("/Old")] };
    const since = { [folderKey(work("/Clients"))]: 100 };
    expect(monitoredSinceAfter(since, before, { monitoredFoldersAdded: [work("/Clients"), work("/Old"), work("/New")] }, 900)).toEqual({
      [folderKey(work("/Clients"))]: 100,
      [folderKey(work("/New"))]: 900,
    });
    // Removed, it has no time; added again, it starts anew.
    expect(monitoredSinceAfter(since, before, { monitoredFoldersAdded: [work("/Old")] }, 900)).toEqual({});
    expect(monitoredSinceAfter({}, { monitoredFoldersAdded: [work("/Old")] }, before, 950)).toEqual({ [folderKey(work("/Clients"))]: 950 });
  });
});

describe("the folders a change starts to check", () => {
  it("names the folders added to those monitored, not the Inboxes or what was monitored before", () => {
    const before = settings({ monitoredFoldersAdded: [ref(NEWSLETTERS)] });
    const after = settings({ monitoredFoldersAdded: [ref(NEWSLETTERS), ref(INBOX), ref(SENT_PHONE)] });
    expect(paths(newlyMonitored([ref(INBOX)], before, after))).toEqual(["/Sent from phone"]);
    expect(newlyMonitored([ref(INBOX)], after, before)).toEqual([]);
  });
});

describe("a change of the folder lists", () => {
  const before = settings({ sentFoldersAdded: [ref(INBOX)] });
  const check = (after: Settings, from: Settings = before): string[] => paths(refusedFolders(from, after, ALL, [ref(SENT)], [ref(INBOX)]));

  it("refuses a folder whose role rules it out", () => {
    expect(check(settings({ sentFoldersAdded: [ref(JUNK)] }), settings())).toEqual(["/Junk"]);
    expect(check(settings({ monitoredFoldersAdded: [ref(SENT)] }), settings())).toEqual(["/Sent"]);
    expect(check(settings({ screeningFolders: [ref(INBOX)] }), settings())).toEqual(["/INBOX"]);
  });

  it("refuses a folder that has another job already", () => {
    const from = settings({ monitoredFoldersAdded: [ref(NEWSLETTERS)] });
    expect(check({ ...from, screeningFolders: [ref(NEWSLETTERS)] }, from)).toEqual(["/Newsletters"]);
    expect(check({ ...from, sentFoldersAdded: [ref(NEWSLETTERS)] }, from)).toEqual(["/Newsletters"]);
  });

  it("accepts a folder that may join the list", () => {
    expect(check(settings({ sentFoldersAdded: [ref(SENT_PHONE)], monitoredFoldersAdded: [ref(NEWSLETTERS)], screeningFolders: [ref(SCREENING)] }), settings())).toEqual([]);
  });

  it("never refuses what was stored before: it stays listed until the user removes it", () => {
    // The Inbox is on the Sent list from an earlier version. Another folder is added next to it.
    expect(check({ ...before, sentFoldersAdded: [ref(INBOX), ref(SENT_PHONE)] })).toEqual([]);
    // Taking it off is always possible.
    expect(check({ ...before, sentFoldersAdded: [] })).toEqual([]);
  });

  it("judges a folder Thunderbird does not know only by the other lists", () => {
    const gone: FolderRef = { accountId: ACCOUNT, path: "/Gone" };
    expect(check(settings({ sentFoldersAdded: [gone] }), settings())).toEqual([]);
    const from = settings({ screeningFolders: [gone] });
    expect(check({ ...from, monitoredFoldersAdded: [gone] }, from)).toEqual(["/Gone"]);
  });
});

describe("the screening folder Block Spam creates", () => {
  it("is at the top of the account, or inside its Inbox", () => {
    expect(screeningFolderPaths("Screening", [ref(INBOX), { accountId: "home", path: "/Inbox" }], ACCOUNT)).toEqual(["/Screening", "/INBOX/Screening"]);
  });
});

describe("protection per account", () => {
  it("protects every account until the user switches one off", () => {
    expect(accountProtected(settings(), ACCOUNT)).toBe(true);
    const off = settings({ accountSwitches: withAccountSwitch([], ACCOUNT, false, 5) });
    expect(accountProtected(off, ACCOUNT)).toBe(false);
    expect(accountProtected(off, "home")).toBe(true);
    // The mail of an account that is switched off is not handled. The list the user edits still holds its folders.
    const inboxes = [ref(INBOX), { accountId: "home", path: "/Inbox" }];
    expect(resolveProtectedFolders(inboxes, off)).toEqual([{ accountId: "home", path: "/Inbox" }]);
    expect(resolveMonitoredFolders(inboxes, off)).toEqual(inboxes);
  });

  it("remembers when an account was switched on again, with one entry per account", () => {
    const off = withAccountSwitch([], ACCOUNT, false, 5);
    const on = withAccountSwitch(off, ACCOUNT, true, 9);
    expect(on).toEqual([{ accountId: ACCOUNT, on: true, at: 9 }]);
    expect(accountProtectedSince({ accountSwitches: off }, ACCOUNT)).toBe(0);
    expect(accountProtectedSince({ accountSwitches: on }, ACCOUNT)).toBe(9);
    expect(accountProtectedSince({ accountSwitches: on }, "home")).toBe(0);
  });

  it("asks AI services about every account until the user keeps one away, whatever its protection does", () => {
    expect(accountAsksAi(settings(), ACCOUNT)).toBe(true);
    // Kept away without a switch of protection: it stays protected since protection is.
    const away = withAccountAi([], ACCOUNT, false);
    expect(away).toEqual([{ accountId: ACCOUNT, on: true, at: 0, ai: false }]);
    expect(accountAsksAi({ accountSwitches: away }, ACCOUNT)).toBe(false);
    expect(accountProtectedSince({ accountSwitches: away }, ACCOUNT)).toBe(0);
    // Protection switched off and on again, or waiting for a scan, keeps the choice.
    const off = withAccountSwitch(away, ACCOUNT, false, 5, "waiting", 3);
    expect(off).toEqual([{ accountId: ACCOUNT, on: false, at: 5, scan: "waiting", since: 3, ai: false }]);
    expect(accountAsksAi({ accountSwitches: withAccountSwitch(off, ACCOUNT, true, 9) }, ACCOUNT)).toBe(false);
    // Asked again: the switch of protection stays as it was.
    expect(withAccountAi(off, ACCOUNT, true)).toEqual([{ accountId: ACCOUNT, on: false, at: 5, scan: "waiting", since: 3 }]);
  });
});

describe("the folders a check could not read", () => {
  const at = (path: string) => ({ accountId: "a1", path });

  it("are replaced list by list, and keep the time they were last read", () => {
    const first = unreadAfter([], "monitored", [at("/INBOX")], () => 7);
    expect(first).toEqual([{ ...at("/INBOX"), list: "monitored", last: 7 }]);
    const both = unreadAfter(first, "sent", [at("/Sent"), at("/Sent")], () => null);
    expect(both).toEqual([...first, { ...at("/Sent"), list: "sent", last: null }]);
    // Still not read: the time stays, also when it is not known.
    expect(unreadAfter(unreadAfter(both, "monitored", [at("/INBOX"), at("/Clients")], () => 99), "sent", [at("/Sent")], () => 99)).toEqual([
      ...first,
      { ...at("/Clients"), list: "monitored", last: 99 },
      { ...at("/Sent"), list: "sent", last: null },
    ]);
    // Read again: not named any more.
    expect(unreadAfter(both, "monitored", [], () => 99)).toEqual([both[1]]);
  });
});

describe("what a complete scan read", () => {
  const reads = [
    { accountId: "a1", folders: ["/Sent", "/Sent/Clients"] },
    { accountId: "a2", folders: ["/Sent"] },
    { accountId: "a3", folders: [] },
  ];
  it("takes each Sent folder by itself, and keeps what an earlier scan read", () => {
    const gave = new Set(["a1 /Sent"]);
    const result = scanResult(reads, (folder) => gave.has(`${folder.accountId} ${folder.path}`), []);
    // /Sent/Clients gave nothing: a1 is recorded with /Sent, and is not whole; a2 gave nothing at all and is not recorded.
    expect(result.read).toEqual([{ accountId: "a1", folders: ["/Sent"] }, { accountId: "a3", folders: [] }]);
    expect(result.whole).toEqual(["a3"]);
    expect(result.missing).toEqual([{ accountId: "a1", path: "/Sent/Clients" }, { accountId: "a2", path: "/Sent" }]);
    // A folder an earlier complete scan read stays read.
    const again = scanResult(reads, (folder) => gave.has(`${folder.accountId} ${folder.path}`), [{ accountId: "a1", folders: ["/Sent/Clients"] }]);
    expect(again.read[0]).toEqual({ accountId: "a1", folders: ["/Sent", "/Sent/Clients"] });
    expect(again.whole).toEqual(["a1", "a3"]);
    expect(again.missing).toEqual([{ accountId: "a2", path: "/Sent" }]);
  });

  it("records an account with an Inbox and no Sent folder as read, but never as whole: a scan reads nothing of it", () => {
    const sent = [
      { accountId: "a1", path: "/Sent" },
      { accountId: "a1", path: "/Sent/Clients" },
      { accountId: "a2", path: "/Sent" },
    ];
    // a3 has an Inbox and no Sent folder; a4 (a feed, say) has neither and is read as before.
    const inboxes = [{ accountId: "a1", path: "/INBOX" }, { accountId: "a3", path: "/INBOX" }];
    const noSent = withoutSentFolder(["a1", "a2", "a3", "a4"], sent, inboxes);
    expect(noSent).toEqual(["a3"]);
    const gave = new Set(["a1 /Sent", "a1 /Sent/Clients", "a2 /Sent"]);
    const result = scanResult([...reads, { accountId: "a4", folders: [] }], (folder) => gave.has(`${folder.accountId} ${folder.path}`), [], noSent);
    // Recorded, so that a complete scan counts, but not whole: its switch is not turned on by the scan.
    expect(result.read.map((item) => item.accountId)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(result.whole).toEqual(["a1", "a2", "a4"]);
    // Once recorded it stays protected like the others: the scan only says that nobody is learned from it.
    expect(unscannedAccounts(["a1", "a2", "a3", "a4"], sent, result.read)).toEqual([]);
    // What an earlier complete scan read of a Sent folder it had stays read, also while Thunderbird gives no Sent folder.
    const earlier = [{ accountId: "a3", folders: ["/Sent"] }];
    const again = scanResult([{ accountId: "a3", folders: [] }], () => false, earlier, noSent);
    expect(again).toEqual({ read: [], whole: [], missing: [] });
    expect(unscannedAccounts(["a3"], sent, earlier)).toEqual([]);
  });
});
