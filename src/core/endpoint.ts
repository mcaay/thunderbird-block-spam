// The address of an AI service as a file the settings page offers for download writes it: the export and the raw
// data. Both pass a stored address through downloadedEndpoint, so that neither carries what the other leaves out.

/** The hosts that may be reached over http: this computer. The rule of Save (isLoopbackHost in ai/http.ts). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** What a download writes for a part of a path that can be a key. */
const MASKED = "[removed]";

/** The words AI services and the programs in front of them use in the path of their address. */
const PATH_WORDS: ReadonlySet<string> = new Set(
  (
    "api alpha beta stable preview latest chat completions completion responses messages models model decisions systemone embeddings score scoring classify predict generate inference engines " +
    "deployments openai anthropic claude google gemini azure mistral groq cohere typesafe jev meta cloudflare @cf clef client accounts ai run compat compatible compatible-mode openapi " +
    "projects locations global endpoints publishers gateway gateways proxy router llm llms ollama litellm lmstudio vllm llama llama.cpp localai openrouter basal server service services " +
    "backend public rest local"
  ).split(" "),
);
/** A version in a path: v1, v1beta, v2.1. */
const PATH_VERSION = /^v\d{1,2}(?:\.\d{1,2})?(?:(?:alpha|beta)\d{0,2})?$/u;

/** True for a part of a path that cannot be a key: nothing, a word of PATH_WORDS or a version. */
function plainPart(part: string): boolean {
  const word = part.toLowerCase();
  return word === "" || PATH_WORDS.has(word) || PATH_VERSION.test(word);
}

/**
 * A stored address of a service as a download writes it, or null when it is left out. What can carry a credential is
 * removed first: the user name and the password, the query and the fragment (`shortened` then), and every part of the
 * path that is no word AI services are known to use, such as a key or an account number (`masked` then, [removed]
 * stands in its place: such an address shows where the service is, and no request can go to it). What is left must be
 * an address a request can go to, as Save and an import take it: https to one named server (a host without "*" and
 * without an empty label, no placeholder such as <account id>), or http to this computer. Any other stored value, also
 * one the URL parser reads as an address of another kind ("Authorization: Bearer …" is one), cannot be told apart from
 * a secret. An address that needs no change is written as it was entered.
 */
export function downloadedEndpoint(value: unknown): { endpoint: string; shortened: boolean; masked: boolean } | null {
  if (typeof value !== "string" || /[<>]/.test(value)) {
    return null;
  }
  const entered = value.trim();
  let url: URL;
  try {
    url = new URL(entered);
  } catch {
    return null;
  }
  const host = url.hostname;
  const oneServer = host !== "" && !host.includes("*") && !/^\.|\.\./.test(host);
  const reachable = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(host));
  if (!oneServer || !reachable) {
    return null;
  }
  const shortened = url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || /[?#]/.test(entered);
  const parts = url.pathname.split("/");
  const masked = !parts.every(plainPart);
  // Only an address whose path is plain as it was entered is written so: the URL parser drops parts (/key/../v1).
  const enteredPath = /^https?:\/\/[^/\\\s]+((?:\/[^/\\\s]*)*)$/iu.exec(entered)?.[1];
  const asEntered = !shortened && !masked && enteredPath !== undefined && enteredPath.split("/").every(plainPart);
  const path = parts.map((part) => (plainPart(part) ? part : MASKED)).join("/");
  return { endpoint: asEntered ? entered : `${url.protocol}//${url.host}${path}`, shortened, masked };
}
