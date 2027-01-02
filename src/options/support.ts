import { stringsLocale } from "../tb/i18n";

/** The owner's pages for a small thank you. Opened only by a click, in the default browser. */
const SUPPORT_PL_URL = "https://suppi.pl/mcaay";
const SUPPORT_URL = "https://ko-fi.com/mcaay";

/** The owner's public list of add-ons, which grows by itself. Opened only by a click, in the default browser. */
export const ADDONS_URL = "https://addons.thunderbird.net/thunderbird/user/14274630/";

/** The page for the language of the strings: Suppi takes BLIK, so the Polish strings lead there. */
export function supportUrl(): string {
  return stringsLocale() === "pl" ? SUPPORT_PL_URL : SUPPORT_URL;
}
