import { describe, expect, it } from "vitest";
import { rawDataWithoutSecrets } from "../../src/core/rawData";

describe("the raw data offered for download", () => {
  const auth = { clientId: "oaiapp_1", subject: "user-1", email: "user@example.com", idToken: "id-1", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 5, earliestRefreshAt: 0, scopes: ["openid"] };

  it("keeps the lists, the settings and the log, and leaves out keys, sign-in tokens and a pending sign-in", () => {
    const raw = {
      settings: { schemaVersion: 1 },
      entries: [{ list: "white", value: "customer.example" }],
      "log:0": [{ sender: "anna@customer.example" }],
      accessPoints: [
        { id: "openai", type: "openai-chat", apiKey: "sk-secret" },
        { id: "plan", type: "chatgpt", apiKey: "", auth },
      ],
      pendingSignIn: { state: "s", verifier: "pkce-verifier" },
    };
    const cleaned = rawDataWithoutSecrets(raw);
    expect(cleaned).toEqual({
      settings: raw.settings,
      entries: raw.entries,
      "log:0": raw["log:0"],
      accessPoints: [
        { id: "openai", type: "openai-chat", apiKey: "" },
        { id: "plan", type: "chatgpt", apiKey: "", auth: { ...auth, idToken: "", accessToken: "", refreshToken: "" } },
      ],
    });
    const text = JSON.stringify(cleaned);
    for (const secret of ["sk-secret", "id-1", "access-1", "refresh-1", "pkce-verifier"]) {
      expect(text).not.toContain(secret);
    }
    // The stored data itself is not changed.
    expect(raw.accessPoints[0]?.apiKey).toBe("sk-secret");
  });

  it("reads malformed data leniently", () => {
    expect(rawDataWithoutSecrets({ accessPoints: "broken" })).toEqual({ accessPoints: "broken" });
    expect(rawDataWithoutSecrets({ accessPoints: [null, 3, { auth: "x", apiKey: 7 }] })).toEqual({ accessPoints: [null, 3, { auth: "x", apiKey: "" }] });
    expect(rawDataWithoutSecrets({ accessPoints: { a: { apiKey: "sk-secret" } } })).toEqual({ accessPoints: { a: { apiKey: "" } } });
  });
});
