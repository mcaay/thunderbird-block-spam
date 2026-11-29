// System One decision models: Jev (TypeSafe), Cloudflare Clef, OpenRouter decisions,
// local basal and Bielik-One. One noul question named "spam".

import { DIAGNOSTICS } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import { parseProbability } from "../core/score";
import type { AccessPoint } from "../core/types";
import { assertUnchanged, confirmSend, postJson, requestAddress, statusError } from "./http";
import type { FetchLike } from "./http";

export const QUESTION_NAME = "spam";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Reads answers.spam from the response, also when nested under "result" as Cloudflare's REST API does. */
export function readSystemOneAnswer(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (root === null) {
    return null;
  }
  for (const candidate of [root, asRecord(root.result)]) {
    const answer = asRecord(asRecord(candidate?.answers)?.[QUESTION_NAME]);
    if (answer !== null) {
      return answer;
    }
  }
  return null;
}

/** The address a decision model posts the mail to: its own address as written, the only one built for it. */
export function systemOneRoute(endpoint: string): string | null {
  return requestAddress(endpoint);
}

export async function scoreSystemOne(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { fetch: FetchLike; now: () => number; beforeSend?: () => Promise<boolean>; changed?: () => boolean },
): Promise<number> {
  // The address, the key and the model are read together, before anything is awaited.
  const url = systemOneRoute(point.endpoint);
  if (url === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.endpointInvalid);
  }
  const body: Record<string, unknown> = {
    state: payload,
    questions: { [QUESTION_NAME]: { type: "noul", instructions: prompt } },
  };
  if (point.model !== "") {
    body.model = point.model;
  }
  const headers: Record<string, string> = {};
  if (point.apiKey !== "") {
    headers.authorization = `Bearer ${point.apiKey}`;
  }
  await confirmSend(deps.beforeSend);
  assertUnchanged(deps.changed);
  const response = await postJson(deps.fetch, url, headers, body);
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now());
  }
  // An envelope that says the call did not succeed (Cloudflare's "success") holds no answer that counts.
  if (asRecord(response.body)?.success === false) {
    throw new AccessPointError("transient", DIAGNOSTICS.answerMissing);
  }
  const answer = readSystemOneAnswer(response.body);
  if (answer === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.answerMissing);
  }
  if (answer.type === "refusal") {
    throw new AccessPointError("transient", DIAGNOSTICS.refused);
  }
  // The number counts only as the answer to the noul question that was asked.
  const score = answer.type === "noul" ? parseProbability(answer.noul) : null;
  if (score === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.notProbability);
  }
  return score;
}
