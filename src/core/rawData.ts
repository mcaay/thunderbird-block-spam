// The raw data the settings page offers to download when stored data is not valid. It
// is there to rescue the settings, the lists, the services and the log, which need no
// secret, and it is the kind of file people attach to a bug report. So it is built from
// an explicit list of what rescues them, read leniently: anything else in storage is left
// out, and so are API keys and sign-ins, and what could link the file to this
// installation or to past contacts: the installation id, the id a ChatGPT sign-in
// registered with, and the samples the server of each account is learned from. The
// subjects of the log go without codes and the tokens of links, as an AI service gets them.

import { downloadedEndpoint } from "./endpoint";
import { KEY_ACCESS_POINTS, KEY_AUTHSERV, KEY_ENTRIES, KEY_LOG_META, KEY_META, KEY_SETTINGS, PREFIX_LOG } from "./keys";
import { withoutSecrets } from "./payload";
import { isRecord } from "./settings";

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
 * One service from an allowlist of safe fields. Read leniently: the data may be malformed. Its address passes the
 * sanitizer of the export (downloadedEndpoint): without the user name and password, the query and the fragment, and
 * left out when it is then no address a request can go to.
 */
function safePoint(point: Record<string, unknown>): Record<string, unknown> {
  const copy = pick(point, POINT_FIELDS, POINT_SECRETS);
  const endpoint = downloadedEndpoint(point.endpoint);
  if (endpoint !== null) {
    copy.endpoint = endpoint.endpoint;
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

/**
 * The fields of `meta` the file keeps, as stored: what the settings rest on (which Sent folders complete scans read and
 * from when, since when each screening folder holds mail, which accounts joined the AI services, the time of the
 * previous check, when forwarding was changed, whether consent was seen). The installation id (`hostId`), which names
 * this installation at OpenAI and rescues nothing, is left out, and so is any field not named here.
 */
const META_FIELDS = ["lastTick", "scanned", "scanFrom", "mailConsentSeen", "forwardingChangedAt", "joinedAi", "joinedNotice", "screeningSince"] as const;

function safeMeta(meta: unknown): unknown {
  if (!isRecord(meta)) {
    return undefined;
  }
  return Object.fromEntries(META_FIELDS.filter((field) => field in meta).map((field) => [field, meta[field]]));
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

const asStored = (value: unknown): unknown => value;

/**
 * A chunk of the log as stored, with the subject of every entry without what can be a secret (see withoutSecrets): a
 * subject can hold a one-time code or the token of a reset link, and the file is the kind people attach to a bug
 * report. Entries logged before are read the same way; the Log itself keeps its entries as they are. Read leniently:
 * an entry in a chunk stored by key is found too, and what is no entry is copied as stored.
 */
function safeLogChunk(value: unknown): unknown {
  const entry = (item: unknown): unknown => (isRecord(item) && typeof item.subject === "string" ? { ...item, subject: withoutSecrets(item.subject) } : item);
  if (Array.isArray(value)) {
    return value.map(entry);
  }
  if (isRecord(value) && !("subject" in value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, entry(item)]));
  }
  return entry(value);
}

/**
 * What the file holds, by storage key, each with how it is read: the settings, the lists and `logMeta` as stored, the
 * chunks of the log under PREFIX_LOG with their subjects without secrets (safeLogChunk), the services without their
 * secrets, `meta` and the server learned for each account without what could link the file to this installation or to
 * past contacts.
 */
const KEPT: ReadonlyMap<string, (value: unknown) => unknown> = new Map([
  [KEY_SETTINGS, asStored],
  [KEY_ENTRIES, asStored],
  [KEY_ACCESS_POINTS, safeServices],
  [KEY_META, safeMeta],
  [KEY_AUTHSERV, safeServers],
  [KEY_LOG_META, asStored],
]);

/**
 * The raw data from the explicit list of what rescues the settings, the lists, the services and the log (KEPT).
 * Everything else in storage is left out, whatever a version stored there: the records of handled messages, the times
 * mail was sent for scoring and the requests not logged yet, which tell when an account was active and which service
 * got a message; the index of senders whose mail passed, whose digests can be checked against guessed contacts (it
 * stays in storage, where it keeps a later verdict from blocking them); a pending sign-in and the sessions whose end
 * OpenAI did not confirm, which hold secrets; the last command and the last import with what undoes them; and the
 * records of consent and of what the user was told. The stored data itself is not changed.
 */
export function rawDataWithoutSecrets(raw: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const read = key.startsWith(PREFIX_LOG) ? safeLogChunk : KEPT.get(key);
    const kept = read === undefined ? undefined : read(value);
    if (kept !== undefined) {
      copy[key] = kept;
    }
  }
  return copy;
}
