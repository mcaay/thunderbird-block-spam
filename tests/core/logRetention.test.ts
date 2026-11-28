import { describe, expect, it } from "vitest";
import { applySettingsPatch } from "../../src/core/edit";
import { buildExport } from "../../src/core/exportImport";
import { LOG_CHUNK_SIZE } from "../../src/core/log";
import { defaultSettings, storedSettings } from "../../src/core/settings";
import type { LogEntry } from "../../src/core/types";
import { NOW } from "../helpers/fakes";
import { DAY, harness } from "../helpers/harness";

function decision(time: number, subject = "Subject"): LogEntry {
  return {
    time,
    accountId: "account1",
    account: "Work",
    sender: "anna@customer.example",
    via: "",
    subject,
    outcome: "trusted",
    action: "none",
    score: null,
    accessPoint: "",
    reason: "white-domain",
    detail: "customer.example [all]",
    observed: false,
    test: false,
    messageId: "msg@test",
  };
}

describe("how long decisions stay in the log", () => {
  it("keeps them for 90 days unless the user chose otherwise, also for settings stored before the choice existed", () => {
    expect(defaultSettings(NOW).logRetention).toBe(90);
    const { logRetention, ...older } = defaultSettings(NOW);
    expect(logRetention).toBe(90);
    expect(storedSettings(older)?.logRetention).toBe(90);
    expect(storedSettings({ ...older, logRetention: null })?.logRetention).toBeNull();
    expect(storedSettings({ ...older, logRetention: 7 })).toBeNull();
  });

  it("offers 30 days, 90 days, a year and until the log is cleared, and nothing else", () => {
    const base = defaultSettings(NOW);
    for (const value of [30, 90, 365, null]) {
      expect(applySettingsPatch(base, { logRetention: value as never }).settings.logRetention).toBe(value);
    }
    for (const value of [0, 7, "90", undefined]) {
      expect(() => applySettingsPatch(base, { logRetention: value as never })).toThrow("logRetention");
    }
  });

  it("drops older decisions at the end of a check: whole chunks, and the older part of the chunk that holds both", async () => {
    const h = await harness();
    const old = NOW - 100 * DAY;
    // Two full chunks of old decisions, then a chunk that starts old and ends new.
    for (let index = 0; index < 2 * LOG_CHUNK_SIZE + 10; index += 1) {
      await h.state.log(decision(old + index, `old ${index}`));
    }
    for (let index = 0; index < 5; index += 1) {
      await h.state.log(decision(NOW - DAY + index, `new ${index}`));
    }
    expect(h.log()).toHaveLength(2 * LOG_CHUNK_SIZE + 15);
    await h.engine.tick();
    expect(h.log().map((entry) => entry.subject)).toEqual(["new 0", "new 1", "new 2", "new 3", "new 4"]);
    expect(Object.keys(h.store.data).filter((key) => key.startsWith("log:"))).toEqual(["log:2"]);
    // New decisions go on from there.
    await h.state.log(decision(NOW, "next"));
    expect(h.log().map((entry) => entry.subject).at(-1)).toBe("next");
  });

  it("empties the log when every decision is older, and keeps everything until cleared when asked to", async () => {
    const h = await harness();
    await h.state.log(decision(NOW - 40 * DAY));
    h.state.settings.logRetention = null;
    await h.engine.tick();
    expect(h.log()).toHaveLength(1);
    h.state.settings.logRetention = 30;
    await h.engine.tick();
    expect(h.log()).toEqual([]);
    await h.state.log(decision(NOW, "after"));
    expect(h.log().map((entry) => entry.subject)).toEqual(["after"]);
  });

  it("is local: never exported", () => {
    const settings = { ...defaultSettings(NOW), logRetention: 30 as const };
    const exported = buildExport({ settings, entries: new Map(), accessPoints: [] }, [], NOW);
    expect(exported.file.settings).not.toHaveProperty("logRetention");
  });
});
