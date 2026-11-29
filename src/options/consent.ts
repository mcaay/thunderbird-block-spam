// What the consent dialogs of the AI services say about the accounts: with more than one protected account, whose
// mail can go to the services, and the switch that keeps the mail of one away.

import { accountAsksAi, accountProtected, accountWaitsForScan } from "../core/folders";
import { t, tn } from "../tb/i18n";
import { accountName } from "./model";
import type { Model } from "./model";

/**
 * The line of a consent dialog that names the accounts whose mail can go to AI services: those protected now or once
 * the scan of their sent mail has finished, unless their mail is kept away from AI services. Nothing with one protected
 * account, whose mail is meant anyway, or when every one is kept away.
 */
export function consentAccounts(model: Model | null): string[] {
  const settings = model?.settings ?? null;
  if (model === null || settings === null) {
    return [];
  }
  const protectedAccounts = model.accounts.filter((account) => accountProtected(settings, account.id) || accountWaitsForScan(settings, account.id));
  const asking = protectedAccounts.filter((account) => accountAsksAi(settings, account.id));
  if (protectedAccounts.length < 2 || asking.length === 0) {
    return [];
  }
  return [tn("consentAccounts", asking.length, asking.map((account) => accountName(model, account.id)).join(", "), t("accountAskAi"), t("catIncoming"))];
}
