// What the menu for the model and the effort offers and says, and the sentences of a failed request.

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { effortDiagnostic, slowDiagnostic, timeoutDiagnostic } from "../../src/core/diagnostics";
import { accessPoint } from "../helpers/harness";

/** The modules with the real texts of a language. */
async function texts(locale: string) {
  const messages = JSON.parse(readFileSync(path.resolve(import.meta.dirname, `../../src/_locales/${locale}/messages.json`), "utf8")) as Record<string, { message: string }>;
  vi.resetModules();
  vi.stubGlobal("browser", {
    i18n: { getMessage: (name: string, values: string[] = []) => (messages[name]?.message ?? "").replace(/\$(\d)/g, (_match, index: string) => values[Number(index) - 1] ?? "") },
  });
  return { ...(await import("../../src/options/modelChoice")), ...(await import("../../src/options/diagnostic")) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const CLAUDE = { type: "anthropic", endpoint: "" } as const;
const CHATGPT = { type: "chatgpt", endpoint: "" } as const;
const OLLAMA = { type: "openai-chat", endpoint: "http://localhost:11434/v1" } as const;

describe("the menu for the model", () => {
  it("marks the recommended model and effort, and offers the default of the service only for an exact model", async () => {
    const { modelChoices, effortChoices } = await texts("en");
    for (const [service, recommended] of [[CLAUDE, "newest:sonnet"], [CHATGPT, "newest:luna"]] as const) {
      expect(modelChoices(service)?.filter((item) => item.note !== undefined).map((item) => item.value)).toEqual([recommended]);
      expect(effortChoices(service, recommended).filter((item) => item.note !== undefined).map((item) => item.value)).toEqual(["medium"]);
      expect(effortChoices(service, recommended).map((item) => item.label)).toEqual(["Low", "Medium", "High", "Extra high", "Max"]);
    }
    expect(effortChoices(CLAUDE, "claude-sonnet-5-6")[0]?.value).toBe("");
    expect(modelChoices(OLLAMA)).toBeNull();
    expect(effortChoices({ type: "openai-decisions", endpoint: "" }, "gpt-6-luna")).toEqual([]);
    // What the service itself says of the model limits the menu.
    expect(effortChoices({ type: "openai-chat", endpoint: "https://openrouter.ai/api/v1" }, "a/b", ["low", "high"]).map((item) => item.value)).toEqual(["", "low", "high"]);
  });

  it("says the effort in the row of every service whose requests carry one, chosen or not", async () => {
    const { modelText } = await texts("en");
    expect(modelText(accessPoint({ ...CLAUDE, model: "newest:sonnet" }))).toBe("Sonnet (newest), claude-sonnet-5-6, Medium");
    expect(modelText(accessPoint({ type: "claude-code", endpoint: "", model: "opus" }))).toBe("Opus (newest), Medium");
    expect(modelText(accessPoint({ ...CHATGPT, model: "newest:terra", effort: "xhigh" }))).toBe("Terra (newest), gpt-6.1-terra, Extra high");
    expect(modelText(accessPoint({ ...CLAUDE, model: "claude-haiku-5-5" }))).toBe("claude-haiku-5-5");
    expect(modelText(accessPoint({ ...OLLAMA, model: "qwen3:8b", effort: "none" }))).toBe("qwen3:8b, Effort: None");
  });
});

describe("a failed request in words", () => {
  it.each([
    ["en", "Wait for an answer"],
    ["pl", "Czekaj na odpowiedź"],
  ])("says after how many seconds a service was given up, and where that time is raised (%s)", async (locale, field) => {
    const { diagnosticSentence, attemptsLines } = await texts(locale);
    const plain = (text: string): string => text.replaceAll("\u00a0", " ");
    const said = diagnosticSentence(slowDiagnostic(15));
    expect(said).toContain("15");
    // The name of the field, as it stands on the page.
    expect(plain(said)).toContain(field);
    expect(attemptsLines(`Claude: ${slowDiagnostic(15)}; OpenAI: HTTP 500`)).toHaveLength(2);
    expect(attemptsLines(`Claude: ${slowDiagnostic(15)}`)[0]).toContain(said);
    // The time of a list of models or a sign-in is not the user's to change.
    expect(diagnosticSentence(timeoutDiagnostic(30))).toContain("30");
    expect(plain(diagnosticSentence(timeoutDiagnostic(30)))).not.toContain(field);
  });

  it("names a refused effort as the menu names it", async () => {
    const { diagnosticSentence } = await texts("en");
    expect(diagnosticSentence(effortDiagnostic("xhigh"))).toBe("This model does not accept the effort “Extra high”. Choose a lower one or “Default”.");
  });
});
