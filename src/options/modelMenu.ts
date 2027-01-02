// The menu for the model of an AI service: the families of its maker, the effort, and an exact model id for those who
// want one. A part of its own: it knows nothing of services and needs only `h` and `replace` of dom.ts and the styles
// `.model-menu…` of options.css, so that other add-ons can take it over.

import { h, replace } from "./dom";

interface Choice {
  value: string;
  label: string;
  /** A word at the end of the row, such as "recommended". */
  note?: string;
}

export interface ModelMenuOptions {
  /** The id of the button, and of the label that names it. */
  id: string;
  labelId: string;
  /** Asked for again whenever the menu is drawn: an address that is being typed can change them. */
  models: () => readonly Choice[];
  /** The efforts of a model. Empty when it takes none. */
  efforts: (model: string | null) => readonly Choice[];
  /** The effort that is used with a model when `picked` was chosen: another one where the model does not take it. */
  effortFor: (model: string | null, picked: string) => string;
  /** The chosen model; null while an exact id is used. */
  model: string | null;
  /** The effort the user chose, "" for none. */
  picked: string;
  texts: { effort: string; custom: string };
  /** What the closed menu shows. */
  closedText: (model: string | null, effort: string) => string;
  /** Called after every choice. `custom` is true when the user chose the exact id just now. */
  onChange: (model: string | null, custom: boolean) => void;
}

export interface ModelMenu {
  element: HTMLElement;
  button: HTMLButtonElement;
  /** Draws the closed text again, for an exact id that is being typed. */
  draw(): void;
  model(): string | null;
  /** The effort that is shown, and the one the user chose: "" until then. */
  effort(): string;
  picked(): string;
  /** Sets both from outside, without onChange. */
  set(model: string | null, picked: string): void;
}

export function modelMenu(options: ModelMenuOptions): ModelMenu {
  let model = options.model;
  let picked = options.picked;
  const effort = (): string => options.effortFor(model, picked);
  let typed = "";
  let typedAt = 0;

  const button = h("button", {
    type: "button",
    id: options.id,
    class: "model-menu-button",
    attrs: { "aria-haspopup": "menu", "aria-expanded": "false", "aria-labelledby": `${options.labelId} ${options.id}` },
    onclick: () => (list.hidden ? open() : close(true)),
  });
  const list = h("div", { class: "model-menu-list", hidden: true, attrs: { role: "menu", "aria-labelledby": options.labelId } });
  const element = h("div", { class: "model-menu" }, button, list);
  let levels: HTMLElement | null = null;
  let effortRow: HTMLButtonElement | null = null;

  const draw = (): void => {
    button.textContent = options.closedText(model, effort());
  };

  function row(label: string, checked: boolean | null, onclick: () => void, value = ""): HTMLButtonElement {
    return h(
      "button",
      {
        type: "button",
        class: "model-menu-row",
        tabIndex: -1,
        onclick,
        attrs: { role: checked === null ? "menuitem" : "menuitemradio", "aria-checked": checked === null ? undefined : String(checked) },
      },
      h("span", { class: "model-menu-name", text: label }),
      value === "" ? null : h("span", { class: "model-menu-value", text: value }),
    );
  }

  const separator = (): HTMLElement => h("div", { class: "model-menu-line", attrs: { role: "separator" } });

  function choose(nextModel: string | null, nextPicked: string, custom = false): void {
    model = nextModel;
    picked = nextPicked;
    draw();
    close(!custom);
    options.onChange(model, custom);
  }

  function build(): void {
    levels = null;
    effortRow = null;
    const parts: HTMLElement[] = options.models().map((item) => row(item.label, item.value === model, () => choose(item.value, picked), item.note));
    const efforts = options.efforts(model);
    const shown = effort();
    if (efforts.length > 0) {
      const opener = row(options.texts.effort, null, () => (levels?.hidden === true ? openLevels() : closeLevels(true)), efforts.find((item) => item.value === shown)?.label ?? "");
      opener.classList.add("model-menu-opens");
      opener.setAttribute("aria-haspopup", "menu");
      opener.setAttribute("aria-expanded", "false");
      effortRow = opener;
      levels = h(
        "div",
        { class: "model-menu-levels", hidden: true, attrs: { role: "menu", "aria-label": options.texts.effort } },
        ...efforts.map((item) => row(item.label, item.value === shown, () => choose(model, item.value), item.note)),
      );
      parts.push(separator(), h("div", { class: "model-menu-effort", attrs: { role: "none" } }, opener, levels));
    }
    parts.push(separator(), row(options.texts.custom, model === null, () => choose(null, model === null ? picked : "", true)));
    replace(list, ...parts);
  }

  function open(): void {
    build();
    list.hidden = false;
    button.setAttribute("aria-expanded", "true");
    list.classList.remove("up");
    const box = list.getBoundingClientRect();
    // Above the button when there is more room there, as a menu of the system does.
    list.classList.toggle("up", box.bottom > window.innerHeight && button.getBoundingClientRect().top > box.height);
    const rows = rowsOf(list);
    (rows.find((item) => item.getAttribute("aria-checked") === "true") ?? rows[0])?.focus({ preventScroll: true });
    list.scrollIntoView({ block: "nearest" });
    document.addEventListener("pointerdown", outside, true);
  }

  function close(focus: boolean): void {
    if (list.hidden) {
      return;
    }
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    if (focus) {
      button.focus();
    }
  }

  function outside(event: Event): void {
    if (!(event.target instanceof Node) || !element.contains(event.target)) {
      close(false);
    }
  }

  function openLevels(): void {
    if (levels === null || effortRow === null) {
      return;
    }
    levels.hidden = false;
    effortRow.setAttribute("aria-expanded", "true");
    // Measured where it would stand beside the menu, and moved inside when the window ends before it does.
    levels.classList.remove("inside");
    levels.classList.toggle("inside", levels.getBoundingClientRect().right > document.documentElement.clientWidth);
    const rows = rowsOf(levels);
    (rows.find((item) => item.getAttribute("aria-checked") === "true") ?? rows[0])?.focus({ preventScroll: true });
    levels.scrollIntoView({ block: "nearest" });
  }

  function closeLevels(focus: boolean): void {
    if (levels === null || effortRow === null || levels.hidden) {
      return;
    }
    levels.hidden = true;
    effortRow.setAttribute("aria-expanded", "false");
    if (focus) {
      effortRow.focus();
    }
  }

  /** The rows of one menu, without those of the menu inside it. */
  function rowsOf(menu: HTMLElement): HTMLButtonElement[] {
    return [...menu.querySelectorAll<HTMLButtonElement>(".model-menu-row")].filter((item) => item.closest('[role="menu"]') === menu);
  }

  // A press on a row keeps the focus where it is until the click: on macOS a button takes none.
  list.addEventListener("mousedown", (event) => event.preventDefault());
  element.addEventListener("focusout", (event) => {
    if (event.relatedTarget instanceof Node && !element.contains(event.relatedTarget)) {
      close(false);
    }
  });
  element.addEventListener("keydown", (event) => {
    if (list.hidden) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        open();
      }
      return;
    }
    const inLevels = levels !== null && document.activeElement !== null && levels.contains(document.activeElement);
    const rows = rowsOf(inLevels && levels !== null ? levels : list);
    const index = rows.findIndex((item) => item === document.activeElement);
    const go = (to: number): void => {
      if (!inLevels) {
        closeLevels(false);
      }
      rows[(to + rows.length) % rows.length]?.focus();
    };
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (event.key === "ArrowDown") {
      go(index + 1);
    } else if (event.key === "ArrowUp") {
      go(index === -1 ? -1 : index - 1);
    } else if (event.key === "Home") {
      go(0);
    } else if (event.key === "End") {
      go(-1);
    } else if (event.key === "ArrowRight" && document.activeElement === effortRow) {
      openLevels();
    } else if (event.key === "ArrowLeft" && inLevels) {
      closeLevels(true);
    } else if (event.key === "Escape") {
      if (inLevels) {
        closeLevels(true);
      } else {
        close(true);
      }
    } else if (event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      typed = Date.now() - typedAt > 700 ? event.key.toLowerCase() : typed + event.key.toLowerCase();
      typedAt = Date.now();
      rows.find((item) => (item.textContent ?? "").toLowerCase().startsWith(typed))?.focus();
    } else {
      return;
    }
    event.preventDefault();
    // The form around it closes on Escape: here the key is the menu's.
    event.stopPropagation();
  });
  draw();
  return {
    element,
    button,
    draw,
    model: () => model,
    effort,
    picked: () => picked,
    set: (nextModel, nextPicked) => {
      model = nextModel;
      picked = nextPicked;
      draw();
    },
  };
}
