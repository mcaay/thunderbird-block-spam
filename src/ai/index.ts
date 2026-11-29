// The adapter registry: one scoring operation per access point type.

import { DIAGNOSTICS, permissionDiagnostic } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import { SendCancelled } from "../core/ports";
import type { AiPort } from "../core/ports";
import type { AccessPoint } from "../core/types";
import { scoreAnthropic } from "./anthropic";
import { listChatGptModels, scoreChatGpt } from "./chatgpt";
import type { FetchLike } from "./http";
import { validateEndpoint } from "./http";
import { listOpenAiChatModels, scoreOpenAiChat } from "./openaiChat";
import type { ModelOption } from "./openaiChat";
import { scoreOpenAiDecisions } from "./openaiDecisions";
import { destinationOf, requiredOrigins } from "./presets";
import { scoreSystemOne } from "./systemOne";

export interface AiDeps {
  fetch: FetchLike;
  now: () => number;
  /** Stores the access points, including renewed sign-in tokens. */
  persist: () => Promise<void>;
  /** True when this computer granted the host permission for a match pattern such as https://api.openai.com/*. */
  hasHostPermission: (pattern: string) => Promise<boolean>;
  /**
   * False where Thunderbird has data collection permissions and the two permissions to send mail (personal
   * communications and personally identifying information) are not both granted, unless the services were agreed to
   * before Thunderbird asked for them. Asked before and right before each request that carries the mail. A lookup that
   * fails rejects: then nothing is sent now (SendCancelled), and the message is tried later.
   */
  maySendMail?: () => Promise<boolean>;
  /**
   * True when the user agreed in the consent dialog to this exact destination (see destinationOf), for the types
   * whose address can be edited. A host permission covers every port and path of a host; this does not.
   */
  destinationApproved?: (destination: string) => boolean;
}

export interface Ai extends AiPort {
  /** Models an access point offers. Empty for types without a model list. */
  listModels(point: AccessPoint): Promise<ModelOption[]>;
}

/**
 * The fields a request of an access point is made of: its type, address, key and model. A request reads them once,
 * before anything is awaited, and is sent only while the service still holds them all, so that an edit saved while
 * the request was prepared (another address with another key) never pairs the key of one address with another one.
 */
function requestFields(point: AccessPoint): Pick<AccessPoint, "type" | "endpoint" | "apiKey" | "model"> {
  return { type: point.type, endpoint: point.endpoint, apiKey: point.apiKey, model: point.model };
}

function sameFields(a: Pick<AccessPoint, "type" | "endpoint" | "apiKey" | "model">, b: Pick<AccessPoint, "type" | "endpoint" | "apiKey" | "model">): boolean {
  return a.type === b.type && a.endpoint === b.endpoint && a.apiKey === b.apiKey && a.model === b.model;
}

export function createAi(deps: AiDeps): Ai {
  /**
   * The host permission is the record of the user's consent on this computer: it is
   * granted only by saving the access point after the consent dialog. Nothing is sent
   * to a host without it, also when a server would answer a request without it.
   */
  async function checkAccess(point: AccessPoint, mail: boolean): Promise<void> {
    // Endpoints on loopback addresses may use http, all others must use https.
    const origins = requiredOrigins(point);
    if (origins === null) {
      throw new AccessPointError("transient", DIAGNOSTICS.endpointInvalid);
    }
    for (const origin of origins) {
      if (!(await deps.hasHostPermission(origin))) {
        throw new AccessPointError("auth", permissionDiagnostic(origin));
      }
    }
    // Mail to an address the user can edit goes to exactly the place agreed to: another port or path of an allowed
    // host, as an import can bring, needs the consent dialog first. The remedy is the same: edit the service and press
    // Save. Loading the models sends no mail and needs only the host.
    const destination = mail ? destinationOf(point) : null;
    if (destination !== null && deps.destinationApproved !== undefined && !deps.destinationApproved(destination)) {
      throw new AccessPointError("auth", permissionDiagnostic(origins[0] ?? destination));
    }
  }

  /** Asked before every request: nothing is sent once the user withdrew a permission in Thunderbird. */
  async function checkConsent(): Promise<void> {
    if (deps.maySendMail === undefined) {
      return;
    }
    let allowed: boolean;
    try {
      allowed = await deps.maySendMail();
    } catch {
      // Thunderbird could not say what is granted: nothing is sent now, and the message is tried again later.
      throw new SendCancelled();
    }
    if (!allowed) {
      throw new AccessPointError("auth", DIAGNOSTICS.consentWithdrawn);
    }
  }

  return {
    async score(point, prompt, payload, guard) {
      // The request is read before anything is awaited: the checks below are about it, and it is what is sent. The
      // ChatGPT plan renews its sign-in in the service itself, so it gets the service, with the same check.
      const fields = requestFields(point);
      const fixed: AccessPoint = { ...point, ...fields };
      const changed = (): boolean => !sameFields(point, fields);
      // Asked first, so that nothing is prepared for a request that may not go, a renewed sign-in for example.
      await checkConsent();
      await checkAccess(fixed, true);
      const checks = async (): Promise<void> => {
        await checkConsent();
        await checkAccess(fixed, true);
      };
      /** True from the moment a request was let go until it is handed to the network. */
      let letGo = false;
      // And again right before each request that carries the mail, a resend after a renewed sign-in and a test of
      // selected messages included, in this order: the caller reserves the request, then consent and the grants are
      // checked, then the caller checks its own state and this layer that the request is still the one read and
      // checked, with nothing awaited after the last check. A permission withdrawn while the reservation was stored
      // stops the request, and a service edited meanwhile sends nothing (the message is tried again later), so that
      // the key of one address is never sent with another one. The request then goes with what was read and checked.
      const send = {
        ...deps,
        beforeSend: async (): Promise<boolean> => {
          letGo = false;
          if (changed()) {
            // Edited while the request was prepared (a renewed sign-in, for example): nothing is reserved for it.
            return false;
          }
          let go = true;
          if (guard === undefined) {
            await checks();
          } else {
            let checked = false;
            go = await guard.beforeSend(async () => {
              await checks();
              checked = true;
            });
            go &&= checked;
          }
          letGo = go && !changed();
          return letGo;
        },
        // The caller is told when the request it let go leaves, and when the service answered it: only then did the
        // service get the mail. A request whose connection fails (a network error, a timeout) gets no answer.
        fetch: async (input: string, init?: RequestInit): Promise<Response> => {
          const carries = letGo;
          letGo = false;
          if (carries) {
            guard?.sending?.();
          }
          const response = await deps.fetch(input, init);
          if (carries) {
            guard?.answered?.();
          }
          return response;
        },
      };
      switch (fixed.type) {
        case "systemone":
          return scoreSystemOne(fixed, prompt, payload, send);
        case "openai-decisions":
          return scoreOpenAiDecisions(fixed, prompt, payload, send);
        case "openai-chat":
          return scoreOpenAiChat(fixed, prompt, payload, send);
        case "anthropic":
          return scoreAnthropic(fixed, prompt, payload, send);
        case "chatgpt":
          return scoreChatGpt(point, prompt, payload, send);
      }
    },
    async listModels(point) {
      if (point.type === "chatgpt") {
        await checkAccess(point, false);
        return listChatGptModels(point, deps);
      }
      if (point.type === "openai-chat" && validateEndpoint(point.endpoint).ok) {
        // The address and the key are read together: the key goes only to the host that was checked.
        const fixed: AccessPoint = { ...point, ...requestFields(point) };
        await checkAccess(fixed, false);
        return listOpenAiChatModels(fixed, deps);
      }
      return [];
    },
  };
}

