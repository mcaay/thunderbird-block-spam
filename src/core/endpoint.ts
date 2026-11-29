// The address of an AI service as a file the settings page offers for download writes it: the export and the raw
// data. Both pass a stored address through downloadedEndpoint, so that neither carries what the other leaves out.

/** The hosts that may be reached over http: this computer. The rule of Save (isLoopbackHost in ai/http.ts). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/**
 * A stored address of a service as a download writes it, or null when it is left out. What can carry a credential is
 * removed first: the user name and the password, the query and the fragment (`shortened` then). What is left must be
 * an address a request can go to, as Save and an import take it: https to one named server (a host without "*" and
 * without an empty label, no placeholder such as <account id>), or http to this computer. Any other stored value, also
 * one the URL parser reads as an address of another kind ("Authorization: Bearer …" is one), cannot be told apart from
 * a secret. An address that needs no change is written as it was entered.
 */
export function downloadedEndpoint(value: unknown): { endpoint: string; shortened: boolean } | null {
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
  return shortened ? { endpoint: `${url.protocol}//${url.host}${url.pathname}`, shortened } : { endpoint: entered, shortened };
}
