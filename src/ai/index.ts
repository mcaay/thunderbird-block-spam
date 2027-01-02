// The adapter registry: one scoring operation per access point type.

import { DIAGNOSTICS, isModelRefusal, permissionDiagnostic } from "../core/diagnostics";
import { SendCancelled } from "../core/ports";
import type { AiPort } from "../core/ports";
import { AccessPointError, requestOf, sameRequest } from "../core/chain";
import type { AccessPoint, ChatGptAuth } from "../core/types";
import { listAnthropicModels, scoreAnthropic } from "./anthropic";
import { listChatGptModels, scoreChatGpt } from "./chatgpt";
import { reachedClaude, scoreClaudeCode } from "./claudeCode";
import type { AskClaude } from "./claudeCode";
import type { FetchLike } from "./http";
import { validateEndpoint } from "./http";
import { effortOf, exactModel, newestIn, wantsNewest } from "./newest";
import { listOpenAiChatModels, scoreOpenAiChat } from "./openaiChat";
import type { ModelOption } from "./openaiChat";
import { scoreOpenAiDecisions } from "./openaiDecisions";
import { destinationOf, requiredOrigins } from "./presets";
import { scoreSystemOne } from "./systemOne";

interface AiDeps {
  fetch: FetchLike;
  /** Sends a question to the add-on that asks the Claude subscription, see claudeCode.ts. */
  askClaude: AskClaude;
  now: () => number;
  /** So many seconds every service is waited for, as the user set it: for mail and for a test alike. */
  answerSeconds: () => number;
  /** Stores the access points, including renewed sign-in tokens. */
  persist: () => Promise<void>;
  /**
   * True when this computer granted the host permission for a match pattern such as https://api.openai.com/*. A lookup
   * that fails rejects, and is for mail what it is for maySendMail: nothing is sent now.
   */
  hasHostPermission: (pattern: string) => Promise<boolean>;
  /**
   * False where Thunderbird has data collection permissions and the two permissions to send mail (personal
   * communications and personally identifying information) are not both granted, unless the services were agreed to
   * before Thunderbird asked for them. Asked before and right before each request that carries the mail. A lookup that
   * fails rejects: then nothing is sent now (SendCancelled), and the message is tried later.
   */
  maySendMail: () => Promise<boolean>;
  /**
   * True when the user agreed in the consent dialog to this exact destination (see destinationOf), for the types
   * whose address can be edited. A host permission covers every port and path of a host; this does not.
   */
  destinationApproved: (destination: string) => boolean;
  /** Ends a session a renewal got after its sign-in had ended, see ChatGptDeps.endSession. */
  endSession?: (point: AccessPoint, session: Pick<ChatGptAuth, "clientId" | "refreshToken">) => Promise<boolean>;
  /** Waits while a replacing import holds the sign-ins, see ChatGptDeps.signInsKnown. */
  signInsKnown?: () => Promise<void>;
}

export interface Ai extends AiPort {
  /** Models an access point offers. Empty for types without a model list. */
  listModels(point: AccessPoint): Promise<ModelOption[]>;
  /** One request with the model as it is known now; `score` goes back to the last model that worked when a new one fails. */
  scoreOnce: AiPort["score"];
}

/** The list of models is read at most once a day for a service set to the newest of a family, and an hour after it could not be read or did not name the family. */
const NEWEST_EVERY_MS = 24 * 60 * 60 * 1000;
const NEWEST_AGAIN_MS = 60 * 60 * 1000;

export function createAi(deps: AiDeps): Ai {
  /** The look-ups of the newest model that run, by the id of the service. */
  const reading = new Map<string, Promise<void>>();

  /**
   * Looks up the newest model of the family a service is set to, in the service's own list. It runs after a request with
   * mail, at a host the user agreed to for this service, and carries nothing of the mail. A failure changes nothing. A
   * service without its sign-in has no list, and nothing is stored for it: it may be taken out only for a moment.
   * One look-up runs at a time per service: another one waits for it, and then reads the list only when it is due still.
   */
  async function refreshNewest(point: AccessPoint): Promise<void> {
    for (let running = reading.get(point.id); running !== undefined; running = reading.get(point.id)) {
      await running.catch(() => undefined);
    }
    const family = point.model.slice(point.model.indexOf(":") + 1);
    const known = point.newest?.family === family ? point.newest : undefined;
    if (!wantsNewest(point) || (point.type === "chatgpt" && point.auth === null) || (known !== undefined && deps.now() - known.at < NEWEST_EVERY_MS)) {
      return;
    }
    const running = readNewest(point, family, known).finally(() => reading.delete(point.id));
    reading.set(point.id, running);
    await running;
  }

  async function readNewest(point: AccessPoint, family: string, known: AccessPoint["newest"]): Promise<void> {
    const fields = requestOf(point);
    const fixed: AccessPoint = { ...point, ...fields };
    const current = exactModel(point);
    let found: string | null = null;
    let at = deps.now();
    try {
      await checkConsent();
      await checkAccess(fixed, false);
      const ids =
        point.type === "chatgpt"
          ? (await listChatGptModels(point, deps)).map((model) => model.id)
          : point.type === "anthropic"
            ? await listAnthropicModels(fixed, deps)
            : (await listOpenAiChatModels(fixed, deps)).map((model) => model.id);
      found = newestIn(point, point.model, ids);
      if (found === null) {
        // A list without the family says nothing about its newest model: it is read again as if it could not be read.
        at -= NEWEST_EVERY_MS - NEWEST_AGAIN_MS;
      }
    } catch {
      at -= NEWEST_EVERY_MS - NEWEST_AGAIN_MS;
    }
    if (!sameRequest(point, fields)) {
      return;
    }
    const last = found === null || found === current ? known?.last : current;
    point.newest = { family, id: found ?? current, at, ...(last === undefined ? {} : { last }) };
    await deps.persist();
  }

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
      let granted: boolean;
      try {
        granted = await deps.hasHostPermission(origin);
      } catch (error) {
        // Thunderbird could not say what is granted, which is no failure of the service: the message waits (see
        // checkConsent), and no other service gets it instead.
        throw mail ? new SendCancelled("permissions") : error;
      }
      if (!granted) {
        throw new AccessPointError("auth", permissionDiagnostic(origin));
      }
    }
    // Mail to an address the user can edit goes to exactly the place agreed to: another port or path of an allowed
    // host, as an import can bring, needs the consent dialog first. The remedy is the same: edit the service and press
    // Save. Loading the models sends no mail and needs only the host.
    const destination = mail ? destinationOf(point) : null;
    if (destination !== null && !deps.destinationApproved(destination)) {
      throw new AccessPointError("auth", permissionDiagnostic(origins[0] ?? point.endpoint));
    }
  }

  /** Asked before every request: nothing is sent once the user withdrew a permission in Thunderbird. */
  async function checkConsent(): Promise<void> {
    let allowed: boolean;
    try {
      allowed = await deps.maySendMail();
    } catch {
      // Thunderbird could not say what is granted: nothing is sent now, and the message is tried again later.
      throw new SendCancelled("permissions");
    }
    if (!allowed) {
      throw new AccessPointError("auth", DIAGNOSTICS.consentWithdrawn);
    }
  }

  return {
    async score(point, prompt, payload, guard, cap) {
      const used = exactModel(point);
      const fields = requestOf(point);
      try {
        const score = await this.scoreOnce(point, prompt, payload, guard, cap);
        if (point.newest?.id === used) {
          // The newest model answered: nothing needs the one before it any more.
          delete point.newest.last;
        }
        return score;
      } catch (error) {
        const refused = error instanceof AccessPointError && isModelRefusal(error.message);
        if (!wantsNewest(point) || !(refused || (error instanceof AccessPointError && (error.kind === "setup" || error.kind === "auth")))) {
          throw error;
        }
        const last = point.newest?.last;
        if (exactModel(point) === used && point.newest?.id !== used && refused) {
          // The list of this service was never read, and the model Block Spam knows is not in it: an older one of the
          // family may be. A look-up that another message started is waited for.
          await refreshNewest(point).catch(() => undefined);
        } else if (last !== undefined && point.newest?.id === used) {
          // A model that was just found does not answer (it is unknown here, not in the plan, or takes the request in
          // another form): the last one that worked goes on, and the list is read again after a day.
          point.newest = { family: point.newest.family, id: last, at: deps.now() };
          await deps.persist();
        }
        // Another message, asked about at the same time, may have found the model that works meanwhile. A service that
        // was edited since is not asked with it.
        if (exactModel(point) === used || !sameRequest(point, fields)) {
          throw error;
        }
        return await this.scoreOnce(point, prompt, payload, guard, cap);
      } finally {
        void refreshNewest(point).catch(() => undefined);
      }
    },
    async scoreOnce(point, prompt, payload, guard, cap) {
      // The request is read before anything is awaited: the checks below are about it, and it is what is sent. The
      // ChatGPT plan renews its sign-in in the service itself, so it gets the service, with the same check.
      const fields = requestOf(point);
      // Worked out here, before the family gives way to the exact model: the settings page shows the same effort.
      const effort = effortOf(point);
      const fixed: AccessPoint = { ...point, ...fields, model: exactModel(point), ...(effort === undefined ? {} : { effort }) };
      const changed = (): boolean => !sameRequest(point, fields);
      if (fixed.model !== "") {
        guard?.names?.(fixed.model);
      }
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
        answerMs: deps.answerSeconds() * 1000,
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
            const allowed = await guard.beforeSend(async () => {
              await checks();
              checked = true;
            });
            go = allowed && checked;
            if (allowed && (!checked || changed())) {
              await guard.calledOff?.();
              return false;
            }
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
        // The same for the one question to the other add-on that carries the mail.
        askClaude: async (question: Parameters<AskClaude>[0]): Promise<unknown> => {
          const carries = letGo && question.input !== "";
          if (carries) {
            letGo = false;
            guard?.sending?.();
          }
          const answer = await deps.askClaude(question);
          if (carries && reachedClaude(answer)) {
            guard?.answered?.();
          }
          return answer;
        },
      };
      try {
        switch (fixed.type) {
          case "systemone":
            return await scoreSystemOne(fixed, prompt, payload, send);
          case "openai-decisions":
            return await scoreOpenAiDecisions(fixed, prompt, payload, send);
          case "openai-chat":
            return await scoreOpenAiChat(fixed, prompt, payload, send, cap);
          case "anthropic":
            return await scoreAnthropic(fixed, prompt, payload, send);
          case "chatgpt":
            return await scoreChatGpt(point, prompt, payload, send);
          case "claude-code":
            return await scoreClaudeCode(fixed, prompt, payload, send);
        }
      } finally {
        if (letGo) {
          // Let go, and then called off by the adapter, because its sign-in was renewed or ended meanwhile: nothing of it left.
          letGo = false;
          await guard?.calledOff?.();
        }
      }
    },
    async listModels(point) {
      if (point.type === "chatgpt") {
        await checkAccess(point, false);
        return listChatGptModels(point, deps);
      }
      if (point.type === "openai-chat" && validateEndpoint(point.endpoint).ok) {
        // The address and the key are read together: the key goes only to the host that was checked.
        const fixed: AccessPoint = { ...point, ...requestOf(point) };
        await checkAccess(fixed, false);
        return listOpenAiChatModels(fixed, deps);
      }
      return [];
    },
  };
}

