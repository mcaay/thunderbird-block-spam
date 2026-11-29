// Where "Test AI on selected messages" sends the mail: the services the background names, in the order they are
// tried, as the question before the test says it.

import { t, tn } from "../tb/i18n";

/**
 * A service the test would send the mail to, as the background names it: whether it runs on this computer, and else
 * the host its requests go to.
 */
export interface Destination {
  name: string;
  local: boolean;
  host: string;
}

/** One service as the question names it: its name with where its requests go, this computer or the host. */
function destinationName(destination: Destination): string {
  const where = destination.local ? t("popupScoreThisComputer") : destination.host;
  return where === "" ? destination.name : t("popupScoreDestination", destination.name, where);
}

/**
 * Where the test sends the mail, in the order the services are tried: every one of them, each with where its requests
 * go, because any of them can get the mail. Without the list, "your AI services". When every one of them runs on this
 * computer, a sentence says that the mail stays here only if the models behind them do too.
 */
function destinationsText(destinations: readonly Destination[]): { to: string; local: string } {
  if (destinations.length === 0) {
    return { to: t("popupScoreYourServices"), local: "" };
  }
  const names = destinations.map(destinationName).join(", ");
  return {
    to: destinations.length === 1 ? names : t("popupScoreTo", names),
    local: destinations.every((destination) => destination.local) ? tn("popupScoreLocal", destinations.length) : "",
  };
}

/**
 * The question before the test: how many messages, where they go, and what of them is not sent: the mail of accounts
 * kept away from AI services, and while `repliesKept` (the switch "Never send replies to my own messages to AI
 * services" is on) the replies to the user's own messages.
 */
export function confirmText(count: number, withoutAi: number, destinations: readonly Destination[], repliesKept = false): string {
  const { to, local } = destinationsText(destinations);
  return [
    t("popupScoreConfirm", count, to),
    local,
    withoutAi === 0 ? "" : tn("popupScoreWithoutAi", withoutAi),
    // The name of the switch is its label itself, so that the two cannot drift apart.
    repliesKept ? t("popupScoreReplies", t("neverSendRepliesLabel")) : "",
  ]
    .filter((part) => part !== "")
    .join(" ");
}
