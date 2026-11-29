// Presets: each fills in the endpoint and a default model of an access point.

import type { AccessPoint, AccessPointType } from "../core/types";
import { ANTHROPIC_MESSAGES_URL } from "./anthropic";
import { CHATGPT_RESPONSES_URL } from "./chatgpt";
import { CHATGPT_ORIGINS } from "./chatgptAuth";
import { sha256Hex } from "./digest";
import { isLoopbackHost, originPattern, validateEndpoint } from "./http";
import { chatRoute } from "./openaiChat";
import { OPENAI_DECISIONS_URL } from "./openaiDecisions";
import { systemOneRoute } from "./systemOne";

/**
 * How the settings page groups the presets, in the order it shows the groups. The groups say how the
 * service is paid for and reached: an API key, a subscription the user already has, or this computer.
 * A subscription is listed only when its provider officially lets other programs sign in with it.
 */
export const PRESET_GROUPS = ["decision", "api", "subscription", "local"] as const;
export type PresetGroup = (typeof PRESET_GROUPS)[number];

export interface Preset {
  /** Also the key of the display name and of the description in the locale file: preset_<id>, presetHint_<id>. */
  id: string;
  type: AccessPointType;
  endpoint: string;
  model: string;
  /** False for local servers, which usually need no key. */
  keyRequired: boolean;
  group: PresetGroup;
  /** Where the user creates the key. Only for services whose address is certain. */
  keyUrl?: string;
  /** The service's own description of what the preset uses. */
  docsUrl?: string;
}

export const CLOUDFLARE_ACCOUNT_PLACEHOLDER = "<account id>";

export const PRESETS: readonly Preset[] = [
  {
    id: "jev",
    type: "systemone",
    endpoint: "https://api.typesafe.ai/v1/systemone",
    model: "jev-latest",
    keyRequired: true,
    group: "decision",
    docsUrl: "https://docs.typesafe.ai/api/system-one.md",
  },
  {
    id: "openrouter-decisions",
    type: "systemone",
    endpoint: "https://openrouter.ai/api/alpha/decisions",
    model: "~typesafe/jev-latest",
    keyRequired: true,
    group: "decision",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "cloudflare-clef",
    type: "systemone",
    endpoint: `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_PLACEHOLDER}/ai/run/@cf/cloudflare/clef`,
    model: "clef",
    keyRequired: true,
    group: "decision",
    docsUrl: "https://developers.cloudflare.com/workers-ai/models/clef/",
  },
  {
    id: "local-systemone",
    type: "systemone",
    endpoint: "http://localhost:8000/v1/systemone",
    model: "",
    keyRequired: false,
    group: "local",
    docsUrl: "https://github.com/rkinas/basal",
  },
  {
    id: "openai-decisions",
    type: "openai-decisions",
    endpoint: OPENAI_DECISIONS_URL,
    model: "gpt-6-luna",
    keyRequired: true,
    group: "decision",
    keyUrl: "https://platform.openai.com/api-keys",
    docsUrl: "https://developers.openai.com/api/docs/guides/decisions",
  },
  {
    id: "openai",
    type: "openai-chat",
    endpoint: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    keyRequired: true,
    group: "api",
    keyUrl: "https://platform.openai.com/api-keys",
  },
  {
    id: "anthropic",
    type: "anthropic",
    endpoint: ANTHROPIC_MESSAGES_URL,
    model: "claude-sonnet-5-5",
    keyRequired: true,
    group: "api",
    keyUrl: "https://console.anthropic.com/settings/keys",
    // The monthly API credit of Claude Max, Ultra and Team is spent with such a key. It is no sign-in with a plan,
    // so this entry is not among the subscriptions.
    docsUrl: "https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans",
  },
  {
    id: "gemini",
    type: "openai-chat",
    endpoint: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-4-hydrogen",
    keyRequired: true,
    group: "api",
    keyUrl: "https://aistudio.google.com/apikey",
  },
  {
    id: "openrouter",
    type: "openai-chat",
    endpoint: "https://openrouter.ai/api/v1",
    model: "openai/gpt-6-luna",
    keyRequired: true,
    group: "api",
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    id: "ollama",
    type: "openai-chat",
    endpoint: "http://localhost:11434/v1",
    model: "qwen3:8b",
    keyRequired: false,
    group: "local",
  },
  {
    id: "lmstudio",
    type: "openai-chat",
    endpoint: "http://localhost:1234/v1",
    model: "",
    keyRequired: false,
    group: "local",
  },
  {
    id: "custom",
    type: "openai-chat",
    endpoint: "",
    model: "",
    keyRequired: false,
    group: "api",
  },
  {
    id: "chatgpt",
    type: "chatgpt",
    endpoint: CHATGPT_RESPONSES_URL,
    model: "",
    keyRequired: false,
    group: "subscription",
    docsUrl: "https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites",
  },
];

/** Types whose endpoint is fixed by the provider and cannot be edited. */
export const FIXED_ENDPOINTS: Partial<Record<AccessPointType, string>> = {
  "openai-decisions": OPENAI_DECISIONS_URL,
  anthropic: ANTHROPIC_MESSAGES_URL,
  chatgpt: CHATGPT_RESPONSES_URL,
};

/**
 * The host permissions the requests of an access point need: the host it really
 * contacts (the fixed endpoint of a provider-bound type), both OpenAI hosts for the
 * ChatGPT plan. Null when the address is not valid.
 */
export function requiredOrigins(point: Pick<AccessPoint, "type" | "endpoint">): string[] | null {
  if (point.type === "chatgpt") {
    return [...CHATGPT_ORIGINS];
  }
  const checked = validateEndpoint(FIXED_ENDPOINTS[point.type] ?? point.endpoint);
  return checked.ok ? [originPattern(checked.url)] : null;
}

/**
 * The address the scoring request of an access point is posted to, built by its adapter: <address>/chat/completions
 * for a chat service, the address as written for a decision model, the fixed address of a provider-bound type. The
 * consent dialog names it, the agreement holds it (see destinationOf) and the request goes to it. Null when the address
 * is not valid.
 */
export function routeOf(point: Pick<AccessPoint, "type" | "endpoint">): string | null {
  const fixed = FIXED_ENDPOINTS[point.type];
  if (fixed !== undefined) {
    return fixed;
  }
  return point.type === "openai-chat" ? chatRoute(point.endpoint) : point.type === "systemone" ? systemOneRoute(point.endpoint) : null;
}

/**
 * What the user agrees to in the consent dialog for an access point whose address can be edited: its type and the
 * route its request really takes (routeOf), for example "openai-chat http://localhost:11434/v1/chat/completions". The
 * type counts, because the dialog of an LLM says what to connect and that of a decision model does not, so a service of
 * another type at the same route needs its own agreement. A query, which only an older or an imported address can
 * hold, counts by its SHA-256 digest, so that no key that may stand in it is stored here. Null for a provider-bound
 * type, whose address is fixed (its host permission is then the whole record of consent), and for an address that is
 * not valid.
 */
export function destinationOf(point: Pick<AccessPoint, "type" | "endpoint">): string | null {
  if (FIXED_ENDPOINTS[point.type] !== undefined) {
    return null;
  }
  const route = routeOf(point);
  if (route === null) {
    return null;
  }
  const url = new URL(route);
  const site = `${url.protocol}//${url.host}${url.pathname}`;
  return `${point.type} ${url.search === "" ? site : `${site}?sha256=${sha256Hex(url.search)}`}`;
}

/** True for an agreement in the form destinationOf writes, which names the type first. */
export function isTypedDestination(destination: string): boolean {
  return /^[a-z-]+ \S+$/.test(destination);
}

/**
 * The forms in which earlier versions stored the agreement to the address of an access point: without its type, the
 * address of a chat service without /chat/completions, a query or a fragment by the digest of both, a path "/" as
 * none; and, before routes (`former`), scheme, host, port and path without trailing slashes, only for an address
 * without a query or a fragment. An agreement carries over from them once, to the type and the real route of the
 * access point (see loadApprovals in the background).
 */
export function earlierDestinationsOf(point: Pick<AccessPoint, "type" | "endpoint">, former: boolean): string[] {
  const checked = validateEndpoint(point.endpoint);
  if (FIXED_ENDPOINTS[point.type] !== undefined || !checked.ok) {
    return [];
  }
  const chat = point.type === "openai-chat";
  const forms: string[] = [];
  try {
    const url = new URL(chat ? point.endpoint.trim().replace(/\/+$/, "") : point.endpoint.trim());
    const site = `${url.protocol}//${url.host}`;
    const rest = url.search + url.hash;
    forms.push(
      rest !== ""
        ? `${site}${url.pathname}?sha256=${sha256Hex(rest)}`
        : `${site}${chat ? url.pathname.replace(/\/+$/, "") : url.pathname === "/" ? "" : url.pathname}`,
    );
  } catch {
    return [];
  }
  if (former && checked.url.search === "" && checked.url.hash === "" && !/[?#]/.test(point.endpoint)) {
    forms.push(`${checked.url.protocol}//${checked.url.host}${checked.url.pathname.replace(/\/+$/, "")}`);
  }
  return forms;
}

/**
 * What the consent dialog names as the place the mail goes to: the address the request is posted to (routeOf), its
 * scheme, host, port, path and the query of an older address included.
 */
export function destinationLabel(point: Pick<AccessPoint, "type" | "endpoint">): string {
  return routeOf(point) ?? point.endpoint.trim();
}

/** The origin (scheme, host and port) of an address, or null when it is not valid. */
export function endpointOrigin(endpoint: string): string | null {
  const checked = validateEndpoint(endpoint);
  return checked.ok ? checked.url.origin : null;
}

/**
 * The key an edited service uses: the one sent with the request, otherwise the stored key, but only for the origin
 * it was entered for. A stored key never goes to another scheme, host or port.
 */
export function keyFor(existing: Pick<AccessPoint, "type" | "endpoint" | "apiKey"> | null, endpoint: string, newKey: string | null): string {
  if (newKey !== null && newKey.trim() !== "") {
    return newKey.trim();
  }
  if (existing === null) {
    return "";
  }
  const before = endpointOrigin(FIXED_ENDPOINTS[existing.type] ?? existing.endpoint);
  return before !== null && before === endpointOrigin(FIXED_ENDPOINTS[existing.type] ?? endpoint) ? existing.apiKey.trim() : "";
}

/**
 * True when a service that had a key moves to another origin that is not on this computer without a new key: Save
 * then asks for the key of the new host, because the stored one stays behind.
 */
export function keyLeftBehind(existing: Pick<AccessPoint, "type" | "endpoint" | "apiKey"> | null, endpoint: string, newKey: string | null): boolean {
  if (existing === null || existing.apiKey === "" || keyFor(existing, endpoint, newKey) !== "") {
    return false;
  }
  const checked = validateEndpoint(endpoint);
  return !(checked.ok && isLoopbackHost(checked.url.hostname));
}

/**
 * True when an address holds a part that can carry a credential: a user name, a password, a query or a fragment. The
 * address is exported, so Save refuses such a part in an address that is new or changed; a key belongs in the key
 * field. A stored address that stays as it was keeps working, and so does an import of it.
 */
export function addressHoldsSecret(endpoint: string): boolean {
  const checked = validateEndpoint(endpoint);
  if (!checked.ok) {
    return checked.reason === "secret";
  }
  return checked.url.search !== "" || checked.url.hash !== "" || /[?#]/.test(endpoint);
}

/** The problems of Save: those of the definition, a key left behind at another host, and a secret in a new address. */
export function saveProblems(
  definition: AccessPointDefinition,
  existing: Pick<AccessPoint, "type" | "endpoint" | "apiKey"> | null,
  newKey: string | null,
): DefinitionProblem[] {
  const problems = checkDefinition(definition, keyFor(existing, definition.endpoint, newKey) !== "");
  if (keyLeftBehind(existing, definition.endpoint, newKey) && !problems.includes("key-missing")) {
    problems.push("key-missing");
  }
  const changed = existing === null || existing.endpoint.trim() !== definition.endpoint;
  if (changed && addressHoldsSecret(definition.endpoint) && !problems.some((problem) => problem.startsWith("endpoint-"))) {
    problems.push("endpoint-secret");
  }
  return problems;
}

/** Types that cannot work without an API key. */
export const KEY_REQUIRED_TYPES: readonly AccessPointType[] = ["openai-decisions", "anthropic"];

export type DefinitionProblem =
  | "name-missing"
  | "endpoint-invalid"
  | "endpoint-insecure"
  | "endpoint-placeholder"
  | "endpoint-secret"
  | "model-missing"
  | "key-missing";

/** The editable part of an access point. */
export interface AccessPointDefinition {
  type: AccessPointType;
  name: string;
  enabled: boolean;
  endpoint: string;
  model: string;
}

/** Applies fixed endpoints and trims fields. */
export function normalizeDefinition(definition: AccessPointDefinition): AccessPointDefinition {
  return {
    type: definition.type,
    name: definition.name.trim(),
    enabled: definition.enabled,
    endpoint: FIXED_ENDPOINTS[definition.type] ?? definition.endpoint.trim(),
    model: definition.model.trim(),
  };
}

/** Checks a definition before it is saved. Returns the problems found. */
export function checkDefinition(definition: AccessPointDefinition, hasKey: boolean): DefinitionProblem[] {
  const problems: DefinitionProblem[] = [];
  if (definition.name.trim() === "") {
    problems.push("name-missing");
  }
  if (/[<>]/.test(definition.endpoint)) {
    problems.push("endpoint-placeholder");
  } else {
    const endpoint = validateEndpoint(definition.endpoint);
    if (!endpoint.ok) {
      problems.push(endpoint.reason === "insecure" ? "endpoint-insecure" : endpoint.reason === "secret" ? "endpoint-secret" : "endpoint-invalid");
    }
  }
  const modelOptional = definition.type === "systemone" || definition.type === "chatgpt";
  if (!modelOptional && definition.model.trim() === "") {
    problems.push("model-missing");
  }
  if (KEY_REQUIRED_TYPES.includes(definition.type) && !hasKey) {
    problems.push("key-missing");
  }
  return problems;
}

/**
 * Checks an access point definition from an import file with the checks of Save,
 * without the key, which is never exported. The endpoint of a provider-bound type is
 * fixed first, so a file cannot name another host for it. An address with a query or
 * a fragment, which Save no longer takes in a new address, arrives switched off: the
 * user reviews it in the editor, whose Save shows the route in the consent dialog.
 */
export function checkImportedDefinition(definition: AccessPointDefinition): {
  definition: AccessPointDefinition;
  problems: DefinitionProblem[];
} {
  const normalized = normalizeDefinition(definition);
  const reviewed = addressHoldsSecret(normalized.endpoint) ? { ...normalized, enabled: false } : normalized;
  return { definition: reviewed, problems: checkDefinition(reviewed, true) };
}

export function newAccessPoint(id: string, definition: AccessPointDefinition, apiKey: string): AccessPoint {
  const normalized = normalizeDefinition(definition);
  return {
    id,
    ...normalized,
    apiKey,
    auth: null,
    cooldownUntil: 0,
    needsAttention: false,
    lastError: "",
  };
}
