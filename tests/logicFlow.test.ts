// Checks that docs/logic-flow.html still tells what the code does, as far as this can be read off the code: the files
// and names it points to exist, and every reason, host, permission, storage key and call that changes mail is on it.
// The page is opened by people who decide whether to trust the add-on, so it must also make no connection itself.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as keys from "../src/core/keys";
import { REASON_SENT_UNREADABLE, REASON_UNCONFIRMED, REASON_UNDECIDED, REASONS } from "../src/core/reasons";

interface Box {
  id: string;
  area: string;
  label: string;
  role: string;
  where: string;
  text: string;
  hosts?: string[];
  permissions?: string[];
  keys?: string[];
  api?: string[];
  reasons?: string[];
  src: [string, string][];
}
interface Group {
  title: string;
  columns: string[][];
}
interface Flow {
  layout: { above: Group[]; belt: [string, number][]; below: Group[]; main: string[][] };
  areas: { id: string; title: string }[];
  boxes: Box[];
  version: string;
  /**
   * From, to, the word on the arrow and the kind: "uses" and "see" only refer to something, "jump" goes on without an
   * arrow, "away" takes the mail off this computer. `also`: this happens besides, the message goes on with another link.
   */
  links: [string, string, string?, (string | null)?, { also: true }?][];
}

/** The published hash of pele@1.13.0, dist/pele.global.js. */
const PELE = "sha384-vDPV1LDXGIwjU5/gMUtHbn/WAmwRmOgkQpiq+Rm4d/BPTsdfpIUpvi2xVET6z85W";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
const page = read("docs/logic-flow.html");

/** The content of the script with this id. */
function script(id: string): string {
  const open = new RegExp(`<script(?: type="[^"]+")? id="${id}">`).exec(page);
  const start = (open?.index ?? -1) + (open?.[0].length ?? 0);
  return open === null ? "" : page.slice(start, page.indexOf("</script>", start));
}

const flow = JSON.parse(script("flow")) as Flow;
const { boxes } = flow;
const links = flow.links.map(([from, to, word, kind, more]) => [from, to, word, kind ?? undefined, more?.also === true] as const);
const ids = new Set(boxes.map((box) => box.id));
/** The links that say what happens next, without what only happens besides. */
const next = links.filter(([, , , kind, also]) => kind !== "uses" && kind !== "see" && !also);

/** Every box that the arrows lead to from these, also against their direction when `back` is true. */
function reached(from: readonly string[], back: boolean): Set<string> {
  const found = new Set(from);
  for (const id of found) {
    links.filter(([start]) => start === id).forEach(([, end]) => found.add(end));
    links.filter(([, end]) => back && end === id).forEach(([start]) => found.add(start));
  }
  return found;
}
const onPage = (field: "hosts" | "permissions" | "keys" | "api" | "reasons"): string[] => [...new Set(boxes.flatMap((box) => box[field] ?? []))].sort();
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** The TypeScript of the add-on without its comments: a comment may name a page of a manual. */
const code = (readdirSync(path.join(root, "src"), { recursive: true }) as string[])
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && statSync(path.join(root, "src", file)).isFile())
  .map((file) => read(path.join("src", file)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1"))
  .join("\n");

describe("the page with the logic flow", () => {
  it("has boxes of a known kind, and arrows between boxes that exist", () => {
    expect(ids.size).toBe(boxes.length);
    const broken = [
      ...links.flatMap(([from, to]) => [from, to]).filter((id) => !ids.has(id)),
      // "_" would split the names Pele gives to the arrows.
      ...boxes.filter((box) => !/^[a-zA-Z0-9]+$/.test(box.id) || !["local", "server", "third", "click"].includes(box.where) || !["start", "question", "step", "end", "store", "jump"].includes(box.role)).map((box) => box.id),
      ...boxes.filter((box) => !flow.areas.some((area) => area.id === box.area)).map((box) => `${box.id} in ${box.area}`),
    ];
    expect(broken).toEqual([]);
    expect(new Set(links.map(([from, to]) => `${from} ${to}`)).size).toBe(links.length);
    expect(links.filter(([, , , kind]) => ![undefined, "uses", "see", "jump", "away"].includes(kind))).toEqual([]);
    // The mail leaves this computer only for the service, and from there only for a third party.
    const where = new Map(boxes.map((box) => [box.id, box.where]));
    expect(links.filter(([from, to, , kind]) => (kind === "away") !== (kind !== "uses" && kind !== "see" && (to === "service" ? from !== "samples" : from === "service" && where.get(to) === "third")))).toEqual([]);
    // Two boxes of one name could not be told apart in the details and in the search.
    expect(new Set(boxes.map((box) => box.label)).size).toBe(boxes.length);
    // A box that says where the way goes on leads to that one place.
    expect(boxes.filter((box) => box.role === "jump" && next.filter(([from]) => from === box.id).map(([, , , kind]) => kind).join() !== "jump").map((box) => box.id)).toEqual([]);
  });

  it("is one graph: no box stands alone, and each is reached from a start", () => {
    expect([...ids].filter((id) => !links.some(([from, to]) => from === id || to === id))).toEqual([]);
    expect([...ids].filter((id) => !reached(["incoming"], true).has(id))).toEqual([]);
    const starts = boxes.filter((box) => box.role === "start").map((box) => box.id);
    expect([...ids].filter((id) => !reached(starts, false).has(id))).toEqual([]);
    // What happens besides says so, and the message itself goes on from there with another link.
    expect(links.filter(([from, , word, , also]) => also && ((word ?? "") === "" || !next.some(([start]) => start === from)))).toEqual([]);
    // A question has more than one answer, and each answer says what it is.
    expect(boxes.filter((box) => box.role === "question" && (next.filter(([from]) => from === box.id).length < 2 || next.some(([from, , word]) => from === box.id && (word ?? "") === ""))).map((box) => box.id)).toEqual([]);
  });

  it("gives every area and every box one place, and a main path along arrows", () => {
    const { above, belt, below, main } = flow.layout;
    const placed = [...above, ...below].flatMap((group) => group.columns.flat());
    expect([...placed].sort()).toEqual(flow.areas.filter((area) => area.title !== "").map((area) => area.id).sort());
    const open = flow.areas.filter((area) => area.title === "").map((area) => area.id);
    expect(boxes.filter((box) => open.includes(box.area)).map((box) => box.id).sort()).toEqual(belt.map(([id]) => id).sort());
    expect(main.flatMap((path) => path.slice(1).map((id, index) => `${path[index]} ${id}`)).filter((step) => !next.some(([from, to, , kind]) => kind === undefined && `${from} ${to}` === step))).toEqual([]);
    // The steps of an incoming message are numbered without a gap, in the order they stand.
    const steps = (above[0]?.columns.flat() ?? []).map((id) => flow.areas.find((area) => area.id === id)?.title.split(" ")[0]);
    expect(steps).toEqual(steps.map((_, index) => String(index + 1)));
  });

  it("points every box to a file and a name that exist", () => {
    const sources = new Map<string, string>();
    const gone = boxes.flatMap((box) =>
      box.src
        .filter(([file, name]) => {
          if (!sources.has(file)) {
            sources.set(file, statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile() === true ? read(file) : "");
          }
          return !new RegExp(`(?<![\\w$-])${name.replace(/[$.*+?()[\]{}|\\]/g, "\\$&")}(?![\\w$-])`).test(sources.get(file) ?? "");
        })
        .map(([file, name]) => `${box.id}: ${name} in ${file}`),
    );
    expect(gone).toEqual([]);
    expect(boxes.filter((box) => box.src.length === 0)).toEqual([]);
  });

  it("names every reason of the Log", () => {
    expect(onPage("reasons")).toEqual(sorted([...Object.values(REASONS), REASON_UNDECIDED, REASON_UNCONFIRMED, REASON_SENT_UNREADABLE]));
  });

  it("names every host in the code", () => {
    // w3.org stands in names of XML, and 127.0.0.1 is this computer, as localhost.
    const hosts = [...code.matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*)/g)].map(([, host]) => (host === "127.0.0.1" ? "localhost" : host ?? ""));
    expect(onPage("hosts")).toEqual(sorted(hosts.filter((host) => host !== "www.w3.org")));
  });

  it("names every permission of the manifest", () => {
    const manifest = JSON.parse(read("src/manifest.json")) as Record<string, string[]> & {
      browser_specific_settings: { gecko: { data_collection_permissions: { required: string[]; optional: string[] } } };
    };
    const data = manifest.browser_specific_settings.gecko.data_collection_permissions;
    expect(data.required).toEqual(["none"]);
    expect(onPage("permissions")).toEqual(
      sorted([...(manifest.permissions ?? []), ...(manifest.host_permissions ?? []), ...(manifest.optional_permissions ?? []), ...(manifest.optional_host_permissions ?? []), ...data.optional]),
    );
  });

  it("names everything that is stored", () => {
    const stored = Object.entries(keys).filter(([name]) => /^(KEY|PREFIX)_/.test(name)).map(([, value]) => String(value));
    const session = [...code.matchAll(/(?:SESSION_[A-Z]+|AUTO_SCANNED|GAVE_NOTHING|COMPARED|GREETED) = "([^"]+)"/g)].map(([, key]) => key ?? "");
    expect(session).toHaveLength(7);
    expect(onPage("keys")).toEqual(sorted([...stored, ...session]));
  });

  it("names every call that changes mail, and no other place opens a connection", () => {
    const calls = [...code.matchAll(/\b(messages|folders|compose|tags)\.(move|copy|update|delete|archive|import|create|rename|markAsRead|begin[A-Z]\w*|send[A-Z]?\w*|save[A-Z]?\w*|set[A-Z]\w*)\b/g)];
    expect(onPage("api")).toEqual(sorted(calls.map(([, api, name]) => `${api === "tags" ? "messages.tags" : api}.${name}`)));
    // One fetch for the services, and one for the add-on's own texts in another language.
    expect([...code.matchAll(/(?<![\w.])fetch\(([\w.]+)/g)].map(([, what]) => what)).toEqual(["url", "browser.runtime.getURL"]);
    expect(code).not.toMatch(/XMLHttpRequest|WebSocket|sendBeacon|EventSource|RTCPeerConnection/);
  });
});

describe("the file of the page", () => {
  it("allows no connection and only its own two scripts", () => {
    const hash = `sha384-${createHash("sha384").update(script("draw")).digest("base64")}`;
    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(page)?.[1];
    expect(policy).toBe(`default-src 'none'; script-src '${hash}' '${PELE}'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'`);
    expect(`sha384-${createHash("sha384").update(script("pele")).digest("base64")}`).toBe(PELE);
  });

  it("loads nothing, and holds no dash and no address of a person", () => {
    const own = page.replace(script("pele"), "");
    expect(own).not.toMatch(/<link\b|<img\b|<iframe\b|\ssrc=|@import|url\(/i);
    expect(own).not.toMatch(/[\u2013\u2014]/);
    expect([...own.matchAll(/[\w.+-]+@[\w-]+\.[a-z]{2,}/gi)].map(([address]) => address)).toEqual([]);
  });
});
