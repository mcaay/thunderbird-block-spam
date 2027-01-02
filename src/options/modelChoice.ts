// How the model of a service is said and chosen on the settings page: "Sonnet (newest), Medium", or an exact id.

import { effortsOf, exactModel, familiesOf, recommendedOf, wantsNewest } from "../ai/newest";
import type { AccessPoint, Effort } from "../core/types";
import { t } from "../tb/i18n";

const EFFORT_NAMES = { "": "effortDefault", low: "effortLow", medium: "effortMedium", high: "effortHigh", xhigh: "effortXhigh", max: "effortMax" } as const;
const effortName = (effort: Effort | ""): string => t(EFFORT_NAMES[effort]);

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

/** The efforts of a service. With `chosen` "" nothing is sent: "Default" leaves it to the service and is offered too. */
export function effortChoices(service: Pick<AccessPoint, "type" | "endpoint">, chosen: string): MenuChoice[] {
  const recommended = recommendedOf(service)?.effort;
  return [...(chosen === "" ? [""] as const : []), ...effortsOf(service)].map((value) => ({ value, label: effortName(value), ...noted(value === recommended) }));
}

/** What the closed menu says. */
export function choiceText(label: string, effort: string): string {
  return effort === "" ? label : `${label}, ${effortName(effort as Effort)}`;
}

/** The model of a service in its row: the family, and the exact model that stands for it now where Block Spam names it. */
export function modelText(point: AccessPoint): string {
  const family = modelChoices(point)?.find((item) => item.value === point.model);
  const model = family === undefined ? point.model : wantsNewest(point) ? `${family.label}, ${exactModel(point)}` : family.label;
  return point.effort === undefined ? model : choiceText(model, point.effort);
}
