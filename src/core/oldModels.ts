// Services saved before "(newest)" existed hold the exact id that was the default then. It looks like an id somebody typed,
// so only the known defaults are taken for the choice they stand for, and only once (see AppState.load and the import).

import type { AccessPoint, Effort } from "./types";

/** In front of the key of a family, where a service is set to the newest model of it: "newest:sonnet". */
export const NEWEST_PREFIX = "newest:";

const GPT_FAMILY = /^gpt-\d+(?:\.\d+)?-(astra|sol|terra|luna)$/;

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint.trim()).hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
}

/**
 * The effort to store for a service of an earlier version that has none, or undefined. Version 1.0.6 asked every Claude
 * model for "medium" with an API key, and no other service for any. The newest of a family gets it without being
 * stored; an exact id would now get the default of the API, which can think longer and cost more.
 */
export function effortBefore(service: Pick<AccessPoint, "type" | "model" | "effort">): Effort | undefined {
  return service.type === "anthropic" && service.effort === undefined && service.model.trim() !== "" && !service.model.startsWith(NEWEST_PREFIX) ? "medium" : undefined;
}

/** The model of a service as it is stored now: the newest of a family in place of an old default, any other id as it is. */
export function withoutOldDefault(service: Pick<AccessPoint, "type" | "endpoint" | "model">): string {
  const model = service.model.trim();
  switch (service.type) {
    case "openai-chat": {
      const host = hostOf(service.endpoint);
      if (host === "api.openai.com" && model === "gpt-6-luna") {
        return `${NEWEST_PREFIX}luna`;
      }
      return host === "generativelanguage.googleapis.com" && model === "gemini-4-hydrogen" ? `${NEWEST_PREFIX}hydrogen` : service.model;
    }
    case "anthropic":
      return model === "claude-sonnet-5-5" || model === "claude-sonnet-5-6" ? `${NEWEST_PREFIX}sonnet` : service.model;
    case "claude-code":
      return model === "claude-sonnet-5-6" ? "sonnet" : service.model;
    case "chatgpt": {
      // Block Spam itself put the id here, from the list of the plan. Without one the list could not be read at the sign-in.
      const family = model === "" ? "luna" : GPT_FAMILY.exec(model)?.[1];
      return family === undefined ? service.model : `${NEWEST_PREFIX}${family}`;
    }
    default:
      return service.model;
  }
}
