// The raw data the settings page offers to download when stored data is not valid. It
// is there to rescue the lists, the settings and the log, which need no secret, and it
// is the kind of file people attach to a bug report: API keys and sign-ins are left out,
// and so is what rescues nothing and could link the file to this installation or to
// past contacts: the index of senders whose mail passed, the installation id, the id a
// ChatGPT sign-in registered with, and the samples the server of each account is
// learned from.

import { KEY_ACCESS_POINTS, KEY_AUTHSERV, KEY_META, KEY_PASSED, KEY_PENDING_REVOCATIONS, KEY_PENDING_SIGN_IN } from "./keys";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of a service that are safe to show, with the type each must have. Anything else is left out. */
const POINT_FIELDS: Record<string, "string" | "boolean" | "number"> = {
  id: "string",
  type: "string",
  name: "string",
  enabled: "boolean",
  model: "string",
  cooldownUntil: "number",
  needsAttention: "boolean",
  lastError: "string",
};

/**
 * The fields of a sign-in that neither let anyone use it nor name the account or the installation: the expiry stays,
 * for a bug report. The account's e-mail address, its subject at OpenAI and the client id the sign-in registered with
 * are left out.
 */
const AUTH_FIELDS: Record<string, "string" | "number"> = {
  expiresAt: "number",
  earliestRefreshAt: "number",
};

/** The secrets a record may hold: they are shown as present but empty, so that a bug report says whether there was one. */
const POINT_SECRETS = ["apiKey"] as const;
const AUTH_SECRETS = ["accessToken", "refreshToken", "idToken"] as const;

function pick(record: Record<string, unknown>, fields: Record<string, string>, secrets: readonly string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [field, type] of Object.entries(fields)) {
    if (typeof record[field] === type) {
      copy[field] = record[field];
    }
  }
  for (const field of secrets) {
    if (field in record) {
      copy[field] = "";
    }
  }
  return copy;
}

/**
 * An endpoint without what can carry a credential: the user name and password of the address, its query and its
 * fragment. One that is no address is left out.
 */
function safeEndpoint(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return null;
  }
}

/** One service from an allowlist of safe fields. Read leniently: the data may be malformed. */
function safePoint(point: Record<string, unknown>): Record<string, unknown> {
  const copy = pick(point, POINT_FIELDS, POINT_SECRETS);
  const endpoint = safeEndpoint(point.endpoint);
  if (endpoint !== null) {
    copy.endpoint = endpoint;
  }
  if (isRecord(point.auth)) {
    const auth = pick(point.auth, AUTH_FIELDS, AUTH_SECRETS);
    if (Array.isArray(point.auth.scopes)) {
      auth.scopes = point.auth.scopes.filter((scope): scope is string => typeof scope === "string");
    }
    copy.auth = auth;
  } else if (point.auth === null) {
    copy.auth = null;
  }
  return copy;
}

/** True for a record that is one service rather than services by id. */
function looksLikePoint(record: Record<string, unknown>): boolean {
  return ["id", "type", "apiKey", "auth", "endpoint", "model"].some((field) => field in record);
}

/**
 * The services, whatever shape they were stored in: a list, services by id or one service. Anything that is not a
 * service record (a string, a number, a list inside) is left out, since it may be a secret.
 */
function safeServices(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter(isRecord).map(safePoint);
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (looksLikePoint(value)) {
    return safePoint(value);
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
      .map(([key, point]) => [key, safePoint(point)]),
  );
}

/** The record of `meta` without the installation id (`hostId`), which names this installation at OpenAI and rescues nothing. */
function safeMeta(meta: unknown): unknown {
  if (!isRecord(meta)) {
    return meta;
  }
  const copy = { ...meta };
  delete copy.hostId;
  return copy;
}

/**
 * The server learned for each account, without the samples it is learned from: their digests of sender domains can be
 * checked against guessed contacts, and they rescue nothing. Anything else in its place is left out.
 */
function safeServers(value: unknown): unknown {
  if (!isRecord(value)) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]))
      .map(([accountId, server]) => [accountId, typeof server.usual === "string" || server.usual === null ? { usual: server.usual } : {}]),
  );
}

/**
 * A copy of everything in storage with the API keys, the sign-in tokens, a pending sign-in and the sessions whose end
 * OpenAI did not confirm left out, and the index of senders whose mail passed (`passedSenders`): its digests of
 * addresses and domains can be checked against guessed contacts, and it outlasts Clear of the log. It stays in storage, where it keeps a later verdict from blocking them.
 * The installation id, the client id of every ChatGPT sign-in and the samples the server of each account is learned
 * from are left out as well; the settings, the lists and the log stay as stored.
 */
export function rawDataWithoutSecrets(raw: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...raw };
  delete copy[KEY_PENDING_SIGN_IN];
  // The refresh tokens of sessions whose end OpenAI did not confirm yet.
  delete copy[KEY_PENDING_REVOCATIONS];
  delete copy[KEY_PASSED];
  if (KEY_META in raw) {
    copy[KEY_META] = safeMeta(raw[KEY_META]);
  }
  if (KEY_AUTHSERV in raw) {
    const servers = safeServers(raw[KEY_AUTHSERV]);
    if (servers === undefined) {
      delete copy[KEY_AUTHSERV];
    } else {
      copy[KEY_AUTHSERV] = servers;
    }
  }
  if (KEY_ACCESS_POINTS in raw) {
    const services = safeServices(raw[KEY_ACCESS_POINTS]);
    if (services === undefined) {
      delete copy[KEY_ACCESS_POINTS];
    } else {
      copy[KEY_ACCESS_POINTS] = services;
    }
  }
  return copy;
}
