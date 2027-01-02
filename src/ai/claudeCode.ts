// The Claude subscription, through the separate add-on "AI Subscription Bridge" of the same owner: it takes one question,
// puts it to the user's own Claude Code on this computer, without tools and without the user's settings, and hands back
// the answer. Block Spam starts no program, needs no further permission for it and never sees the sign-in.
//
// What the bridge takes and gives is in bridge/README.md in the project of AI Translator.

import { AccessPointError, answerTimeout } from "../core/chain";
import type { FailureKind } from "../core/chain";
import { DIAGNOSTICS, httpDiagnostic, networkDiagnostic } from "../core/diagnostics";
import { llmInstructions, llmPayload, markerToken, parseProbability } from "../core/score";
import type { AccessPoint } from "../core/types";
import { confirmSend, withTimeout } from "./http";

export const BRIDGE_ID = "ai-translator-claude@mcaay.github.io";
/** Where Claude Code sends what it is asked. Block Spam itself never connects to it for this service. */
export const CLAUDE_CODE_ADDRESS = "https://api.anthropic.com";
/** The owner's choice, as in AI Translator, until the user makes another. */
const EFFORT = "medium";
/** Right after Thunderbird starts, and while it is updated, the bridge is not there yet: it is looked for so often, so far apart. */
const LOOKS = 4;
const LOOK_AGAIN_MS = 1000;

/** Claude Code answers in the form of a schema, for which it uses a tool of its own: the fixed instructions forbid every tool. */
const ANSWER_LINE = 'Give that number as "probability" in the structured output. That is the only tool you may use.';
const ANSWER_SCHEMA = {
  type: "object",
  properties: { probability: { type: "number", description: "From 0.00 to 1.00" } },
  required: ["probability"],
  additionalProperties: false,
};

/** Sends one question to the bridge. Rejects when it is not there. */
export type AskClaude = (question: { input: string; [field: string]: unknown }) => Promise<unknown>;

/** Asks nothing. Not {}: Thunderbird would take that for the options of sendMessage and send the id to Block Spam itself. */
const READY = { input: "" } as const;

/** What the bridge says when there is no answer, and what that is for the chain. */
const FAILURES: Readonly<Record<string, readonly [FailureKind, string]>> = {
  missing: ["auth", DIAGNOSTICS.claudeMissing],
  failed: ["auth", DIAGNOSTICS.claudeFailed],
  signIn: ["auth", DIAGNOSTICS.claudeSignIn],
  limit: ["quota", DIAGNOSTICS.claudeQuota],
  refused: ["transient", DIAGNOSTICS.refused],
  tooLong: ["cut-off", DIAGNOSTICS.cutOff],
  model: ["setup", httpDiagnostic(404, "")],
  noAnswer: ["setup", DIAGNOSTICS.malformed],
  network: ["transient", networkDiagnostic("")],
  busy: ["transient", DIAGNOSTICS.answerError],
};

/** The failures before Claude got anything. */
const NOT_REACHED: ReadonlySet<unknown> = new Set(["missing", "failed", "signIn", "network"]);

const asObject = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null);

/** True for an answer that shows that Claude got the mail. */
export function reachedClaude(answer: unknown): boolean {
  const said = asObject(answer);
  return said !== null && !NOT_REACHED.has(said.error);
}

/** The output of an answer. Throws what went wrong instead. */
function outputOf(answer: unknown): unknown {
  const said = asObject(answer);
  if (said === null) {
    // It is there and does not listen to Block Spam: a version from before every add-on could ask.
    throw new AccessPointError("auth", DIAGNOSTICS.claudeAddon);
  }
  if ("error" in said) {
    const [kind, message] = (typeof said.error === "string" && Object.hasOwn(FAILURES, said.error) ? FAILURES[said.error] : undefined) ?? ["transient", DIAGNOSTICS.answerError];
    throw new AccessPointError(kind, message);
  }
  return said.output;
}

/** Asks with an empty input, which only tells whether everything is ready. Waits a moment for a bridge that is starting. */
async function getReady(ask: AskClaude): Promise<void> {
  for (let look = 1; ; look += 1) {
    let answer: unknown;
    try {
      answer = await ask(READY);
    } catch (error) {
      if (!/receiving end does not exist/i.test(error instanceof Error ? error.message : String(error))) {
        throw error;
      }
      if (look === LOOKS) {
        throw new AccessPointError("auth", DIAGNOSTICS.claudeAddon);
      }
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
      continue;
    }
    outputOf(answer);
    return;
  }
}

export async function scoreClaudeCode(
  point: AccessPoint,
  prompt: string,
  payload: string,
  deps: { askClaude: AskClaude; beforeSend?: () => Promise<boolean> },
): Promise<number> {
  const token = markerToken();
  const question = { system: `${llmInstructions(prompt, token)}\n${ANSWER_LINE}`, input: llmPayload(payload, token), schema: ANSWER_SCHEMA, model: point.model, effort: point.effort ?? EFFORT };
  // Nothing of the mail leaves before this: a missing program or sign-in is known by then.
  await getReady(deps.askClaude);
  await confirmSend(deps.beforeSend);
  const answer = await withTimeout(answerTimeout(point.effort), (signal) =>
    Promise.race([deps.askClaude(question), new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("timeout"))))]),
  );
  const score = parseProbability(asObject(outputOf(answer))?.probability);
  if (score === null) {
    throw new AccessPointError("setup", DIAGNOSTICS.notProbability);
  }
  return score;
}
