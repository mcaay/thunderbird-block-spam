// What the consent dialogs of the AI services say about the accounts (with more than one protected account, whose
// mail can go to the services, and the switch that keeps the mail of one away), about forwarded mail and about replies,
// as their switches are, and that AI Translator and AI Responder decide for themselves.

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

/**
 * The line of a consent dialog about forwarded mail, with forwarding mailboxes, as the choice under Advanced is now: a
 * forward whose original sender cannot be found is sent like mail from unknown senders, also when that sender is on the
 * white list, or it stays on this computer. Nothing without forwarding mailboxes, whose mail is judged by its From.
 */
export function consentForwards(model: Model | null): string[] {
  const settings = model?.settings ?? null;
  if (settings === null || settings.forwardingMailboxes.length === 0) {
    return [];
  }
  const mailboxes = settings.forwardingMailboxes.join(", ");
  return settings.forwardUnresolved === "never"
    ? [t("consentForwardsNever", mailboxes)]
    : [t("consentForwards", mailboxes, t("forwardUnresolved_never"), t("catAdvanced"), t("forwardingTitle"))];
}

/**
 * The line of a consent dialog about replies, as the switches of the AI pane are now: with "Never send replies…" on,
 * replies in conversations with the user or with people the user trusts stay on this computer when the message they
 * answer is found, or also when it is not, with its option on; with it off, they are sent like other mail.
 */
export function consentReplies(model: Model | null): string[] {
  const settings = model?.settings ?? null;
  if (settings === null) {
    return [];
  }
  if (!settings.neverSendReplies) {
    return [t("consentRepliesOff", t("neverSendRepliesLabel"))];
  }
  return [t(settings.keepUnfoundReplies ? "consentRepliesUnfound" : "consentRepliesOn")];
}

/**
 * The line of a consent dialog and of the Privacy part of the AI pane about AI Translator and AI Responder, while one of
 * them is in this Thunderbird: what is said there about mail that stays here holds for Block Spam alone.
 */
export function othersDecide(model: Model | null): string[] {
  const names = model?.status.others ?? [];
  return names.length === 0 ? [] : [names.length === 1 ? t("othersDecideOne", names.join()) : t("othersDecide")];
}
