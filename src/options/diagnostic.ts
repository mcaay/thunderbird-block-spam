// Diagnostics of failed AI requests in the language of the interface. The part the
// add-on wrote is translated; the service's own message is quoted as it came.

import { parseAttempts, parseDiagnostic } from "../core/diagnostics";
import { EFFORTS } from "../core/types";
import { isolated, t, tCode } from "../tb/i18n";
import { effortName } from "./modelChoice";

/** What went wrong with a request, as a sentence. Text that is not a diagnostic of the add-on is returned as it is. */
export function diagnosticText(text: string): string {
  const parsed = parseDiagnostic(text);
  if (parsed === null) {
    return text;
  }
  const effort = EFFORTS.find((item) => item === parsed.args[0]);
  // An effort is named as the menu names it, with the choice that sends none.
  const args = parsed.code === "effort-refused" && effort !== undefined ? [effortName(effort), effortName("")] : parsed.args;
  const said = tCode("diag", parsed.code, ...args);
  if (parsed.detail === "") {
    return said;
  }
  // What the service or Thunderbird said is quoted as it came, isolated: its direction never reorders the sentence.
  return `${said} ${t(parsed.from === "service" ? "diagServiceSaid" : "diagPlatformSaid", isolated(parsed.detail))}`;
}

/** The same, always ending like a sentence, for use between other sentences. */
export function diagnosticSentence(text: string): string {
  const said = diagnosticText(text).trim();
  return /[.!?\u2026"\u201d]$/.test(said) ? said : `${said}.`;
}

/** The detail of a decision without a verdict: who was asked and what went wrong, one line per service. */
export function attemptsLines(detail: string): string[] {
  const attempts = parseAttempts(detail);
  return attempts === null ? [isolated(detail)] : attempts.map((attempt) => `${isolated(attempt.accessPoint)}: ${diagnosticSentence(attempt.error)}`);
}
