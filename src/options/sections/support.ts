// The last pane: the add-on is free, and whoever it helps can buy the owner a coffee or look at his other add-ons. Both
// ways lead outside Thunderbird, each on a click of its own.

import { t } from "../../tb/i18n";
import { button, byId, externalLink, h, openOutside, replace, tNodes } from "../dom";
import type { Section } from "../section";
import { ADDONS_URL, supportUrl } from "../support";

export function supportSection(): Section {
  const coffee = button(t("catSupport"), () => openOutside(supportUrl()), "primary");
  coffee.setAttribute("aria-label", t("supportButtonLabel"));
  const others = externalLink(t("supportOthersLink"), ADDONS_URL);
  // "here" alone says nothing in a list of links: the name starts with it and says what is there.
  others.setAttribute("aria-label", t("supportOthersLabel"));
  replace(
    byId("support"),
    h("h1", { text: t("catSupport"), tabIndex: -1 }),
    h("p", { text: t("supportText") }),
    h("div", { class: "row" }, coffee),
    h("p", {}, ...tNodes("supportOthers", others)),
  );
  // Nothing on the pane depends on what is stored.
  return { render: () => undefined };
}
