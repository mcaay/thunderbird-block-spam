import { afterEach, describe, expect, it, vi } from "vitest";

/** Loads the texts against messages that read as their own names, with the substitutions in brackets. */
async function texts() {
  vi.resetModules();
  vi.stubGlobal("browser", {
    i18n: {
      getMessage: (name: string, substitutions: string[] = []) => (name === "localeCode" ? "en" : substitutions.length === 0 ? name : `${name}(${substitutions.join(", ")})`),
    },
  });
  return import("../../src/popup/destinations");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const cloud = (name: string, host = "api.example.com") => ({ name, local: false, host });
const here = (name: string) => ({ name, local: true, host: "localhost:11434" });

describe("the question before the AI test of selected messages", () => {
  it("names every service the mail can go to, in the order they are tried, each with its host", async () => {
    const { confirmText } = await texts();
    expect(confirmText(2, 0, [cloud("OpenAI", "api.openai.com")])).toBe("popupScoreConfirm(2, popupScoreDestination(OpenAI, api.openai.com))");
    expect(confirmText(2, 0, [cloud("OpenAI", "api.openai.com"), cloud("Claude", "api.anthropic.com")])).toBe(
      "popupScoreConfirm(2, popupScoreTo(popupScoreDestination(OpenAI, api.openai.com), popupScoreDestination(Claude, api.anthropic.com)))",
    );
    // However many there are: each of them can get the mail, so none is only counted.
    const five = confirmText(1, 0, ["A", "B", "C", "D", "E"].map((name) => cloud(name, `${name.toLowerCase()}.example`)));
    expect(five).toBe(
      `popupScoreConfirm(1, popupScoreTo(${["a", "b", "c", "d", "e"].map((host) => `popupScoreDestination(${host.toUpperCase()}, ${host}.example)`).join(", ")}))`,
    );
    // A background that names no host gives the name alone.
    expect(confirmText(1, 0, [{ name: "OpenAI", local: false, host: "" }])).toBe("popupScoreConfirm(1, OpenAI)");
  });

  it("says that mail stays here only when every service runs here and its model too", async () => {
    const { confirmText } = await texts();
    expect(confirmText(3, 0, [here("Ollama")])).toBe("popupScoreConfirm(3, popupScoreDestination(Ollama, popupScoreThisComputer)) popupScoreLocal_one(1)");
    expect(confirmText(3, 0, [here("Ollama"), here("LM Studio")])).toBe(
      "popupScoreConfirm(3, popupScoreTo(popupScoreDestination(Ollama, popupScoreThisComputer), popupScoreDestination(LM Studio, popupScoreThisComputer))) popupScoreLocal_many(2)",
    );
    // A cloud service after a local one can get the mail: nothing is said about staying here.
    expect(confirmText(3, 0, [here("Ollama"), cloud("OpenAI", "api.openai.com")])).toBe(
      "popupScoreConfirm(3, popupScoreTo(popupScoreDestination(Ollama, popupScoreThisComputer), popupScoreDestination(OpenAI, api.openai.com)))",
    );
  });

  it("falls back to the AI services in general without the list, and counts what is not sent", async () => {
    const { confirmText } = await texts();
    expect(confirmText(4, 0, undefined)).toBe("popupScoreConfirm(4, popupScoreYourServices)");
    expect(confirmText(4, 0, [])).toBe("popupScoreConfirm(4, popupScoreYourServices)");
    expect(confirmText(4, 1, [cloud("OpenAI", "api.openai.com")])).toBe("popupScoreConfirm(4, popupScoreDestination(OpenAI, api.openai.com)) popupScoreWithoutAi_one(1)");
  });

  it("says that replies to the user's own messages are not sent while the switch that keeps them is on, by its label", async () => {
    const { confirmText } = await texts();
    expect(confirmText(2, 1, [cloud("OpenAI", "api.openai.com")], true)).toBe(
      "popupScoreConfirm(2, popupScoreDestination(OpenAI, api.openai.com)) popupScoreWithoutAi_one(1) popupScoreReplies(neverSendRepliesLabel)",
    );
    expect(confirmText(2, 0, [cloud("OpenAI", "api.openai.com")], false)).toBe("popupScoreConfirm(2, popupScoreDestination(OpenAI, api.openai.com))");
  });

  it("reads the services of the background leniently, with or without their hosts", async () => {
    const { readDestinations } = await texts();
    expect(readDestinations([{ name: "OpenAI", local: false, host: "api.openai.com" }, { name: "Ollama", local: true }])).toEqual([
      { name: "OpenAI", local: false, host: "api.openai.com" },
      { name: "Ollama", local: true, host: "" },
    ]);
    expect(readDestinations([{ name: "OpenAI", local: false, host: 7 }])).toBe(undefined);
    expect(readDestinations("OpenAI")).toBe(undefined);
  });
});
