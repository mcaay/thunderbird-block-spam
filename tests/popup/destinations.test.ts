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

const cloud = (name: string) => ({ name, local: false });
const here = (name: string) => ({ name, local: true });

describe("the question before the AI test of selected messages", () => {
  it("names the services the mail goes to, in the order they are tried", async () => {
    const { confirmText } = await texts();
    expect(confirmText(2, 0, [cloud("OpenAI")])).toBe("popupScoreConfirm(2, OpenAI)");
    expect(confirmText(2, 0, [cloud("OpenAI"), cloud("Claude")])).toBe("popupScoreConfirm(2, popupScoreTo(OpenAI, Claude))");
    // What does not fit one short line is counted.
    expect(confirmText(1, 0, [cloud("A"), cloud("B"), cloud("C"), cloud("D"), cloud("E")])).toBe("popupScoreConfirm(1, popupScoreToMore(A, B, C, 2))");
    // The last word of a message is tied to the one before it with a no-break space.
    expect(confirmText(1, 0, [cloud("A very long name of a service at a provider"), cloud("Second")]).replace(/\u00a0/g, " ")).toBe(
      "popupScoreConfirm(1, popupScoreToMore(A very long name of a service at a provider, 1))",
    );
  });

  it("says that mail stays here only when every service runs here and its model too", async () => {
    const { confirmText } = await texts();
    expect(confirmText(3, 0, [here("Ollama")])).toBe("popupScoreConfirm(3, Ollama) popupScoreLocal_one(1)");
    expect(confirmText(3, 0, [here("Ollama"), here("LM Studio")])).toBe("popupScoreConfirm(3, popupScoreTo(Ollama, LM Studio)) popupScoreLocal_many(2)");
    // A cloud service after a local one can get the mail: nothing is said about staying here.
    expect(confirmText(3, 0, [here("Ollama"), cloud("OpenAI")])).toBe("popupScoreConfirm(3, popupScoreTo(Ollama, OpenAI))");
  });

  it("falls back to the AI services in general without the list, and counts what is not sent", async () => {
    const { confirmText } = await texts();
    expect(confirmText(4, 0, undefined)).toBe("popupScoreConfirm(4, popupScoreYourServices)");
    expect(confirmText(4, 0, [])).toBe("popupScoreConfirm(4, popupScoreYourServices)");
    expect(confirmText(4, 1, [cloud("OpenAI")])).toBe("popupScoreConfirm(4, OpenAI) popupScoreWithoutAi_one(1)");
  });
});
