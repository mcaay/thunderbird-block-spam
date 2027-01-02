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
  label: string;
  role: string;
  where: string;
  text: string;
  hosts?: string[];
  permissions?: string[];
  keys?: string[];
  api?: string[];
  reasons?: string[];
  goto?: string[];
  src: [string, string][];
}
interface View {
  id: string;
  boxes: Box[];
  links: [string, string, string?][];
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

const flow = JSON.parse(script("flow")) as { questions: [string, string][]; views: View[] };
const boxes = flow.views.flatMap((view) => view.boxes.map((box) => ({ ...box, at: `${view.id}/${box.id}` })));
const addresses = new Set([...flow.views.map((view) => view.id), ...boxes.map((box) => box.at)]);
const onPage = (field: "hosts" | "permissions" | "keys" | "api" | "reasons"): string[] => [...new Set(boxes.flatMap((box) => box[field] ?? []))].sort();
const sorted = (values: Iterable<string>): string[] => [...new Set(values)].sort();

/** The TypeScript of the add-on without its comments: a comment may name a page of a manual. */
const code = (readdirSync(path.join(root, "src"), { recursive: true }) as string[])
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts") && statSync(path.join(root, "src", file)).isFile())
  .map((file) => read(path.join("src", file)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1"))
  .join("\n");

describe("the page with the logic flow", () => {
  it("has views and boxes that lead somewhere", () => {
    expect(addresses.size).toBe(flow.views.length + boxes.length);
    const broken = [
      ...flow.questions.map(([, to]) => to).filter((to) => !addresses.has(to)),
      ...boxes.flatMap((box) => (box.goto ?? []).filter((to) => !flow.views.some((view) => view.id === to)).map((to) => `${box.at} to ${to}`)),
      ...flow.views.flatMap((view) => view.links.flatMap(([from, to]) => [from, to]).filter((id) => !view.boxes.some((box) => box.id === id)).map((id) => `${view.id}/${id}`)),
      ...boxes.filter((box) => !/^[a-zA-Z]+$/.test(box.id) || !["local", "server", "third", "click"].includes(box.where) || !["start", "question", "step", "end", "store"].includes(box.role)).map((box) => box.at),
    ];
    expect(broken).toEqual([]);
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
        .map(([file, name]) => `${box.at}: ${name} in ${file}`),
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
    const session = [...code.matchAll(/(?:SESSION_KEY|GREETED) = "([^"]+)"/g)].map(([, key]) => key ?? "");
    expect(session).toHaveLength(3);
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
