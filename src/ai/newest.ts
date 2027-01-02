// "Sonnet (newest)", "Luna (newest)": a choice of a family of models instead of one model, so that nobody has to know
// what the newest one is called, and no new version of Block Spam is needed when one comes out.
//
// The Claude subscription takes the name of a family itself ("sonnet"): Claude Code finds the newest. Every other service
// gets an exact id. It comes from the service's own list of models, read at most once a day (see refreshNewest in
// index.ts), and from the ids below until the list was read.

import { EFFORTS } from "../core/types";
import type { AccessPoint, Effort } from "../core/types";

interface Family {
  key: string;
  name: string;
  /** Used until the list of models was read, and when it cannot be. */
  builtIn: string;
}

interface Maker {
  families: readonly Family[];
  /** The family the owner recommends for spam, together with the effort Medium. */
  recommended?: string;
  /** The version of an id of this family, or null for another model: a preview, a dated snapshot and a special variant are others. */
  version: (id: string, family: string) => readonly number[] | null;
  modelsUrl: string;
}

const NEWEST_PREFIX = "newest:";

const numbers = (match: RegExpExecArray | null): readonly number[] | null => (match === null ? null : match.slice(1).map((part) => Number(part ?? 0)));

const CLAUDE: Maker = {
  families: [
    { key: "fable", name: "Fable", builtIn: "claude-fable-5-2" },
    { key: "opus", name: "Opus", builtIn: "claude-opus-5-6" },
    { key: "sonnet", name: "Sonnet", builtIn: "claude-sonnet-5-6" },
    { key: "haiku", name: "Haiku", builtIn: "claude-haiku-5-5" },
  ],
  version: (id, family) => numbers(new RegExp(`^claude-${family}-(\\d{1,2})(?:-(\\d{1,2}))?$`).exec(id)),
  recommended: "sonnet",
  modelsUrl: "https://platform.claude.com/docs/en/about-claude/models/overview",
};

const OPENAI: Maker = {
  families: [
    { key: "astra", name: "Astra", builtIn: "gpt-6.3-astra" },
    { key: "sol", name: "Sol", builtIn: "gpt-6.2-sol" },
    { key: "terra", name: "Terra", builtIn: "gpt-6.1-terra" },
    { key: "luna", name: "Luna", builtIn: "gpt-6-luna" },
  ],
  version: (id, family) => numbers(new RegExp(`^gpt-(\\d+)(?:\\.(\\d+))?-${family}$`).exec(id)),
  recommended: "luna",
  modelsUrl: "https://developers.openai.com/api/docs/models",
};

const GEMINI: Maker = {
  families: [
    { key: "carbon", name: "Carbon", builtIn: "gemini-4-carbon" },
    { key: "neon", name: "Neon", builtIn: "gemini-4-neon" },
    { key: "helium", name: "Helium", builtIn: "gemini-helium" },
    { key: "hydrogen", name: "Hydrogen", builtIn: "gemini-4-hydrogen" },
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
      return OPENAI;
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
  return maker?.families.map((family) => ({ value: service.type === "claude-code" ? family.key : `${NEWEST_PREFIX}${family.key}`, name: family.name, builtIn: family.builtIn })) ?? null;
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

/** The efforts the models of a service take. Gemini knows no more than three at its OpenAI-compatible address. */
export function effortsOf(service: Service): readonly Effort[] {
  return makerOf(service) === GEMINI ? EFFORTS.slice(0, 3) : EFFORTS;
}

/**
 * The effort a request carries: the chosen one, else Medium for Claude and for the newest of a GPT family. Undefined where
 * nothing is sent, so that the service uses its own: for an exact GPT model, which may take none, and for the others.
 */
export function effortOf(point: Pick<AccessPoint, "type" | "endpoint" | "model" | "effort">): Effort | undefined {
  const maker = makerOf(point);
  return point.effort ?? (maker === CLAUDE || (maker === OPENAI && wantsNewest(point)) ? "medium" : undefined);
}

function familyKey(model: string): string | null {
  return model.startsWith(NEWEST_PREFIX) ? model.slice(NEWEST_PREFIX.length) : null;
}

/** True for a service whose exact model is looked up in its list. */
export function wantsNewest(point: Pick<AccessPoint, "model">): boolean {
  return familyKey(point.model) !== null;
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
  return family === undefined ? id : service.type === "claude-code" ? family.key : `${NEWEST_PREFIX}${family.key}`;
}
