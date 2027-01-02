import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// The dialogs of the settings page, built by the page's own helpers on a stand-in for the few parts of the DOM they use.

class FakeElement extends EventTarget {
  children: (FakeElement | string)[] = [];
  attributes = new Map<string, string>();
  parent: FakeElement | null = null;
  className = "";
  disabled = false;
  hidden = false;
  open = false;
  isConnected = true;
  id = "";
  dataset: Record<string, string> = {};
  constructor(readonly tag: string) {
    super();
  }
  get textContent(): string {
    return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }
  set textContent(text: string) {
    this.children = [text];
  }
  appendChild(child: FakeElement | string): void {
    this.children.push(child);
    if (typeof child !== "string") {
      child.parent = this;
    }
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  remove(): void {
    this.isConnected = false;
  }
  focus(): void {
    page.activeElement = this;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
  scrollIntoView(): void {
    page.scrolledTo = this;
  }
  /** Every element under this one, in the order of the page. */
  all(): FakeElement[] {
    return this.children.flatMap((child) => (typeof child === "string" ? [] : [child, ...child.all()]));
  }
  with(tag: string): FakeElement[] {
    return this.all().filter((element) => element.tag === tag);
  }
  cls(name: string): FakeElement {
    const found = this.all().find((element) => element.className.split(" ").includes(name));
    if (found === undefined) {
      throw new Error(`no .${name}`);
    }
    return found;
  }
}

const page: { body: FakeElement; activeElement: FakeElement | null; scrolledTo: FakeElement | null } = { body: new FakeElement("body"), activeElement: null, scrolledTo: null };

async function helpers() {
  vi.resetModules();
  page.body = new FakeElement("body");
  page.activeElement = new FakeElement("button");
  page.scrolledTo = null;
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("document", {
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => text,
    querySelector: () => null,
    get body() {
      return page.body;
    },
    get activeElement() {
      return page.activeElement;
    },
  });
  vi.stubGlobal("browser", { i18n: { getMessage: (name: string) => (name === "localeCode" ? "en" : name) } });
  return await import("../../src/options/dom");
}

const shown = (): FakeElement => page.body.with("dialog").at(-1) as FakeElement;

afterEach(() => {
  vi.unstubAllGlobals();
});

const content = {
  title: "Let Claude check mail?",
  body: ["Goes to Claude."],
  parts: [
    { title: "What is sent", points: [["the address"], ["the text"]] },
    { title: "What stays", points: [["attachments"]] },
  ],
  confirmLabel: "Send",
};

describe("a dialog", () => {
  it("keeps its buttons out of the part that scrolls, which holds everything it says", async () => {
    const { dialog } = await helpers();
    void dialog(content);
    const box = shown();
    const scroll = box.cls("dialog-scroll");
    const actions = box.cls("dialog-actions");
    expect(scroll.textContent).toContain("Let Claude check mail?");
    expect(scroll.textContent).toContain("Goes to Claude.");
    expect(scroll.textContent).toContain("attachments");
    expect(scroll.with("button")).toEqual([]);
    expect(actions.parent).toBe(box);
    expect(actions.with("button").map((button) => button.textContent)).toEqual(["cancel", "Send"]);
    // The error of a refused permission stands between the two, in view as well.
    expect(box.children.map((child) => (child as FakeElement).className)).toEqual(["dialog-scroll", "field-error", "dialog-actions"]);
  });

  it("lets only the said part scroll and never grows past the window", () => {
    const css = readFileSync(path.resolve(import.meta.dirname, "../../src/options/options.css"), "utf8");
    const rule = (selector: string): string => css.slice(css.indexOf(`\n${selector} {`)).split("}")[0] ?? "";
    expect(rule("dialog.modal")).toMatch(/max-height: calc\(100vh - 32px\);[^]*overflow: hidden;/);
    expect(rule("dialog.modal[open]")).toMatch(/display: flex;\s+flex-direction: column;/);
    expect(rule(".dialog-scroll")).toMatch(/min-height: 0;[^]*overflow: auto;/);
    expect(rule(".dialog-actions")).toMatch(/flex: none;/);
  });

  it("opens with every section closed, each named by its heading, and the focus on Cancel", async () => {
    const { dialog } = await helpers();
    void dialog(content);
    const sections = shown().with("details");
    expect(sections.map((section) => [section.open, section.with("summary")[0]?.textContent, section.with("li").map((point) => point.textContent)])).toEqual([
      [false, "What is sent", ["the address", "the text"]],
      [false, "What stays", ["attachments"]],
    ]);
    expect(page.activeElement?.textContent).toBe("cancel");
    // A section that was opened scrolls into view.
    const first = sections[0] as FakeElement;
    first.open = true;
    first.dispatchEvent(new Event("toggle"));
    expect(page.scrolledTo).toBe(first);
  });

  it("does nothing when it is cancelled, with the button or with Escape, and gives the focus back", async () => {
    const { dialog } = await helpers();
    const opener = page.activeElement;
    const onConfirm = vi.fn();
    for (const cancel of [
      (box: FakeElement) => box.cls("dialog-actions").with("button")[0]?.dispatchEvent(new Event("click")),
      (box: FakeElement) => box.dispatchEvent(new Event("cancel", { cancelable: true })),
    ]) {
      const result = dialog({ ...content, onConfirm });
      cancel(shown());
      await expect(result).resolves.toBe("cancel");
      expect(shown().open).toBe(false);
      expect(page.activeElement).toBe(opener);
    }
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("has no sections when there is nothing more to say", async () => {
    const { dialog } = await helpers();
    void dialog({ title: "Remove?", body: ["Gone."], confirmLabel: "Remove" });
    expect(shown().with("details")).toEqual([]);
  });
});

describe("an address inside a sentence", () => {
  /** The boxes that never break inside, in order, and the text as it is copied. */
  const drawn = async (text: string): Promise<{ parts: string[]; text: string }> => {
    const { addressed } = await helpers();
    const line = new FakeElement("p");
    (addressed(text) as unknown as (FakeElement | string)[]).forEach((child) => line.appendChild(child));
    return { parts: line.all().filter((element) => element.className === "part").map((element) => element.textContent), text: line.textContent };
  };

  it("keeps the bracket or the quotation mark around it, so that no line ends with the one that opens", async () => {
    const warning = "Monitored folders: Newsletters (office@partner.example), Old (me@my-company.example). Their mail is not checked.";
    const { parts, text } = await drawn(warning);
    expect(parts[0]).toMatch(/^\(office@/);
    expect(parts.some((part) => part.endsWith("),"))).toBe(true);
    expect(parts.filter((part) => part.startsWith("("))).toHaveLength(2);
    // Nothing is added and nothing is lost.
    expect(text).toBe(warning);
    for (const sentence of ["„a@b.example”", "see [\u201ca@b.example\u201d]", "a@b.example", "(no address)", ""]) {
      expect((await drawn(sentence)).text).toBe(sentence);
    }
    expect((await drawn("see [\u201ca@b.example\u201d")).parts[0]).toMatch(/^\[\u201ca@/);
  });
});

describe("the error of a field", () => {
  it("describes the field while it is there, and then the hint of the field does again", async () => {
    const { fieldError } = await helpers();
    const field = new FakeElement("input");
    field.setAttribute("aria-describedby", "hint");
    const error = fieldError(field as unknown as HTMLElement, "error");
    error.set("Enter a whole number from 5 to 180.");
    expect([field.getAttribute("aria-describedby"), field.getAttribute("aria-invalid")]).toEqual(["error", "true"]);
    error.set(null);
    expect([field.getAttribute("aria-describedby"), field.getAttribute("aria-invalid")]).toEqual(["hint", null]);
    const plain = new FakeElement("input");
    const other = fieldError(plain as unknown as HTMLElement, "error");
    other.set("No.");
    other.set(null);
    expect(plain.getAttribute("aria-describedby")).toBeNull();
  });
});
