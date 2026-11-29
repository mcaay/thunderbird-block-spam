// Optional permission requests of the settings page.
//
// Thunderbird only accepts permissions.request while a click is being handled:
// after the first await the request is refused. So a request that failed cannot be
// repeated in another form within the same click, unless it failed synchronously.
// This module therefore finds out up front what Thunderbird supports, tries the
// alternative forms synchronously, and, when a form is refused later, remembers
// that and asks the user to press the button again.

import { isServicePattern } from "../ai/http";
import { DATA_COLLECTION } from "../tb/dataCollection";
import { t } from "../tb/i18n";
import { send } from "../tb/protocol";

/** Needed with webRequest to read the ChatGPT sign-in redirect. */
export const LOOPBACK_ORIGIN = "http://127.0.0.1/*";
const WEB_REQUEST = "webRequest";

const support = {
  /** permissions.request understands data_collection. Unknown until detected, so off. */
  dataCollection: false,
  /** webRequest can be requested as an optional permission. */
  webRequest: true,
  /**
   * Both permissions to send mail (personal communications and personally identifying information) are granted, or
   * Thunderbird has no data collection permissions.
   */
  mailConsent: true,
};

function grantsMail(granted: tb.PermissionSet): boolean {
  const collection = granted.data_collection;
  return !Array.isArray(collection) || DATA_COLLECTION.every((name) => collection.includes(name));
}

/** Finds out which optional features this Thunderbird supports. Called when the page loads. */
export async function detectPermissionSupport(): Promise<void> {
  try {
    const granted = await browser.permissions.getAll();
    support.dataCollection = Array.isArray(granted.data_collection);
    support.mailConsent = grantsMail(granted);
  } catch {
    support.dataCollection = false;
  }
  try {
    const optional = browser.runtime.getManifest().optional_permissions;
    support.webRequest = Array.isArray(optional) && optional.includes(WEB_REQUEST);
  } catch {
    support.webRequest = true;
  }
}

/** Looks again whether the permission to send mail is granted: the user can withdraw it in the Add-ons Manager. */
export async function refreshMailConsent(): Promise<void> {
  try {
    support.mailConsent = grantsMail(await browser.permissions.getAll());
  } catch {
    // What was known stays.
  }
}

/**
 * True where Thunderbird has data collection permissions and the permission to send mail is not granted: saving a
 * service then asks for it again, also for a host that is allowed already.
 */
export function mailConsentMissing(): boolean {
  return support.dataCollection && !support.mailConsent;
}

/** The forms of a request, from the most complete to the plainest. */
function requestForms(origins: readonly string[], permissions: readonly string[]): tb.PermissionSet[] {
  const wantsWebRequest = permissions.includes(WEB_REQUEST);
  // Without webRequest the loopback address that came with it is not needed either.
  const plain: tb.PermissionSet = {
    origins: wantsWebRequest ? origins.filter((origin) => origin !== LOOPBACK_ORIGIN) : [...origins],
    permissions: permissions.filter((permission) => permission !== WEB_REQUEST),
  };
  const bases: tb.PermissionSet[] =
    wantsWebRequest && support.webRequest ? [{ origins: [...origins], permissions: [...permissions] }, plain] : [plain];
  const forms: tb.PermissionSet[] = [];
  for (const base of bases) {
    if (support.dataCollection) {
      forms.push({ ...base, data_collection: [...DATA_COLLECTION] });
    }
    forms.push(base);
  }
  return forms;
}

/**
 * Requests host permissions, optional API permissions and, where supported, the
 * data collection permission. Must be called synchronously from a click handler.
 * Resolves to false when the user declines.
 */
export function requestAccess(origins: readonly string[], permissions: readonly string[] = []): Promise<boolean> {
  // Only the host of one service is ever asked for: never a pattern for many servers, whatever an address held.
  if (origins.some((origin) => !isServicePattern(origin))) {
    return Promise.reject(new Error(t("permissionDeclined")));
  }
  let chosen: tb.PermissionSet | null = null;
  let pending: Promise<boolean> | null = null;
  let firstError: unknown = null;
  for (const form of requestForms(origins, permissions)) {
    try {
      pending = browser.permissions.request(form);
      chosen = form;
      break;
    } catch (error) {
      // Refused at once: still inside the click, so the next form can be tried.
      firstError ??= error;
    }
  }
  if (pending === null || chosen === null) {
    return Promise.reject(firstError ?? new Error(t("permissionDeclined")));
  }
  const used = chosen;
  if (used.data_collection === undefined) {
    support.dataCollection = false;
  }
  if (permissions.includes(WEB_REQUEST) && used.permissions?.includes(WEB_REQUEST) !== true) {
    support.webRequest = false;
  }
  return pending.then(
    (granted) => {
      if (granted && used.data_collection !== undefined) {
        support.mailConsent = true;
      }
      return granted;
    },
    (error: unknown) => {
    // Refused after the click ended. Drop the most optional part and let the user try again.
    if (used.data_collection !== undefined) {
      support.dataCollection = false;
    } else if (used.permissions?.includes(WEB_REQUEST) === true) {
      support.webRequest = false;
    } else {
      throw error;
    }
    throw new Error(t("permissionTryAgain"));
    },
  );
}

/**
 * Asks Thunderbird for both permissions to send mail, for consent given in the add-on before Thunderbird asked for
 * them: Thunderbird then records it, shows it and lets it be withdrawn. Must be called synchronously from a click
 * handler. Resolves to false when the user declines: that answer counts, so the background stops sending (the
 * consent carried over is cleared and the services say how to allow it again).
 */
export function requestMailConsent(): Promise<boolean> {
  let pending: Promise<boolean>;
  try {
    pending = browser.permissions.request({ data_collection: [...DATA_COLLECTION] });
  } catch (error) {
    return Promise.reject(error);
  }
  return pending.then(async (granted) => {
    if (granted) {
      support.mailConsent = true;
    } else {
      await send("declineMailConsent", {});
    }
    return granted;
  });
}

/** For tests. */
export function permissionSupport(): { dataCollection: boolean; webRequest: boolean } {
  return { dataCollection: support.dataCollection, webRequest: support.webRequest };
}

export function resetPermissionSupport(): void {
  support.dataCollection = false;
  support.webRequest = true;
  support.mailConsent = true;
}
