// How the model of a service is said and chosen on the settings page: "Sonnet (newest), Medium", or an exact id.

import { effortOf, effortsOf, exactModel, familiesOf, isFamily, nearestEffort, recommendedOf, wantsNewest } from "../ai/newest";
import type { AccessPoint, Effort } from "../core/types";
import { t } from "../tb/i18n";

const EFFORT_NAMES = { "": "effortDefault", none: "effortNone", minimal: "effortMinimal", low: "effortLow", medium: "effortMedium", high: "effortHigh", xhigh: "effortXhigh", max: "effortMax" } as const;
export const effortName = (effort: Effort | ""): string => t(EFFORT_NAMES[effort]);

interface MenuChoice {
  value: string;
  label: string;
  /** Said at the end of its row. */
  note?: string;
}

const noted = (recommended: boolean): { note?: string } => (recommended ? { note: t("modelRecommended") } : {});

/** The families of a service as the menu shows them, or null when it has none. */
export function modelChoices(service: Pick<AccessPoint, "type" | "endpoint">): (MenuChoice & { builtIn: string })[] | null {
  const recommended = recommendedOf(service)?.model;
  return familiesOf(service)?.map((family) => ({ value: family.value, label: t("modelNewest", family.name), builtIn: family.builtIn, ...noted(family.value === recommended) })) ?? null;
}

/**
 * The efforts of a model. "Default" sends nothing and leaves it to the service: not offered for the newest of a family,
 * whose effort is always sent and said. `taken` are those the service itself says this model takes, where it does.
 */
export function effortChoices(service: Pick<AccessPoint, "type" | "endpoint">, model: string, taken?: readonly Effort[]): MenuChoice[] {
  const efforts = effortsOf(service, model).filter((effort) => taken?.includes(effort) !== false);
  if (efforts.length === 0) {
    return [];
  }
  const recommended = recommendedOf(service)?.effort;
  return [...(isFamily(service, model) ? [] : ([""] as const)), ...efforts].map((value) => ({ value, label: effortName(value), ...noted(value !== "" && value === recommended) }));
}

/** The effort that is shown and sent for a model when `picked` was chosen ("" for no choice), see effortOf in ai/newest.ts. */
export function effortShown(service: Pick<AccessPoint, "type" | "endpoint">, model: string, picked: string, taken?: readonly Effort[]): Effort | "" {
  const effort = effortOf({ ...service, model, ...(picked === "" ? {} : { effort: picked as Effort }) });
  return effort === undefined ? "" : (taken === undefined || picked === "" ? effort : (nearestEffort(taken, effort) ?? ""));
}

/** What the closed menu says. */
export function choiceText(label: string, effort: string): string {
  // "None" alone would not say of what.
  return effort === "" ? label : `${label}, ${effort === "none" ? `${t("effort")}: ` : ""}${effortName(effort as Effort)}`;
}

/** The model of a service in its row: the family, and the exact model that stands for it now where Block Spam names it. */
export function modelText(point: AccessPoint): string {
  const family = modelChoices(point)?.find((item) => item.value === point.model);
  const model = family === undefined ? point.model : wantsNewest(point) ? `${family.label}, ${exactModel(point)}` : family.label;
  return choiceText(model, effortOf(point) ?? "");
}
