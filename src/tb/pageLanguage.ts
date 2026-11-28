// The pages show the language chosen in the settings. It is read before anything is drawn.

import { KEY_SETTINGS } from "../core/keys";
import { storedSettings } from "../core/settings";
import { useLanguage } from "./i18n";

/** Loads the language of the stored settings. Without settings that can be read, Thunderbird's language stays. */
export async function useStoredLanguage(): Promise<void> {
  try {
    const stored = await browser.storage.local.get(KEY_SETTINGS);
    await useLanguage(storedSettings(stored[KEY_SETTINGS])?.language ?? "auto");
  } catch {
    // Thunderbird's language stays.
  }
}
