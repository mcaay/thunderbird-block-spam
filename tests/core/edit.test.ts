// A page sends one change of a list as that change: it is worked into the list as it is when the background applies it.

import { describe, expect, it } from "vitest";
import { applySettingsPatch } from "../../src/core/edit";
import type { ListChange } from "../../src/core/edit";
import { defaultSettings, ValidationError } from "../../src/core/settings";

const base = defaultSettings(1_000_000);
const at = (path: string, accountId = "account1") => ({ accountId, path });
const changed = (settings: typeof base, ...changes: ListChange[]) => applySettingsPatch(settings, { changes }).settings;

describe("one change of a list", () => {
  it("leaves what another one changed since the page was drawn", () => {
    for (const list of ["sentFoldersAdded", "sentFoldersRemoved", "monitoredFoldersAdded"] as const) {
      const first = changed(base, { list, change: "add", folder: at("/Clients") });
      const second = changed(first, { list, change: "add", folder: at("/Clients", "account2") });
      expect(second[list], list).toEqual([at("/Clients"), at("/Clients", "account2")]);
      expect(changed(second, { list, change: "remove", folder: at("/Clients") })[list], list).toEqual([at("/Clients", "account2")]);
      expect(changed(second, { list, change: "add", folder: at("/Clients") })[list], list).toHaveLength(2);
    }
    for (const list of ["forwardingMailboxes", "serverDomains"] as const) {
      const [one, two] = list === "serverDomains" ? ["one.example", "two.example"] : ["a@one.example", "b@two.example"];
      const both = changed(changed(base, { list, change: "add", value: one as string }), { list, change: "add", value: two as string });
      expect(both[list], list).toEqual([one, two]);
      expect(changed(both, { list, change: "remove", value: one as string })[list], list).toEqual([two]);
    }
  });

  it("sets the screening folder of one account and no other", () => {
    const both = { ...base, screeningFolders: [at("/Screening"), at("/Screening", "account2")] };
    expect(changed(both, { list: "screeningFolders", accountId: "account1", folder: at("/Other") }).screeningFolders).toEqual([at("/Screening", "account2"), at("/Other")]);
    expect(changed(both, { list: "screeningFolders", accountId: "account1", folder: null }).screeningFolders).toEqual([at("/Screening", "account2")]);
    expect(() => changed(both, { list: "screeningFolders", accountId: "account1", folder: at("/Other", "account2") })).toThrowError(ValidationError);
  });

  it("puts a public domain on one of its two lists", () => {
    const removed = changed({ ...base, publicDomainsAdded: ["a.example", "b.example"] }, { list: "publicDomainsRemoved", change: "add", value: "a.example" });
    expect([removed.publicDomainsAdded, removed.publicDomainsRemoved]).toEqual([["b.example"], ["a.example"]]);
    const back = changed(removed, { list: "publicDomainsAdded", change: "add", value: "a.example" });
    expect([back.publicDomainsAdded, back.publicDomainsRemoved]).toEqual([["a.example", "b.example"], []]);
  });

  it("applies several in order, next to other settings, and changes nothing when one is not valid", () => {
    const moved = applySettingsPatch({ ...base, sentFoldersRemoved: [at("/Sent")] }, {
      markJunkRead: false,
      changes: [
        { list: "sentFoldersRemoved", change: "remove", folder: at("/Sent") },
        { list: "sentFoldersAdded", change: "add", folder: at("/Copies") },
      ],
    });
    expect(moved.settings).toMatchObject({ markJunkRead: false, sentFoldersRemoved: [], sentFoldersAdded: [at("/Copies")] });
    const before = structuredClone(base);
    for (const changes of [
      [{ list: "entries", change: "add", value: "x" }],
      [{ list: "serverDomains", change: "move", value: "one.example" }],
      [{ list: "sentFoldersAdded", change: "add", folder: { accountId: "", path: "/x" } }],
      [{ list: "serverDomains", change: "add" }],
      "all",
    ]) {
      expect(() => applySettingsPatch(base, { changes } as never), JSON.stringify(changes)).toThrowError(ValidationError);
    }
    // The same list as a whole too: which one counts would depend on their order.
    expect(() => applySettingsPatch(base, { serverDomains: ["one.example"], changes: [{ list: "serverDomains", change: "add", value: "two.example" }] })).toThrowError(ValidationError);
    expect(base).toEqual(before);
  });
});
