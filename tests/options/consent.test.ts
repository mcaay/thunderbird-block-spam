import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../src/core/settings";
import type { AccountSwitch } from "../../src/core/types";
import type { AccountView, Model } from "../../src/options/model";

/** Loads the line against messages that read as their own names, with the substitutions in brackets. */
async function line() {
  vi.resetModules();
  vi.stubGlobal("browser", {
    i18n: {
      getMessage: (name: string, substitutions: string[] = []) => (name === "localeCode" ? "en" : substitutions.length === 0 ? name : `${name}(${substitutions.join(", ")})`),
    },
  });
  return (await import("../../src/options/consent")).consentAccounts;
}

/** The line about replies, loaded like the line about the accounts. */
async function repliesLine() {
  await line();
  return (await import("../../src/options/consent")).consentReplies;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const account = (id: string, name: string): AccountView => ({ id, name, emails: [], folders: [], inboxes: [], sentDefaults: [], hasJunk: true });

function model(switches: AccountSwitch[], accounts = [account("a1", "Work"), account("a2", "Home")]): Model {
  return { settings: { ...defaultSettings(0), accountSwitches: switches }, accounts } as unknown as Model;
}

describe("the accounts in the consent dialogs", () => {
  it("names the accounts whose mail can go to the service when more than one is protected, and the switch that keeps one away", async () => {
    const consentAccounts = await line();
    expect(consentAccounts(model([])).map((text) => text.replace(/ /g, " "))).toEqual(["consentAccounts_many(2, Work, Home, accountAskAi, catIncoming)"]);
    // An account that waits for the scan of its sent mail is protected once that scan has finished.
    expect(consentAccounts(model([{ accountId: "a2", on: false, at: 1, scan: "waiting" }]))).toHaveLength(1);
    // One kept away from AI services is not named, and the line says one account.
    expect(consentAccounts(model([{ accountId: "a2", on: true, at: 1, ai: false }])).map((text) => text.replace(/ /g, " "))).toEqual([
      "consentAccounts_one(1, Work, accountAskAi, catIncoming)",
    ]);
  });

  it("says nothing with one protected account, or when every one is kept away from AI services", async () => {
    const consentAccounts = await line();
    expect(consentAccounts(model([], [account("a1", "Work")]))).toEqual([]);
    expect(consentAccounts(model([{ accountId: "a2", on: false, at: 1 }]))).toEqual([]);
    expect(consentAccounts(model([{ accountId: "a1", on: true, at: 1, ai: false }, { accountId: "a2", on: true, at: 1, ai: false }]))).toEqual([]);
    expect(consentAccounts(null)).toEqual([]);
  });
});

describe("the replies in the consent dialogs", () => {
  it("say what the switches for replies do as they are: kept when found, also when not found, or sent like other mail", async () => {
    const consentReplies = await repliesLine();
    const with_ = (patch: object): Model => ({ settings: { ...defaultSettings(0), ...patch }, accounts: [] }) as unknown as Model;
    expect(consentReplies(with_({}))).toEqual(["consentRepliesOn"]);
    expect(consentReplies(with_({ keepUnfoundReplies: true }))).toEqual(["consentRepliesUnfound"]);
    expect(consentReplies(with_({ neverSendReplies: false, keepUnfoundReplies: true }))).toEqual(["consentRepliesOff(neverSendRepliesLabel)"]);
    expect(consentReplies(null)).toEqual([]);
  });
});

describe("the line about AI Translator and AI Responder", () => {
  it("is there only while one of them is installed, and names only that one", async () => {
    await line();
    const { othersDecide } = await import("../../src/options/consent");
    const with_ = (others: string[]): Model => ({ status: { others } }) as unknown as Model;
    expect(othersDecide(null)).toEqual([]);
    expect(othersDecide(with_([]))).toEqual([]);
    expect(othersDecide(with_(["AI Responder"]))).toEqual(["othersDecideOne(AI Responder)"]);
    expect(othersDecide(with_(["AI Translator", "AI Responder"]))).toEqual(["othersDecide"]);
  });
});

describe("the forwarded mail in the consent dialogs", () => {
  it("says, with forwarding mailboxes, that a forward whose original sender is not found is sent, also from a trusted sender, or that it stays here", async () => {
    await line();
    const { consentForwards } = await import("../../src/options/consent");
    const with_ = (patch: object): Model => ({ settings: { ...defaultSettings(0), ...patch }, accounts: [] }) as unknown as Model;
    expect(consentForwards(with_({}))).toEqual([]);
    expect(consentForwards(null)).toEqual([]);
    const mailboxes = ["boss@company.example", "team@company.example"];
    expect(consentForwards(with_({ forwardingMailboxes: mailboxes }))).toEqual([
      "consentForwards(boss@company.example, team@company.example, forwardUnresolved_never, catAdvanced, forwardingTitle)",
    ]);
    expect(consentForwards(with_({ forwardingMailboxes: mailboxes, forwardUnresolved: "never" }))).toEqual(["consentForwardsNever(boss@company.example, team@company.example)"]);
  });
});
