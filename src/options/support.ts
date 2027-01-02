import { stringsLocale } from "../tb/i18n";

/** The owner's pages for a small thank you. Opened only by a click, in the default browser. */
const SUPPORT_PL_URL = "https://suppi.pl/mcaay";
const SUPPORT_URL = "https://ko-fi.com/mcaay";

/** The page for the language of the strings: Suppi takes BLIK, so the Polish strings lead there. */
export function supportUrl(): string {
  return stringsLocale() === "pl" ? SUPPORT_PL_URL : SUPPORT_URL;
}
