// OpenAI Decisions API (gpt-6-luna): one predicate question named "spam".

import { DIAGNOSTICS } from "../core/diagnostics";
import { AccessPointError } from "../core/chain";
import { parseProbability } from "../core/score";
import type { AccessPoint } from "../core/types";
import { assertUnchanged, confirmSend, postJson, statusError } from "./http";
import type { FetchLike } from "./http";

export const OPENAI_DECISIONS_URL = "https://api.openai.com/v1/decisions";
const QUESTION_NAME = "spam";

export async function scoreOpenAiDecisions(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { fetch: FetchLike; now: () => number; beforeSend?: () => Promise<boolean>; changed?: () => boolean },
): Promise<number> {
  // The key and the model are read together, before anything is awaited.
  const headers = { authorization: `Bearer ${point.apiKey}` };
  const body = {
    model: point.model,
    input: payload,
    questions: [{ type: "predicate", name: QUESTION_NAME, instructions: prompt }],
  };
  await confirmSend(deps.beforeSend);
  assertUnchanged(deps.changed);
  const response = await postJson(deps.fetch, OPENAI_DECISIONS_URL, headers, body);
  if (!response.ok) {
    throw statusError(response.status, response.body, response.retryAfter, deps.now());
  }
  const answers = (response.body as { answers?: unknown } | null)?.answers;
  // Only the answer to the question that was asked counts, and only as the type it was asked as.
  const answer = Array.isArray(answers)
    ? (answers.find((item) => typeof item === "object" && item !== null && (item as { name?: unknown }).name === QUESTION_NAME) as
        | Record<string, unknown>
        | undefined)
    : undefined;
  if (typeof answer !== "object" || answer === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.answerMissing);
  }
  if (answer.type === "refusal") {
    throw new AccessPointError("transient", DIAGNOSTICS.refused);
  }
  const score = answer.type === "predicate" ? parseProbability(answer.probability) : null;
  if (score === null) {
    throw new AccessPointError("transient", DIAGNOSTICS.notProbability);
  }
  return score;
}
