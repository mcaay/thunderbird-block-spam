import { readFileSync } from "node:fs";
import path from "node:path";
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

const account = (id: string, name: string): AccountView => ({ id, name, emails: [], folders: [], inboxes: [], sentDefaults: [], foldersUnread: false, hasJunk: true });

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

describe("the consent dialog of a service", () => {
  const settings = (changes: Partial<ReturnType<typeof defaultSettings>>): Model =>
    ({ settings: { ...defaultSettings(0), ...changes }, accounts: [account("a1", "Work")], status: {} }) as unknown as Model;
  const claude = { type: "claude-code", endpoint: "", name: "My Claude", key: false } as const;
  const anthropic = { type: "anthropic", endpoint: "", name: "", key: true } as const;
  const openai = { type: "openai-chat", endpoint: "https://api.openai.com/v1", name: "OpenAI", key: true } as const;
  const ollama = { type: "openai-chat", endpoint: "http://localhost:11434/v1", name: "Ollama", key: false } as const;
  const jev = { type: "systemone", endpoint: "https://api.typesafe.ai/v1/systemone", name: "Jev (TypeSafe)", key: true } as const;
  const decisions = { type: "openai-decisions", endpoint: "", name: "OpenAI Decisions", key: true } as const;
  const chatgpt = { type: "chatgpt", endpoint: "", name: "", key: false, signInHost: "auth.openai.com" } as const;

  async function consentOf() {
    await line();
    return (await import("../../src/options/consent")).consentOf;
  }

  it.each([
    [claude, "Claude", "Claude, api.anthropic.com", "consentLineClaude", "consentPartClaude", "consentSend(Claude)"],
    [anthropic, "Claude", "Claude, api.anthropic.com", "consentLineKey", "consentPartCost", "consentSend(Claude)"],
    [openai, "OpenAI", "OpenAI, api.openai.com", "consentLineKey", "consentPartCost", "consentSend(OpenAI)"],
    [ollama, "Ollama", "Ollama, localhost:11434", "consentLineLocal", "consentPartRoute", "consentSend(Ollama)"],
    [jev, "Jev", "Jev, api.typesafe.ai", "consentLineKey", "consentPartCost", "consentSend(Jev)"],
    [decisions, "OpenAI Decisions", "OpenAI Decisions, api.openai.com", "consentLineKey", "consentPartCost", "consentSend(OpenAI Decisions)"],
    [chatgpt, "ChatGPT", "ChatGPT, api.openai.com", "consentLineChatgpt", "consentPartChatgpt", "chatgptContinue"],
  ])("says for $type what goes where, one sentence that matters, and the rest in four sections", async (service, name, where, sentence, last, confirm) => {
    const consent = (await consentOf())(service, settings({}));
    expect(consent.title).toBe(`consentTitle(${name})`);
    expect(consent.intro).toEqual([`consentIntro(popupScoreDestination(${where}))`, sentence]);
    expect(consent.parts.map((part) => part.title)).toEqual(["consentPartSent", "consentPartStays", "consentPartLists", last]);
    expect(consent.parts.every((part) => part.points.length > 0)).toBe(true);
    expect(consent.confirmLabel).toBe(confirm);
  });

  it("names the exact address, and what is added on the way, in the last section", async () => {
    const of = await consentOf();
    const last = (service: Parameters<typeof of>[0]): string[] => of(service, settings({})).parts[3]?.points ?? [];
    expect(last(openai)[0]).toBe("consentRoute(https://api.openai.com/v1/chat/completions)");
    expect(last(jev)[0]).toBe("consentRoute(https://api.typesafe.ai/v1/systemone)");
    expect(last(ollama)[0]).toBe("consentRouteLocal(http://localhost:11434/v1/chat/completions)");
    expect(last(claude).slice(0, 3)).toEqual(["consentClaudeWay(https://api.anthropic.com)", "claudeConsentMore", "consentClaudeLimit"]);
    expect(last(chatgpt)).toEqual(
      expect.arrayContaining(["consentRoute(https://api.openai.com/v1/responses)", "chatgptConsentManage(auth.openai.com, signInOpenBrowser)", "chatgptSignInHints"]),
    );
    // A chat model reads the text of the mail: what to connect is said for those alone.
    expect([claude, anthropic, openai, ollama, jev, decisions, chatgpt].map((service) => last(service).includes("plainModelHint"))).toEqual([false, true, true, true, false, false, true]);
    // Another service may get the mail when this one fails, whatever this one is.
    expect([claude, anthropic, openai, ollama, jev, decisions, chatgpt].every((service) => last(service).includes("consentNext"))).toBe(true);
  });

  it.each([
    ["en", "another available service", "cut off"],
    ["pl", "inna dostępna usługa", "ucięta"],
  ])("does not promise the next service every message: one may be unavailable, and a cut-off answer ends the attempt (%s)", (locale, another, cutOff) => {
    const messages = JSON.parse(readFileSync(path.resolve(import.meta.dirname, `../../src/_locales/${locale}/messages.json`), "utf8")) as Record<string, { message: string }>;
    expect(messages.consentNext?.message).toContain(another);
    expect(messages.consentNext?.message).toContain(cutOff);
  });

  it("puts replies and forwards where the switches put them", async () => {
    const of = await consentOf();
    const points = (changes: Parameters<typeof settings>[0]): string[][] => of(claude, settings(changes)).parts.map((part) => part.points);
    const [sent, stays, lists] = points({});
    expect(stays).toContain("consentRepliesOn");
    expect(sent?.some((point) => point.startsWith("consentReplies"))).toBe(false);
    expect(lists).toEqual(["consentTest", "consentFailed", "consentForwardsAny"]);
    const off = points({ neverSendReplies: false, forwardingMailboxes: ["team@company.example"] });
    expect(off[0]).toContain("consentRepliesOff(neverSendRepliesLabel)");
    expect(off[1]?.some((point) => point.startsWith("consentReplies"))).toBe(false);
    expect(off[2]?.[2]).toMatch(/^consentForwards\(team@company\.example, /);
    const never = points({ forwardingMailboxes: ["team@company.example"], forwardUnresolved: "never" });
    expect(never[1]).toContain("consentForwardsNever(team@company.example)");
    expect(never[2]).toEqual(["consentTest", "consentFailed"]);
  });

  it("says before the models of a new service are loaded that mail goes there only once it is saved", async () => {
    const of = await consentOf();
    const load = of({ ...openai, name: "" }, settings({}), true);
    expect(load.title).toBe("consentTitle(api.openai.com)");
    expect(load.intro).toEqual(["consentIntro(api.openai.com)", "consentLineLoad"]);
    expect(load.confirmLabel).toBe("consentAgreeLoad");
    // A saved service can get mail as soon as its host is allowed: that is not promised for it.
    expect(of({ ...openai, saved: true }, settings({}), true).intro[1]).toBe("consentLineKey");
  });

  it("puts no long name on the button, and cuts one that would fill the title", async () => {
    const of = await consentOf();
    const long = of({ ...openai, name: "x".repeat(300) }, null);
    expect(long.confirmLabel).toBe("consentSendThis");
    expect(long.title.length).toBeLessThan(80);
  });

  it.each(["en", "pl"])("stays short before the decision in %s: the title and the intro of every service are at most 50 words", async (code) => {
    const messages = JSON.parse(readFileSync(path.resolve(import.meta.dirname, `../../src/_locales/${code}/messages.json`), "utf8")) as Record<string, { message: string }>;
    vi.resetModules();
    vi.stubGlobal("browser", {
      i18n: { getMessage: (name: string, values: string[] = []) => (messages[name]?.message ?? "").replace(/\$(\d)/g, (_match, index: string) => values[Number(index) - 1] ?? "") },
    });
    const of = (await import("../../src/options/consent")).consentOf;
    for (const service of [claude, anthropic, openai, ollama, jev, decisions, chatgpt]) {
      for (const loading of [false, true]) {
        const { title, intro } = of(service, settings({}), loading);
        expect([title, ...intro].join(" ").split(/\s+/).length, `${service.type} ${loading}`).toBeLessThanOrEqual(50);
      }
    }
  });
});
