// Where "Test AI on selected messages" sends the mail: the services the background names, in the order they are
// tried, as the question before the test says it.

import { t, tn } from "../tb/i18n";

/** A service the test would send the mail to, as the background names it: whether it runs on this computer. */
export interface Destination {
  name: string;
  local: boolean;
}

/** The services of the background's answer, read leniently: undefined when it names none in this form. */
export function readDestinations(value: unknown): Destination[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const destinations = value.flatMap((item): Destination[] => {
    const { name, local } = (typeof item === "object" && item !== null ? item : {}) as { name?: unknown; local?: unknown };
    return typeof name === "string" && typeof local === "boolean" ? [{ name, local }] : [];
  });
  return destinations.length === value.length ? destinations : undefined;
}

/** The longest list of service names the question shows in full, so that it stays one short line. */
const DESTINATIONS_SHOWN = { names: 3, characters: 48 } as const;

/**
 * Where the test sends the mail, in the order the services are tried: their names while they fit one short line, then
 * how many more there are. Without the list, "your AI services". When every one of them runs on this computer, a
 * sentence says that the mail stays here only if the models behind them do too.
 */
export function destinationsText(destinations: readonly Destination[] | undefined): { to: string; local: string } {
  if (destinations === undefined || destinations.length === 0) {
    return { to: t("popupScoreYourServices"), local: "" };
  }
  const shown: string[] = [];
  for (const destination of destinations) {
    const line = [...shown, destination.name].join(", ");
    if (shown.length > 0 && (shown.length >= DESTINATIONS_SHOWN.names || line.length > DESTINATIONS_SHOWN.characters)) {
      break;
    }
    shown.push(destination.name);
  }
  const more = destinations.length - shown.length;
  const to = destinations.length === 1 ? shown.join(", ") : more === 0 ? t("popupScoreTo", shown.join(", ")) : t("popupScoreToMore", shown.join(", "), more);
  return { to, local: destinations.every((destination) => destination.local) ? tn("popupScoreLocal", destinations.length) : "" };
}

/** The question before the test: how many messages, where they go, and what of them is not sent. */
export function confirmText(count: number, withoutAi: number, destinations: readonly Destination[] | undefined): string {
  const { to, local } = destinationsText(destinations);
  return [t("popupScoreConfirm", count, to), local, withoutAi === 0 ? "" : tn("popupScoreWithoutAi", withoutAi)].filter((part) => part !== "").join(" ");
}
