// What the consent dialogs of the AI services say: a short intro that decides one thing (what goes where), and the whole
// of it in sections that are closed at first. What depends on this Thunderbird is said as it is: the accounts (with more
// than one protected account, whose mail can go to the services, and the switch that keeps the mail of one away),
// forwarded mail and replies, as their switches are, and that AI Translator and AI Responder decide for themselves.

import { isLoopbackHost, validateEndpoint } from "../ai/http";
import { destinationLabel } from "../ai/presets";
import { accountAsksAi, accountProtected, accountWaitsForScan } from "../core/folders";
import type { AccessPoint } from "../core/types";
import { t, tn } from "../tb/i18n";
import { accountName } from "./model";
import type { Model } from "./model";

/** A section of a dialog, closed at first: its heading says what its points are about. */
export interface DialogPart {
  title: string;
  points: string[];
}

/** The service a consent dialog is about. */
export interface ConsentService {
  type: AccessPoint["type"];
  endpoint: string;
  name: string;
  /** The service is asked with an API key, which its provider can bill. */
  key: boolean;
  /** The service is saved already: it can get mail as soon as its host is allowed, so loading its models is no smaller step. */
  saved?: boolean;
  /** The host the user signs in at, for the ChatGPT plan. */
  signInHost?: string;
}

export interface Consent {
  title: string;
  /** What is read before the decision: what goes where, and at most one more sentence that matters for it. */
  intro: string[];
  parts: DialogPart[];
  confirmLabel: string;
}

/** A name longer than this is cut in the title and the intro: the address next to it says where the mail goes. */
const NAME_SHOWN = 60;
/** A name longer than this is no label for a button. */
const NAME_ON_BUTTON = 20;

/**
 * The three types whose model reads the text of the mail and answers in words: OpenAI-compatible chat, Claude and the
 * ChatGPT plan. Not the Claude subscription: the add-on it goes through starts Claude Code without tools by itself.
 */
export function isChatModel(type: AccessPoint["type"]): boolean {
  return type === "openai-chat" || type === "anthropic" || type === "chatgpt";
}

/** The name of a service as a dialog says it: the product for the services that are one, otherwise the name the user gave it. */
function spokenName(service: ConsentService, host: string): string {
  if (service.type === "chatgpt") {
    return "ChatGPT";
  }
  if (service.type === "anthropic" || service.type === "claude-code") {
    return "Claude";
  }
  // What a preset adds in brackets, such as the company, is left out: the address follows in brackets.
  const name = service.name.replace(/\s*\([^()]*\)$/, "").trim();
  return name === "" ? host : name.length > NAME_SHOWN ? `${name.slice(0, NAME_SHOWN - 1)}\u2026` : name;
}

/**
 * The consent dialog of a service, before it is saved, before its models are loaded (`loading`) or before the sign-in.
 * The intro holds what Mozilla's policy wants in plain sight: what is sent, where to, and the choice. Every other fact
 * stands in the sections, in full.
 */
export function consentOf(service: ConsentService, model: Model | null, loading = false): Consent {
  const destination = destinationLabel(service);
  const checked = validateEndpoint(destination);
  const host = checked.ok ? checked.url.host : destination;
  const local = checked.ok && isLoopbackHost(checked.url.hostname);
  const name = spokenName(service, host);
  const line = loading && service.saved !== true
    ? t("consentLineLoad")
    : service.type === "claude-code"
      ? t("consentLineClaude")
      : service.type === "chatgpt"
        ? t("consentLineChatgpt")
        : local
          ? t("consentLineLocal")
          : service.key
            ? t("consentLineKey")
            : "";
  return {
    title: t("consentTitle", name),
    intro: [t("consentIntro", name === host ? host : t("popupScoreDestination", name, host)), line].filter((text) => text !== ""),
    parts: [sentPart(model), staysPart(model), listsPart(model), routePart(service, destination, local, model)],
    confirmLabel: loading
      ? t("consentAgreeLoad")
      : service.type === "chatgpt"
        ? t("chatgptContinue")
        : name.length < NAME_ON_BUTTON
          ? t("consentSend", name)
          : t("consentSendThis"),
  };
}

function sentPart(model: Model | null): DialogPart {
  return {
    title: t("consentPartSent"),
    points: [
      t("consentWhat"),
      t("consentAsWritten"),
      t("consentUnknown"),
      ...(model?.settings?.neverSendReplies === false ? consentReplies(model) : []),
      ...consentAccounts(model),
      t("consentPrompt"),
      t("consentBackground"),
      t("consentObservation"),
    ],
  };
}

function staysPart(model: Model | null): DialogPart {
  return {
    title: t("consentPartStays"),
    points: [
      t("consentAttachments"),
      t("consentListed"),
      ...(model?.settings?.neverSendReplies === false ? [] : consentReplies(model)),
      t("consentEncrypted"),
      t("consentRedacted"),
      ...(model?.settings?.forwardUnresolved === "never" ? consentForwards(model) : []),
    ],
  };
}

function listsPart(model: Model | null): DialogPart {
  const never = model?.settings?.forwardUnresolved === "never";
  const forwards = never ? [] : consentForwards(model);
  return {
    title: t("consentPartLists"),
    // Without a forwarding mailbox the exception is named too: one can be set up later, without a question.
    points: [t("consentTest"), t("consentFailed"), ...(forwards.length > 0 || never ? forwards : [t("consentForwardsAny")])],
  };
}

/** Where the mail goes and what is different with this kind of service, with what holds for every one of them. */
function routePart(service: ConsentService, destination: string, local: boolean, model: Model | null): DialogPart {
  const claude = service.type === "claude-code";
  const chatgpt = service.type === "chatgpt";
  const billed = service.key && !local;
  return {
    title: t(claude ? "consentPartClaude" : chatgpt ? "consentPartChatgpt" : billed ? "consentPartCost" : "consentPartRoute"),
    points: [
      t(claude ? "consentClaudeWay" : local ? "consentRouteLocal" : "consentRoute", destination),
      ...(claude ? [t("claudeConsentMore"), t("consentClaudeLimit")] : []),
      ...(chatgpt
        ? [t("consentChatgptLimit"), t("chatgptConsentManage", service.signInHost ?? "", t("signInOpenBrowser")), t("chatgptSignInHints"), t("chatgptRemoveFirst")]
        : []),
      ...(billed ? [t("consentKeyLimit")] : []),
      ...(local ? [] : [t("consentCeiling"), t("consentProvider")]),
      t("consentNext"),
      // The Claude subscription is asked by another add-on and Claude Code: Block Spam makes no request for it.
      ...(claude ? [] : [t("consentProfile")]),
      // A chat model reads the text of the mail: one sentence on what to connect.
      ...(isChatModel(service.type) ? [t("plainModelHint")] : []),
      ...othersDecide(model),
    ],
  };
}

/**
 * The point of a consent dialog that names the accounts whose mail can go to AI services: those protected now or once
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
 * The point of a consent dialog about forwarded mail, with forwarding mailboxes, as the choice under Advanced is now: a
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
 * The point of a consent dialog about replies, as the switches of the AI pane are now: with "Never send replies…" on,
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
 * The point of a consent dialog and of the Privacy part of the AI pane about AI Translator and AI Responder, while one of
 * them is in this Thunderbird: what is said there about mail that stays here holds for Block Spam alone.
 */
export function othersDecide(model: Model | null): string[] {
  const names = model?.status.others ?? [];
  return names.length === 0 ? [] : [names.length === 1 ? t("othersDecideOne", names.join()) : t("othersDecide")];
}
