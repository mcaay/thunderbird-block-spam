// The raw data the settings page offers to download when stored data is not valid. It
// is there to rescue the lists, the settings and the log, which need no secret, and it
// is the kind of file people attach to a bug report: API keys and sign-ins are left out.

import { KEY_ACCESS_POINTS, KEY_PENDING_SIGN_IN } from "./keys";

/** The fields of a sign-in that let anyone use it. The account's name and the expiry stay, for a bug report. */
const TOKEN_FIELDS = ["accessToken", "refreshToken", "idToken"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One access point without its key and tokens. Read leniently: the data may be malformed. */
function withoutPointSecrets(point: unknown): unknown {
  if (!isRecord(point)) {
    return point;
  }
  const copy: Record<string, unknown> = { ...point };
  if ("apiKey" in copy) {
    copy.apiKey = "";
  }
  if (isRecord(copy.auth)) {
    const auth: Record<string, unknown> = { ...copy.auth };
    for (const field of TOKEN_FIELDS) {
      if (field in auth) {
        auth[field] = "";
      }
    }
    copy.auth = auth;
  }
  return copy;
}

/** A copy of everything in storage with the API keys, the sign-in tokens and a pending sign-in left out. */
export function rawDataWithoutSecrets(raw: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...raw };
  delete copy[KEY_PENDING_SIGN_IN];
  const points = raw[KEY_ACCESS_POINTS];
  if (Array.isArray(points)) {
    copy[KEY_ACCESS_POINTS] = points.map(withoutPointSecrets);
  } else if (isRecord(points)) {
    copy[KEY_ACCESS_POINTS] = Object.fromEntries(Object.entries(points).map(([key, point]) => [key, withoutPointSecrets(point)]));
  }
  return copy;
}
