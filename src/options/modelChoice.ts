// How the model of a service is said and chosen on the settings page: "Sonnet (newest), Medium", or an exact id.

import { defaultEffort, effortsOf, exactModel, familiesOf, wantsNewest } from "../ai/newest";
import type { AccessPoint, Effort } from "../core/types";
import { t } from "../tb/i18n";

const EFFORT_NAMES = { "": "effortDefault", low: "effortLow", medium: "effortMedium", high: "effortHigh", xhigh: "effortXhigh", max: "effortMax" } as const;
const effortName = (effort: Effort | ""): string => t(EFFORT_NAMES[effort]);

/** The families of a service as the menu shows them, or null when it has none. */
export function modelChoices(service: Pick<AccessPoint, "type" | "endpoint">): { value: string; label: string; builtIn: string }[] | null {
  return familiesOf(service)?.map((family) => ({ value: family.value, label: t("modelNewest", family.name), builtIn: family.builtIn })) ?? null;
}

/** The efforts of a service. Where nothing is sent unless the user chooses, "Default" leaves it to the service. */
export function effortChoices(service: Pick<AccessPoint, "type" | "endpoint">): { value: string; label: string }[] {
  return [...(defaultEffort(service.type) === "" ? [""] as const : []), ...effortsOf(service)].map((value) => ({ value, label: effortName(value) }));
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
