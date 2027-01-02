import { describe, expect, it } from "vitest";
import { downloadedEndpoint } from "../../src/core/endpoint";
import { validateEndpoint } from "../../src/ai/http";
import { checkImportedDefinition, FIXED_ENDPOINTS, PRESETS } from "../../src/ai/presets";

/** Stored addresses of services, as an older version, an import or damaged data can have left them. */
const STORED = [
  "https://api.openai.com/v1",
  "  https://api.example.com/v1  ",
  "http://localhost:11434/v1",
  "http://127.0.0.1:1234/v1",
  "https://user:p-secret@llm.example:8443/v1",
  "https://gateway.example/v1/score?key=k-secret#part",
  "https://gateway.example/v1?",
  "http://localhost:8000/v1/systemone#k-secret",
  "Authorization: Bearer sk-secret",
  "authorization:Bearer sk-secret",
  "Bearer sk-secret",
  "api.example.com/v1?key=k-secret",
  "http://remote.example/v1",
  "http://user:sk-secret@remote.example/v1",
  "https://*.example.com/v1",
  "https://%2A.example.com/v1",
  "https://.example.com/v1",
  "https://a..example.com/v1",
  "https://api.cloudflare.com/client/v4/accounts/<account id>/ai/run/@cf/cloudflare/clef",
  "ftp://files.example/v1",
  "javascript:alert('sk-secret')",
  "data:text/plain,sk-secret",
  "file:///home/user/sk-secret",
  "http://[::1]:8000/v1",
  "",
];

/** What Save takes once the user name, the password, the query and the fragment are gone. */
function saveTakes(value: string): boolean {
  if (/[<>]/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value.trim());
    return validateEndpoint(`${url.protocol}//${url.host}${url.pathname}`).ok;
  } catch {
    return false;
  }
}

describe("the address of a service in a download", () => {
  it("keeps an address only when it is one Save takes, without what can carry a credential", () => {
    for (const value of STORED) {
      const written = downloadedEndpoint(value);
      expect(written !== null, value).toBe(saveTakes(value));
      if (written !== null) {
        expect(written.endpoint, value).not.toMatch(/secret|@|[?#]/);
        // Every address a backup writes is one its import takes.
        const imported = checkImportedDefinition({ type: "openai-chat", name: "Service", enabled: true, endpoint: written.endpoint, model: "model" });
        expect(imported.problems.filter((problem) => problem.startsWith("endpoint-")), value).toEqual([]);
        expect(imported.definition.enabled, value).toBe(true);
      }
    }
    expect(STORED.map(downloadedEndpoint).filter((written) => written !== null)).toHaveLength(8);
  });

  it("writes an address that needs no change as it was entered, and says when it took something out", () => {
    expect(downloadedEndpoint("  https://api.example.com/v1  ")).toEqual({ endpoint: "https://api.example.com/v1", shortened: false, masked: false });
    expect(downloadedEndpoint("http://localhost:11434/v1")).toEqual({ endpoint: "http://localhost:11434/v1", shortened: false, masked: false });
    expect(downloadedEndpoint("https://user:p-secret@llm.example:8443/v1")).toEqual({ endpoint: "https://llm.example:8443/v1", shortened: true, masked: false });
    expect(downloadedEndpoint("https://gateway.example/v1/score?key=k-secret#part")).toEqual({ endpoint: "https://gateway.example/v1/score", shortened: true, masked: false });
    expect(downloadedEndpoint("https://gateway.example/v1?")).toEqual({ endpoint: "https://gateway.example/v1", shortened: true, masked: false });
    // What is not even a string is left out too.
    for (const value of [null, undefined, 7, ["https://api.example.com/v1"], { endpoint: "https://api.example.com/v1" }]) {
      expect(downloadedEndpoint(value)).toBeNull();
    }
  });

  it("masks every part of the path that is no word AI services are known to use, since a key can stand there", () => {
    for (const [value, endpoint] of [
      ["https://gw.example.com/sk-abc123SECRET/v1", "https://gw.example.com/[removed]/v1"],
      ["https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/@cf/cloudflare/clef", "https://api.cloudflare.com/client/v4/accounts/[removed]/ai/run/@cf/cloudflare/clef"],
      ["https://gw.example.com/onlyletterssecret/v1/chat/completions", "https://gw.example.com/[removed]/v1/chat/completions"],
      ["https://gw.example.com/v1secret", "https://gw.example.com/[removed]"],
      ["https://gw.example.com/v1;key=secret/?key=secret2", "https://gw.example.com/[removed]/"],
    ] as const) {
      const written = downloadedEndpoint(value);
      expect(written, value).toMatchObject({ endpoint, masked: true });
    }
    // A part that the URL parser drops is not written either.
    expect(downloadedEndpoint("https://gw.example.com/sk-secret/../v1")).toEqual({ endpoint: "https://gw.example.com/v1", shortened: false, masked: false });
    expect(downloadedEndpoint("https://gw.example.com\\v1\\sk-secret\\..")).toMatchObject({ endpoint: "https://gw.example.com/v1/", masked: false });
  });

  it("writes the addresses of all presets in full, apart from the one that holds an account number", () => {
    const addresses = [...PRESETS.map((preset) => preset.endpoint), ...Object.values(FIXED_ENDPOINTS)].filter((endpoint) => endpoint !== "" && !endpoint.includes("<"));
    expect(addresses.length).toBeGreaterThan(10);
    for (const endpoint of addresses) {
      expect(downloadedEndpoint(endpoint), endpoint).toEqual({ endpoint, shortened: false, masked: false });
    }
  });
});
