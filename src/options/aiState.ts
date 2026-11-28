// What the page says about the state of an AI service: whether this computer allows
// its host, and what to do when it needs attention.

import { destinationOf, requiredOrigins } from "../ai/presets";
import { KEY_APPROVED_DESTINATIONS } from "../core/keys";
import { remedyFor, signedIn } from "../core/problems";
import type { Remedy } from "../core/problems";
import type { AccessPoint } from "../core/types";

export { signedIn };
export type { Remedy };

/** Host permission patterns and whether they are granted, as far as the page has asked. */
const grants = new Map<string, boolean>();
/** The destinations agreed to in the consent dialog, as far as the page has read them. Null before the first read. */
let approved: ReadonlySet<string> | null = null;

/**
 * False only when the page knows that a host of the service is not allowed on this computer, or that its exact
 * destination was not agreed to: both are put right by editing the service and pressing Save.
 */
export function hostGranted(point: AccessPoint): boolean {
  const destination = destinationOf(point);
  if (destination !== null && approved !== null && !approved.has(destination)) {
    return false;
  }
  return (requiredOrigins(point) ?? []).every((origin) => grants.get(origin) !== false);
}

/** Asks Thunderbird about the hosts of the given services. Resolves to true when something changed. */
export async function refreshGrants(points: readonly AccessPoint[]): Promise<boolean> {
  let changed = false;
  try {
    const value = (await browser.storage.local.get(KEY_APPROVED_DESTINATIONS))[KEY_APPROVED_DESTINATIONS];
    const next = new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
    if (approved === null || next.size !== approved.size || [...next].some((item) => !approved?.has(item))) {
      approved = next;
      changed = true;
    }
  } catch {
    // What was known stays.
  }
  for (const origin of new Set(points.flatMap((point) => requiredOrigins(point) ?? []))) {
    let granted = true;
    try {
      granted = await browser.permissions.contains({ origins: [origin] });
    } catch {
      granted = true;
    }
    if (grants.get(origin) !== granted) {
      grants.set(origin, granted);
      changed = true;
    }
  }
  return changed;
}

/** Why a service needs attention, as far as the page knows what this computer allows. */
export function remedyOf(point: AccessPoint): Remedy {
  return remedyFor(point, hostGranted(point));
}
