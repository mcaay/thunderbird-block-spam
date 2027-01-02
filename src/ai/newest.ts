// "Sonnet (newest)", "Luna (newest)": a choice of a family of models instead of one model, so that nobody has to know
// what the newest one is called, and no new version of Block Spam is needed when one comes out.
//
// The Claude subscription takes the name of a family itself ("sonnet"): Claude Code finds the newest. Every other service
// gets an exact id. It comes from the service's own list of models, read at most once a day (see refreshNewest in
// index.ts), and from the ids below until the list was read.

import { NEWEST_PREFIX } from "../core/oldModels";
import { EFFORTS } from "../core/types";
import type { AccessPoint, Effort } from "../core/types";

interface Family {
  key: string;
  name: string;
  /** Used until the list of models was read, and when it cannot be. */
  builtIn: string;
  /** The efforts its models take, by the maker's own page. */
  efforts: readonly Effort[];
  /** What a request carries until the user chose an effort: the maker's own default. */
  effort: Effort;
}

interface Maker {
  families: readonly Family[];
  /** The efforts offered for an exact id of no known family: some take fewer, and say so at the test. */
  efforts: readonly Effort[];
  /** The family the owner recommends for spam, together with the effort Medium. */
  recommended?: string;
  /** The version of an id of this family, or null for another model: a preview, a dated snapshot and a special variant are others. */
  version: (id: string, family: string) => readonly number[] | null;
  modelsUrl: string;
}

const numbers = (match: RegExpExecArray | null): readonly number[] | null => (match === null ? null : match.slice(1).map((part) => Number(part ?? 0)));

const LOW_TO_HIGH: readonly Effort[] = ["low", "medium", "high"];
const LOW_TO_XHIGH: readonly Effort[] = [...LOW_TO_HIGH, "xhigh"];
const LOW_TO_MAX: readonly Effort[] = [...LOW_TO_XHIGH, "max"];
const NONE_TO_XHIGH: readonly Effort[] = ["none", ...LOW_TO_XHIGH];

const CLAUDE: Maker = {
  efforts: LOW_TO_MAX,
  families: [
    { key: "fable", name: "Fable", builtIn: "claude-fable-5-2", efforts: LOW_TO_MAX, effort: "medium" },
    { key: "opus", name: "Opus", builtIn: "claude-opus-5-6", efforts: LOW_TO_MAX, effort: "medium" },
    { key: "sonnet", name: "Sonnet", builtIn: "claude-sonnet-5-6", efforts: LOW_TO_MAX, effort: "medium" },
    { key: "haiku", name: "Haiku", builtIn: "claude-haiku-5-5", efforts: LOW_TO_MAX, effort: "medium" },
  ],
  version: (id, family) => numbers(new RegExp(`^claude-${family}-(\\d{1,2})(?:-(\\d{1,2}))?$`).exec(id)),
  recommended: "sonnet",
  modelsUrl: "https://platform.claude.com/docs/en/about-claude/models/overview",
};

/** With an API key. Chat Completions takes no Max, and only Luna and Terra take None. */
const OPENAI: Maker = {
  efforts: NONE_TO_XHIGH,
  families: [
    { key: "astra", name: "Astra", builtIn: "gpt-6.3-astra", efforts: LOW_TO_XHIGH, effort: "medium" },
    { key: "sol", name: "Sol", builtIn: "gpt-6.2-sol", efforts: LOW_TO_XHIGH, effort: "medium" },
    { key: "terra", name: "Terra", builtIn: "gpt-6.1-terra", efforts: NONE_TO_XHIGH, effort: "medium" },
    { key: "luna", name: "Luna", builtIn: "gpt-6-luna", efforts: NONE_TO_XHIGH, effort: "medium" },
  ],
  version: (id, family) => numbers(new RegExp(`^gpt-(\\d+)(?:\\.(\\d+))?-${family}$`).exec(id)),
  recommended: "luna",
  modelsUrl: "https://developers.openai.com/api/docs/models",
};

/** The ChatGPT plan, by the catalog of Codex. */
const CHATGPT: Maker = { ...OPENAI, efforts: LOW_TO_MAX, families: OPENAI.families.map((family) => ({ ...family, efforts: LOW_TO_MAX })) };

const GEMINI: Maker = {
  efforts: LOW_TO_XHIGH,
  families: [
    { key: "carbon", name: "Carbon", builtIn: "gemini-4-carbon", efforts: LOW_TO_HIGH, effort: "medium" },
    { key: "neon", name: "Neon", builtIn: "gemini-4-neon", efforts: LOW_TO_XHIGH, effort: "high" },
    { key: "helium", name: "Helium", builtIn: "gemini-helium", efforts: ["minimal", ...LOW_TO_XHIGH], effort: "high" },
    { key: "hydrogen", name: "Hydrogen", builtIn: "gemini-4-hydrogen", efforts: LOW_TO_XHIGH, effort: "high" },
  ],
  version: (id, family) => numbers(new RegExp(`^gemini(?:-(\\d+)(?:\\.(\\d+))?)?-${family}$`).exec(id)),
  modelsUrl: "https://ai.google.dev/gemini-api/docs/models",
};

type Service = Pick<AccessPoint, "type" | "endpoint">;

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint.trim()).hostname.replace(/\.$/, "");
  } catch {
    return "";
  }
}

/** The maker whose families a service offers. Null for a service with models of many makers, a local one and a decision model. */
function makerOf(service: Service): Maker | null {
  switch (service.type) {
    case "anthropic":
    case "claude-code":
      return CLAUDE;
    case "chatgpt":
      return CHATGPT;
    case "openai-chat": {
      const host = hostOf(service.endpoint);
      return host === "api.openai.com" ? OPENAI : host === "generativelanguage.googleapis.com" ? GEMINI : null;
    }
    default:
      return null;
  }
}

/** The families of a service with the value each is stored as, or null when the service has none. */
export function familiesOf(service: Service): { value: string; name: string; builtIn: string }[] | null {
  const maker = makerOf(service);
  return maker?.families.map((family) => ({ value: familyValue(service, family.key), name: family.name, builtIn: family.builtIn })) ?? null;
}

/** The page where the maker lists its models. */
export function modelsPage(service: Service): string | null {
  return makerOf(service)?.modelsUrl ?? null;
}

/** The choice the owner recommends for spam: a family, as a service stores it, and an effort. Null where there is none. */
export function recommendedOf(service: Service): { model: string; effort: Effort } | null {
  const key = makerOf(service)?.recommended;
  const family = key === undefined ? undefined : familiesOf(service)?.find((item) => item.name.toLowerCase() === key);
  return family === undefined ? null : { model: family.value, effort: "medium" };
}

/** The family a service is set to the newest of. Undefined for an exact id. */
function chosenFamily(service: Service, model: string): Family | undefined {
  return makerOf(service)?.families.find((family) => model === familyValue(service, family.key));
}

/** True when the service is set to the newest of a family, whose effort is always said and sent. */
export function isFamily(service: Service, model: string): boolean {
  return chosenFamily(service, model) !== undefined;
}

/** The efforts a model of the service takes, the lowest first. Empty for a decision service, which takes none. */
export function effortsOf(service: Service, model: string): readonly Effort[] {
  const maker = makerOf(service);
  if (maker === null) {
    // OpenRouter documents them all. The others take the names Ollama documents, in the form of OpenAI.
    return service.type !== "openai-chat" ? [] : hostOf(service.endpoint) === "openrouter.ai" ? EFFORTS : ["none", ...LOW_TO_MAX];
  }
  const family = chosenFamily(service, model) ?? maker.families.find((item) => maker.version(model.trim(), item.key) !== null);
  return family?.efforts ?? maker.efforts;
}

/** The effort itself when it is among these, else the nearest lower one, else the lowest. Undefined when there is none at all. */
export function nearestEffort(efforts: readonly Effort[], effort: Effort): Effort | undefined {
  const rank = (one: Effort): number => EFFORTS.indexOf(one);
  return [...efforts].reverse().find((one) => rank(one) <= rank(effort)) ?? efforts[0];
}

/**
 * The effort a request carries and the settings page shows: the chosen one, or the nearest lower one the model takes.
 * Without a choice the newest of a family gets the default of its maker. Undefined where nothing is sent, so that the
 * service uses its own: an exact id may take none.
 */
export function effortOf(point: Pick<AccessPoint, "type" | "endpoint" | "model" | "effort">): Effort | undefined {
  return point.effort === undefined ? chosenFamily(point, point.model)?.effort : nearestEffort(effortsOf(point, point.model), point.effort);
}

function familyValue(service: Service, key: string): string {
  return service.type === "claude-code" ? key : `${NEWEST_PREFIX}${key}`;
}

function familyKey(model: string): string | null {
  return model.startsWith(NEWEST_PREFIX) ? model.slice(NEWEST_PREFIX.length) : null;
}

/** True for a service whose exact model is looked up in its list. */
export function wantsNewest(point: Pick<AccessPoint, "model">): boolean {
  return familyKey(point.model) !== null;
}

/** The record that `id` is the newest model of the family `model` stands for. */
export function newestKnown(model: string, id: string, at: number): NonNullable<AccessPoint["newest"]> {
  return { family: familyKey(model) ?? "", id, at };
}

/** The exact model a request of the service names: the newest known one of its family, or the model as it is stored. */
export function exactModel(point: AccessPoint): string {
  const key = familyKey(point.model);
  if (key === null) {
    return point.model;
  }
  return point.newest?.family === key ? point.newest.id : (makerOf(point)?.families.find((family) => family.key === key)?.builtIn ?? "");
}

/** The newest model of a family among the ids of a list, or null when it holds none. */
export function newestIn(service: Service, model: string, ids: readonly string[]): string | null {
  const key = familyKey(model);
  const maker = makerOf(service);
  if (key === null || maker === null) {
    return null;
  }
  let best: { id: string; version: readonly number[] } | null = null;
  for (const id of ids) {
    const version = maker.version(id, key);
    if (version !== null && (best === null || (version[0] ?? 0) > (best.version[0] ?? 0) || (version[0] === best.version[0] && (version[1] ?? 0) > (best.version[1] ?? 0)))) {
      best = { id, version };
    }
  }
  return best?.id ?? null;
}

/** The choice "(newest)" of the family an exact model belongs to, or the model itself when it belongs to none. */
export function familyChoice(service: Service, id: string): string {
  const maker = makerOf(service);
  const family = maker?.families.find((item) => maker.version(id, item.key) !== null);
  return family === undefined ? id : familyValue(service, family.key);
}
