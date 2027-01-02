import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PANES } from "../../src/options/section";

const html = readFileSync(path.resolve(import.meta.dirname, "../../src/options/options.html"), "utf8");

/** Loads the page's helpers in the given language, with a browser that notes what it was asked to open. */
async function withLocale(code: string) {
  vi.resetModules();
  const opened: string[] = [];
  vi.stubGlobal("browser", {
    i18n: { getMessage: (name: string) => (name === "localeCode" ? code : name) },
    windows: {
      openDefaultBrowser: async (url: string) => {
        opened.push(url);
      },
    },
  });
  const { supportUrl } = await import("../../src/options/support");
  const { leadOutside } = await import("../../src/options/dom");
  return { opened, supportUrl, leadOutside };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the link to the owner's page for a coffee", () => {
  it.each([
    ["pl", "https://suppi.pl/mcaay"],
    ["en", "https://ko-fi.com/mcaay"],
    // A locale file without a usable language code counts as English.
    ["", "https://ko-fi.com/mcaay"],
  ])("opens the page for the language %j in the default browser, and the settings page goes nowhere", async (code, url) => {
    const { opened, supportUrl, leadOutside } = await withLocale(code);
    const link = Object.assign(new EventTarget(), { href: "" }) as unknown as HTMLAnchorElement;
    leadOutside(link, supportUrl());
    expect(link.href).toBe(url);
    expect(opened).toEqual([]);
    const click = new Event("click", { cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(opened).toEqual([url]);
  });

  it("is the last entry of the category list, under the categories of all panes, and names no pane itself", () => {
    const entries = [...html.matchAll(/<a [^>]*class="category"[^>]*>/g)].map((match) => match[0]);
    expect(entries.slice(0, -1).map((tag) => /href="#([^"]+)"/.exec(tag)?.[1])).toEqual([...PANES]);
    expect(entries.at(-1)).toContain('id="support-link"');
    expect(entries.at(-1)).not.toContain("href");
  });

  it.each(["en", "pl"])("has an accessible name that starts with the words on the screen (%s)", (locale) => {
    const messages = JSON.parse(readFileSync(path.resolve(import.meta.dirname, `../../src/_locales/${locale}/messages.json`), "utf8")) as Record<string, { message: string }>;
    const label = messages.catSupport?.message ?? "";
    expect(label).not.toBe("");
    expect(messages.catSupportLabel?.message.startsWith(`${label} (`)).toBe(true);
  });
});
