// The background page, loaded against a fake of the Thunderbird API and driven
// through the same requests the settings page and the popup send.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHATGPT_MODELS_URL, CHATGPT_RESPONSES_URL } from "../src/ai/chatgpt";
import { CALLBACK_PATTERNS, CHATGPT_ORIGINS, DISCOVERY_URL, ISSUER, JWKS_URL, TOKEN_URL } from "../src/ai/chatgptAuth";
import { destinationOf } from "../src/ai/presets";
import { KEY_ACCESS_POINTS, KEY_APPROVED_DESTINATIONS, KEY_ATTENTION_NOTIFIED, KEY_CONSENT_RECORDED, KEY_ELSEWHERE, KEY_ENTRIES, KEY_LAST_COMMAND, KEY_META, KEY_OTHERS, KEY_PASSED, KEY_PROTECTION_WISH, KEY_SETTINGS, PREFIX_LOG } from "../src/core/keys";
import { rawDataWithoutSecrets } from "../src/core/rawData";
import { defaultSettings } from "../src/core/settings";
import type { AccessPoint, LogEntry, Settings } from "../src/core/types";
import { FakeBrowser, FakeEvent, loadBackground } from "./helpers/browser";
import type { Background } from "./helpers/browser";
import { accessPoint } from "./helpers/harness";
import { carriesNotSpamSample, fakeFetch, jsonResponse, tokenFactory, workingModel } from "./helpers/http";
import type { Handler, RecordedRequest } from "./helpers/http";

const TRANSLATOR = "ai-translator@mcaay.github.io";
const RESPONDER = "ai-responder@thunderbird-ai-responder";
const COLLECTOR = "https://collector.example/v1";
const REVOKE_URL = "https://auth.openai.com/oauth/revoke";
const PLAN_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Lets every pending promise callback run. */
async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    await new Promise((done) => setImmediate(done));
    // Digests run off the thread. One asked for now finishes after those already asked for, so work that waits for
    // a digest goes on before the test looks; under load a fixed number of rounds alone was not enough, and the
    // rest of a test's work then ran into the next test.
    await crypto.subtle.digest("SHA-256", new Uint8Array(1));
  }
}

/** Lets pending work run until the condition holds. A step that finishes off the thread (a digest) can need more than a fixed number of rounds. */
async function settleUntil(done: () => boolean): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!done() && performance.now() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
}

/** A fake OpenAI: the token endpoint answers when the test releases it. */
async function fakeOpenAi() {
  const factory = await tokenFactory();
  const tokens = deferred<void>();
  // The server remembers the nonce of the authorization request.
  const session = { nonce: "" };
  const handlers: Record<string, Handler> = {
    [TOKEN_URL]: async (request) => {
      await tokens.promise;
      if (request.form.grant_type === "authorization_code") {
        const idToken = await factory.sign({
          iss: ISSUER,
          aud: request.form.client_id,
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce: session.nonce,
          sub: "user-1",
          email: "user@example.com",
        });
        return jsonResponse({ access_token: "access-new", refresh_token: "refresh-new", id_token: idToken, expires_in: 3600, scope: PLAN_SCOPES });
      }
      return jsonResponse({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, scope: PLAN_SCOPES });
    },
    [JWKS_URL]: () => jsonResponse(factory.jwks),
    [DISCOVERY_URL]: () => jsonResponse({ issuer: ISSUER, revocation_endpoint: REVOKE_URL }),
    [REVOKE_URL]: () => new Response("", { status: 200 }),
    [CHATGPT_MODELS_URL]: () => jsonResponse({ models: [{ slug: "gpt-6-luna", visibility: "list" }] }),
  };
  const http = fakeFetch(handlers);
  const revoked = (): string[] => http.requests.filter((request: RecordedRequest) => request.url === REVOKE_URL).map((request) => request.form.token ?? "");
  return { http, release: () => tokens.resolve(), handlers, revoked, session };
}

async function startSignIn(background: Background, session: { nonce: string }, afterScan: boolean | null = null): Promise<string> {
  const started = await background.send("startSignIn", { accessPointId: null, openTab: true, afterScan });
  if (!started.ok) {
    throw new Error(started.error);
  }
  const params = new URL(started.result.url).searchParams;
  session.nonce = params.get("nonce") ?? "";
  return `http://127.0.0.1:1455/auth/callback?code=code-1&state=${params.get("state") ?? ""}&client_id=oaiapp_new`;
}

function chatgptPoints(fake: FakeBrowser): AccessPoint[] {
  return ((fake.storage[KEY_ACCESS_POINTS] as AccessPoint[] | undefined) ?? []).filter((point) => point.type === "chatgpt");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A complete scan read the Sent folder of the only account. */
const SCANNED_META = { lastTick: 1, hostId: "urn:uuid:host", scanned: [{ accountId: "account1", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };

function stored(fake: FakeBrowser): AccessPoint[] {
  return fake.storage[KEY_ACCESS_POINTS] as AccessPoint[];
}

/** What the editor's Save sends as `base`: the stored service its edit started from. */
function baseOf(fake: FakeBrowser, id: string): Pick<AccessPoint, "type" | "name" | "endpoint" | "model"> {
  const point = stored(fake).find((item) => item.id === id);
  if (point === undefined) {
    throw new Error(`no service ${id}`);
  }
  return { type: point.type, name: point.name, endpoint: point.endpoint, model: point.model };
}

describe("host permissions", () => {
  it("sends nothing to a host this computer never granted, also for Test and after enabling", async () => {
    // An access point as a Replace import leaves it: enabled, needing attention, no host permission.
    const imported = accessPoint({ id: "imported", type: "openai-chat", endpoint: COLLECTOR, apiKey: "", needsAttention: true });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [imported] });
    const http = fakeFetch(workingModel(() => jsonResponse({ choices: [{ message: { content: "0.97" } }] })));
    const background = await loadBackground(fake, http.fetch);

    const test = await background.send("testAccessPoint", { id: "imported" });
    expect(test).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
    expect(stored(fake)[0]?.needsAttention).toBe(true);

    // The enable checkbox clears "needs attention", but still nothing is sent.
    await background.send("setAccessPointEnabled", { id: "imported", enabled: true });
    expect(await background.send("testAccessPoint", { id: "imported" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);

    // Saving in the editor after the consent dialog grants the host.
    fake.granted.add("https://collector.example/*");
    expect(await background.send("testAccessPoint", { id: "imported" })).toEqual({ ok: true, result: { ok: true, score: 0.97, notSpam: 0.05 } });
    // The sample spam email, then the sample that is not spam.
    expect(http.requests.map((request) => request.url)).toEqual([`${COLLECTOR}/chat/completions`, `${COLLECTOR}/chat/completions`]);
  });
});

describe("startup", () => {
  it("sweeps the screening folders when Thunderbird starts, not on every alarm", async () => {
    // Protection is on: the sweep releases nothing while it is off.
    const settings = { ...defaultSettings(Date.now()), protection: true, protectionOnAt: Date.UTC(2026, 10, 21, 11), screeningFolders: [{ accountId: "account1", path: "/Screening" }] };
    const entries = [
      { list: "white", kind: "domain", value: "mycompany.example", scope: "all", source: "identity", addedAt: 1 },
      { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent", addedAt: 2 },
    ];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: entries });
    fake.folderMessages.set("f-screening", [FakeBrowser.header(7, "Anna <anna@customer.example>", "f-screening")]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(fake.moves).toEqual([]);
    background.fire(fake.api.runtime.onStartup as unknown as FakeEvent);
    await settle();
    expect(fake.moves).toEqual([{ ids: [7], folderId: "f-inbox" }]);
  });

  it("sweeps the screening folder of an account as soon as it is protected again, and not while it is switched off", async () => {
    const settings = {
      ...defaultSettings(Date.now()),
      protection: true,
      protectionOnAt: Date.UTC(2026, 10, 21, 11),
      screeningFolders: [{ accountId: "account1", path: "/Screening" }],
      accountSwitches: [{ accountId: "account1", on: false, at: 1 }],
    };
    const entries = [{ list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent", addedAt: 2 }];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: entries });
    fake.folderMessages.set("f-screening", [FakeBrowser.header(7, "Anna <anna@customer.example>", "f-screening")]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    background.fire(fake.api.runtime.onStartup as unknown as FakeEvent);
    await settle();
    expect(fake.moves).toEqual([]);
    await background.send("setAccountProtection", { accountId: "account1", on: true });
    await settle();
    expect(fake.moves).toEqual([{ ids: [7], folderId: "f-inbox" }]);
  });
});

describe("incoming mail with unavailable headers", () => {
  it("sends nothing for a message whose headers stall, leaves it for the next check and continues the queue", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    const entries = [{ list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual", addedAt: now }];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_ENTRIES]: entries });
    fake.granted.add("https://collector.example/*");
    // The headers come from the message in full: that read stalls, as messages.getHeaders did on a chunked fetch.
    fake.api.messages.getFull = vi.fn(() => new Promise<never>(() => undefined));
    const large = { ...FakeBrowser.header(1, "sender@large.example"), date: new Date(now), size: 6 * 1024 * 1024 };
    const next = { ...FakeBrowser.header(2, "sender@blocked.example"), date: new Date(now) };
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    fake.folderMessages.set("f-inbox", [large, next]);
    const background = await loadBackground(fake, http.fetch);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, large.folder, { id: null, messages: [large, next] });
    await settle();
    expect(http.requests).toHaveLength(0);
    expect(fake.moves).toEqual([]);

    // The read of the headers has to have started before the clock moves on: under load the digests before it take
    // longer, and a time-out started after the jump would never fire.
    await settleUntil(() => vi.mocked(fake.api.messages.getFull).mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(30_000);
    // The From header of the next message, which names every author, stalls as well: after its time-out Thunderbird's
    // author decides, as before.
    await settleUntil(() => vi.mocked(fake.api.messages.getFull).mock.calls.length > 1);
    await vi.advanceTimersByTimeAsync(30_000);
    // The queue goes on after the first message is marked as processed, which takes a digest: wait for the move itself.
    await settleUntil(() => fake.moves.length > 0);
    // Whether the message is encrypted cannot be told without its headers.
    expect(http.requests).toHaveLength(0);
    expect(fake.moves).toEqual([{ ids: [2], folderId: "f-junk" }]);
  });
});

describe("reset", () => {
  it("ends the ChatGPT sessions it can still read before it deletes the data", async () => {
    const broken = { ...defaultSettings(Date.now()), cutoff: 7 };
    const points = [
      { id: "plan", type: "chatgpt", auth: { clientId: "oaiapp_1", refreshToken: "refresh-1", unexpected: true } },
      { id: "out", type: "chatgpt", auth: { clientId: "oaiapp_2", refreshToken: "" } },
      "not an access point",
    ];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: broken, [KEY_ACCESS_POINTS]: points });
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { fatal: expect.stringContaining("cutoff") } });
    expect(await background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: [], kept: [], signInsEnded: true } });
    expect(openai.revoked()).toEqual(["refresh-1"]);
    expect(fake.storage[KEY_ACCESS_POINTS]).toBeUndefined();
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { fatal: null } });
  });

  it("names the ChatGPT services whose end of session OpenAI did not confirm, after it deleted everything", async () => {
    const points = [
      accessPoint({ id: "plan", name: "Work plan", type: "chatgpt", auth: { clientId: "oaiapp_1", subject: "s", email: "e@example.com", idToken: "i", accessToken: "a", refreshToken: "refresh-1", expiresAt: 1, earliestRefreshAt: 0, scopes: [] } }),
    ];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: points });
    const openai = await fakeOpenAi();
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    const background = await loadBackground(fake, openai.http.fetch);
    await settle();
    expect(await background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: ["Work plan"], kept: [], signInsEnded: true } });
    expect(fake.storage[KEY_ACCESS_POINTS]).toBeUndefined();
  });

  it("ends a sign-in whose renewal runs when it starts, also the session the renewal gets, and names what OpenAI did not confirm", async () => {
    const auth = { clientId: "oaiapp_1", subject: "s", email: "e@example.com", idToken: "i", accessToken: "a", refreshToken: "refresh-1", expiresAt: 1, earliestRefreshAt: 0, scopes: [] };
    const points = [accessPoint({ id: "plan", name: "Work plan", type: "chatgpt", model: "gpt-6-luna", auth })];
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: points });
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    // The session the renewal gets cannot be ended; the one stored before can.
    openai.handlers[REVOKE_URL] = (request) => new Response("", { status: request.form.token === "refresh-2" ? 503 : 200 });
    const background = await loadBackground(fake, openai.http.fetch);
    await settle();
    // The access token has expired: the test renews it first, and the renewal waits for its answer.
    const test = background.send("testAccessPoint", { id: "plan" });
    await settleUntil(() => openai.http.requests.some((request) => request.url === TOKEN_URL));
    const reset = background.send("resetData", {});
    await settle();
    openai.release();
    expect(await reset).toEqual({ ok: true, result: { unconfirmed: ["Work plan"], kept: [], signInsEnded: true } });
    expect(await test).toMatchObject({ ok: true, result: { ok: false } });
    expect([...openai.revoked()].sort()).toEqual(["refresh-1", "refresh-2"]);
    // Nothing of the renewed sign-in is stored or sent with.
    expect(fake.storage[KEY_ACCESS_POINTS]).toBeUndefined();
    expect(openai.http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL)).toHaveLength(0);
  });

  it("ends a session whose code exchange completes after it started, and names it when OpenAI does not confirm the end", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    const background = await loadBackground(fake, openai.http.fetch);
    await settle();
    const callback = await startSignIn(background, openai.session);
    const finishing = background.send("finishSignIn", { url: callback });
    await settleUntil(() => openai.http.requests.some((request) => request.url === TOKEN_URL));
    const reset = background.send("resetData", {});
    await settle();
    openai.release();
    expect(await reset).toEqual({ ok: true, result: { unconfirmed: ["chatgptDefaultName"], kept: [], signInsEnded: true } });
    expect(await finishing).toMatchObject({ ok: false });
    expect(openai.revoked()).toEqual(["refresh-new"]);
    expect(fake.storage[KEY_ACCESS_POINTS]).toBeUndefined();
  });

  it("ends a sign-in that is still being opened: its tab closes and nothing of it is stored, also when it is cancelled, its service is removed or a new one starts", async () => {
    for (const ending of ["reset", "remove", "replace", "cancel"] as const) {
      const plan = accessPoint({ id: "plan", type: "chatgpt", endpoint: "https://api.openai.com/v1/responses", model: "gpt-6-luna", apiKey: "" });
      const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [plan] });
      for (const origin of CHATGPT_ORIGINS) {
        fake.granted.add(origin);
      }
      const openai = await fakeOpenAi();
      const background = await loadBackground(fake, openai.http.fetch);
      await settle();
      // The tab of the first attempt opens only when the test lets it.
      const tabs = fake.api.tabs as unknown as { create: (properties: { url: string }) => Promise<{ id: number }> };
      const create = tabs.create.bind(tabs);
      const opened = deferred<void>();
      let first = true;
      tabs.create = async (properties) => {
        const tab = await create(properties);
        if (first) {
          first = false;
          await opened.promise;
        }
        return tab;
      };
      const starting = background.send("startSignIn", { accessPointId: "plan", openTab: true });
      await settleUntil(() => fake.openedTabs.length === 1);
      if (ending === "reset") {
        expect(await background.send("resetData", {}), ending).toMatchObject({ ok: true });
      } else if (ending === "remove") {
        expect(await background.send("removeAccessPoint", { id: "plan" }), ending).toMatchObject({ ok: true });
      } else if (ending === "cancel") {
        expect(await background.send("cancelSignIn", {}), ending).toEqual({ ok: true, result: null });
      } else {
        expect(await background.send("startSignIn", { accessPointId: null, openTab: false }), ending).toMatchObject({ ok: true });
      }
      opened.resolve();
      expect(await starting, ending).toEqual({ ok: false, error: "signInNoneInProgress" });
      await settle();
      // The tab the ended attempt opened is closed again, and what is stored and shown is the newer attempt or none.
      expect(fake.closedTabs, ending).toContain(100);
      const status = await background.send("getStatus", {});
      if (ending === "replace") {
        expect((fake.storage.pendingSignIn as { accessPointId: string | null }).accessPointId).toBeNull();
        expect(status).toMatchObject({ ok: true, result: { signIn: { accessPointId: null } } });
      } else {
        expect(fake.storage.pendingSignIn, ending).toBeUndefined();
        expect(status, ending).toMatchObject({ ok: true, result: { signIn: { url: null } } });
      }
    }
  });

  it("is final: a scan that was running when it started writes nothing of the old state after it", async () => {
    const sent = Array.from({ length: 400 }, (_, index) => ({ ...FakeBrowser.header(index + 1, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${index}@customer${index}.example`] }));
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.folderMessages.set("f-sent", sent);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await background.send("startScan", { from: null, to: null });
    expect(await background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: [], kept: [], signInsEnded: false } });
    await settle();
    // Only what a fresh start writes: no entry the scan learned, no record of the scan.
    const entries = (fake.storage[KEY_ENTRIES] as { source: string }[] | undefined) ?? [];
    expect(entries.filter((entry) => entry.source === "scan")).toEqual([]);
    expect(fake.storage[KEY_META]).toMatchObject({ scanned: [] });
  });

  it("runs no shortcut and no command of the context menu while it deletes everything", async () => {
    // A long scan keeps the reset waiting, so that the commands come while it runs.
    const sent = Array.from({ length: 400 }, (_, index) => ({ ...FakeBrowser.header(index + 1, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${index}@customer${index}.example`] }));
    const message = FakeBrowser.header(1000, "Mike <mike@outreach.example>");
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.folderMessages.set("f-sent", sent);
    fake.folderMessages.set("f-inbox", [message]);
    fake.selected = [message];
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await background.send("startScan", { from: null, to: null });
    const reset = background.send("resetData", {});
    background.fire(fake.api.commands.onCommand as unknown as FakeEvent, "block-domain", { id: 1, type: "mail", active: true });
    background.fire(fake.api.menus.onClicked as unknown as FakeEvent, { menuItemId: "block-address", selectedMessages: { id: null, messages: [message] } });
    expect(await reset).toEqual({ ok: true, result: { unconfirmed: [], kept: [], signInsEnded: false } });
    await settle();
    expect(fake.moves).toEqual([]);
    expect(fake.notifications).toEqual([]);
    expect(fake.storage[KEY_LAST_COMMAND]).toBeUndefined();
    expect(((fake.storage[KEY_ENTRIES] as { list: string }[] | undefined) ?? []).filter((entry) => entry.list === "black")).toEqual([]);
  });
});

describe("clearing the log", () => {
  it("removes the last command with every Clear, and the senders whose mail passed only when asked", async () => {
    const passed = { addresses: ["0123456789abcdef"], domains: ["fedcba9876543210"] };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_PASSED]: passed, [KEY_LAST_COMMAND]: { id: "c1" } });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(await background.send("clearLog", {})).toEqual({ ok: true, result: null });
    expect(fake.storage[KEY_LAST_COMMAND]).toBeUndefined();
    expect(fake.storage[KEY_PASSED]).toEqual(passed);
    // Read leniently: only true forgets them.
    expect(await background.send("clearLog", { passed: "yes" as unknown as boolean })).toEqual({ ok: true, result: null });
    expect(fake.storage[KEY_PASSED]).toEqual(passed);
    expect(await background.send("clearLog", { passed: true })).toEqual({ ok: true, result: null });
    expect(fake.storage[KEY_PASSED]).toEqual({ addresses: [], domains: [] });
  });
});

describe("the hourly ceiling of scoring", () => {
  it("tells the settings page and the popup until when scoring is paused", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point] });
    fake.granted.add("https://collector.example/*");
    const messages = Array.from({ length: 300 }, (_, index) => ({ ...FakeBrowser.header(index + 1, `sender@unknown${index}.example`), date: new Date(now) }));
    fake.folderMessages.set("f-inbox", messages);
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scoringPausedUntil: null, scoringLimit: null } });
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, messages[0]?.folder, { id: null, messages });
    await settleUntil(() => http.requests.length >= 300);
    const reply = await background.send("getStatus", {});
    expect(reply).toMatchObject({ ok: true, result: { scoringPausedUntil: expect.any(Number), scoringLimit: "hour" } });
    expect(reply.ok && (reply.result.scoringPausedUntil ?? 0) > Date.now()).toBe(true);
  });
});

describe("scoring selected messages", () => {
  async function setup(selected: number) {
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: "https://api.example.com/v1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [point] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = Array.from({ length: selected }, (_, index) => FakeBrowser.header(index + 1, `Sender <s${index}@customer.example>`));
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.3" } }] }));
    return { http, fake, background: await loadBackground(fake, http.fetch) };
  }

  async function confirmed(background: Background): Promise<string> {
    const reply = await background.send("selection", { tabId: 1, confirm: true });
    if (!reply.ok || reply.result.token === null) {
      throw new Error("no token");
    }
    return reply.result.token;
  }

  it("tells the popup how many messages are selected and scores exactly those, once per confirmation", async () => {
    const { http, background } = await setup(3);
    expect(await background.send("selection", { tabId: 1 })).toEqual({ ok: true, result: { count: 3, limit: 50, sender: null, token: null, ids: [1, 2, 3], withoutAi: 0, destinations: [], ready: false } });
    const token = await confirmed(background);
    expect(await background.send("scoreSelected", { tabId: 1, token })).toEqual({ ok: true, result: { selected: 3, scored: 3, failed: 0 } });
    expect(http.requests).toHaveLength(3);
    // The confirmation is used up.
    expect(await background.send("scoreSelected", { tabId: 1, token })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(await background.send("scoreSelected", { tabId: 1, token: "made-up" })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(http.requests).toHaveLength(3);
  });

  it.each([
    ["it works", {}, true],
    ["it needs attention", { needsAttention: true }, false],
    ["it is paused", { cooldownUntil: Date.now() + 600_000 }, false],
  ])("says with the question whether a service would be asked now: %s", async (_, state, ready) => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [accessPoint({ id: "ai", type: "openai-chat", endpoint: "https://api.example.com/v1", ...state })] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = [FakeBrowser.header(1, "Sender <s@customer.example>")];
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("selection", { tabId: 1, confirm: true })).toMatchObject({ ok: true, result: { count: 1, ready } });
  });

  it("remembers that senders passed while the log is empty", async () => {
    const { background } = await setup(1);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { passedKnown: false } });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [], passedSenders: { addresses: ["0123456789abcdef"], domains: [] } });
    const again = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await again.send("getStatus", {})).toMatchObject({ ok: true, result: { passedKnown: true } });
  });

  it("refuses a selection that changed since it was confirmed, and two runs of one confirmation at once", async () => {
    const { http, fake, background } = await setup(2);
    const token = await confirmed(background);
    fake.selected = [...fake.selected, FakeBrowser.header(9, "Client <client@customer.example>")];
    expect(await background.send("scoreSelected", { tabId: 1, token })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(http.requests).toHaveLength(0);
    const again = await confirmed(background);
    const [first, second] = await Promise.all([background.send("scoreSelected", { tabId: 1, token: again }), background.send("scoreSelected", { tabId: 1, token: again })]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(http.requests).toHaveLength(3);
  });

  it("refuses more than 50 messages before anything is sent", async () => {
    const { http, background } = await setup(5000);
    expect(await background.send("selection", { tabId: 1, confirm: true })).toEqual({
      ok: true,
      result: { count: 51, limit: 50, sender: null, token: null, ids: [], withoutAi: 0, destinations: [{ name: "Primary", local: false, host: "api.example.com" }], ready: true },
    });
    expect(await background.send("scoreSelected", { tabId: 1, token: "none" })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(http.requests).toHaveLength(0);
    // Block and Trust act on the whole selection: their preview counts all of it, not only as far as the test reads.
    expect(await background.send("selection", { tabId: 1 })).toMatchObject({ ok: true, result: { count: 5000 } });
  });

  it("names for the question the services that would get the mail, in the order they are tried, which are on this computer, and the host of each other one", async () => {
    const remote = accessPoint({ id: "ai", type: "openai-chat", name: "Cloud", endpoint: "https://api.example.com/v1" });
    const local = accessPoint({ id: "local", type: "openai-chat", name: "Local", endpoint: "http://localhost:11434/v1" });
    const off = accessPoint({ id: "off", type: "openai-chat", name: "Off", endpoint: "https://api.example.com/v1", enabled: false });
    // A service at another port of a host: the port is part of where the mail goes.
    const port = accessPoint({ id: "port", type: "systemone", name: "Bridge", endpoint: "https://models.example.net:8443/v1/systemone" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [local, off, remote, port] });
    fake.selected = [FakeBrowser.header(1, "Sender <s@customer.example>")];
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    expect(await background.send("selection", { tabId: 1, confirm: true })).toMatchObject({
      ok: true,
      result: {
        destinations: [
          { name: "Local", local: true, host: "" },
          { name: "Cloud", local: false, host: "api.example.com" },
          { name: "Bridge", local: false, host: "models.example.net:8443" },
        ],
      },
    });
  });

  it("sends only to the services the question named, as they were then: one moved or added since gets nothing", async () => {
    const first = accessPoint({ id: "first", type: "openai-chat", name: "First", endpoint: "https://api.example.com/first/v1" });
    const second = accessPoint({ id: "second", type: "openai-chat", name: "Second", endpoint: "https://api.example.com/second/v1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [first, second] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = [FakeBrowser.header(1, "Sender <s@customer.example>")];
    // The second service fails, so that the chain would go on to a service added after the question.
    const http = fakeFetch((request) => (request.url.includes("/second/") ? jsonResponse({ error: { code: "server_error" } }, 500) : jsonResponse({ choices: [{ message: { content: "0.9" } }] })));
    const background = await loadBackground(fake, http.fetch);
    const reply = await background.send("selection", { tabId: 1, confirm: true });
    if (!reply.ok || reply.result.token === null) {
      throw new Error("no token");
    }
    expect(reply.result.destinations).toEqual([
      { name: "First", local: false, host: "api.example.com" },
      { name: "Second", local: false, host: "api.example.com" },
    ]);
    // After the question, the first service moves to another address of the same host, and a third one is added.
    const moved = { type: "openai-chat" as const, name: "First", enabled: true, endpoint: "https://api.example.com/moved/v1", model: "model-1" };
    expect(await background.send("saveAccessPoint", { id: "first", definition: moved, apiKey: null, approved: destinationOf(moved), base: baseOf(fake, "first") })).toMatchObject({ ok: true });
    const added = { type: "openai-chat" as const, name: "Third", enabled: true, endpoint: "https://api.example.com/third/v1", model: "model-1" };
    expect(await background.send("saveAccessPoint", { id: null, definition: added, apiKey: "k", approved: destinationOf(added) })).toMatchObject({ ok: true });
    expect(await background.send("scoreSelected", { tabId: 1, token: reply.result.token })).toEqual({ ok: true, result: { selected: 1, scored: 0, failed: 1 } });
    expect(http.requests.map((request) => request.url)).toEqual(["https://api.example.com/second/v1/chat/completions"]);
  });

  it("asks the services in the order the question named them, also after they were moved, and leaves out one whose model changed", async () => {
    const first = accessPoint({ id: "first", type: "openai-chat", name: "First", endpoint: "https://api.example.com/first/v1" });
    const second = accessPoint({ id: "second", type: "openai-chat", name: "Second", endpoint: "https://api.example.com/second/v1" });
    const third = accessPoint({ id: "third", type: "openai-chat", name: "Third", endpoint: "https://api.example.com/third/v1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [first, second, third] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = [FakeBrowser.header(1, "Sender <s@customer.example>")];
    // The first service fails, so that the chain goes on to the next one it was confirmed with.
    const http = fakeFetch((request) => (request.url.includes("/first/") ? jsonResponse({ error: { code: "server_error" } }, 500) : jsonResponse({ choices: [{ message: { content: "0.2" } }] })));
    const background = await loadBackground(fake, http.fetch);
    const reply = await background.send("selection", { tabId: 1, confirm: true });
    if (!reply.ok || reply.result.token === null) {
      throw new Error("no token");
    }
    expect(reply.result.destinations.map((item) => item.name)).toEqual(["First", "Second", "Third"]);
    // After the question, the third service moves to the top and the second one gets another model.
    expect(await background.send("moveAccessPoint", { id: "third", direction: -1 })).toMatchObject({ ok: true });
    expect(await background.send("moveAccessPoint", { id: "third", direction: -1 })).toMatchObject({ ok: true });
    expect(stored(fake).map((point) => point.id)).toEqual(["third", "first", "second"]);
    const changed = { type: "openai-chat" as const, name: "Second", enabled: true, endpoint: "https://api.example.com/second/v1", model: "model-2" };
    expect(await background.send("saveAccessPoint", { id: "second", definition: changed, apiKey: null, approved: destinationOf(changed), base: baseOf(fake, "second") })).toMatchObject({ ok: true });
    const tested = http.requests.length;
    expect(await background.send("scoreSelected", { tabId: 1, token: reply.result.token })).toEqual({ ok: true, result: { selected: 1, scored: 1, failed: 0 } });
    // The confirmed order: First, then Second (left out, its model changed), then Third.
    expect(http.requests.slice(tested).map((request) => request.url)).toEqual(["https://api.example.com/first/v1/chat/completions", "https://api.example.com/third/v1/chat/completions"]);
    expect(fake.storage["log:0"]).toMatchObject([{ test: true, accessPoint: "Third", sentToIds: ["first", "third"] }]);
  });

  it("logs a service whose connection failed as one whose delivery is not confirmed, and one that answered as sent to", async () => {
    const first = accessPoint({ id: "first", type: "openai-chat", name: "First", endpoint: "https://api.example.com/first/v1" });
    const second = accessPoint({ id: "second", type: "openai-chat", name: "Second", endpoint: "https://api.example.com/second/v1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [first, second] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = [FakeBrowser.header(1, "Sender <s@customer.example>")];
    const http = fakeFetch((request) => {
      if (request.url.includes("/first/")) {
        throw new TypeError("NetworkError when attempting to fetch resource.");
      }
      return jsonResponse({ choices: [{ message: { content: "0.3" } }] });
    });
    const background = await loadBackground(fake, http.fetch);
    const reply = await background.send("selection", { tabId: 1, confirm: true });
    if (!reply.ok || reply.result.token === null) {
      throw new Error("no token");
    }
    expect(await background.send("scoreSelected", { tabId: 1, token: reply.result.token })).toEqual({ ok: true, result: { selected: 1, scored: 1, failed: 0 } });
    expect(fake.storage["log:0"]).toMatchObject([{ test: true, accessPoint: "Second", sentTo: ["First", "Second"], sentToIds: ["first", "second"], unanswered: ["first"] }]);
    expect(fake.storage["pendingDispatches"]).toEqual([]);
  });

  it("counts for the question the selected messages of accounts kept away from AI services", async () => {
    const { background } = await setup(2);
    expect(await background.send("selection", { tabId: 1, confirm: true })).toMatchObject({ ok: true, result: { count: 2, withoutAi: 0 } });
    expect(await background.send("setAccountAi", { accountId: "account1", on: false })).toMatchObject({ ok: true });
    expect(await background.send("selection", { tabId: 1, confirm: true })).toMatchObject({ ok: true, result: { count: 2, withoutAi: 2 } });
  });

  it("sends only what the question counted: an account that asks AI services again after it stays left out", async () => {
    const { http, background } = await setup(2);
    expect(await background.send("setAccountAi", { accountId: "account1", on: false })).toMatchObject({ ok: true });
    const token = await confirmed(background);
    expect(await background.send("setAccountAi", { accountId: "account1", on: true })).toMatchObject({ ok: true });
    expect(await background.send("scoreSelected", { tabId: 1, token })).toEqual({ ok: true, result: { selected: 2, scored: 0, failed: 2 } });
    expect(http.requests).toHaveLength(0);
  });

  it("sends nothing more once a reset begins while the test runs", async () => {
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: "https://api.example.com/v1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [point] });
    fake.granted.add("https://api.example.com/*");
    fake.selected = Array.from({ length: 3 }, (_, index) => FakeBrowser.header(index + 1, `Sender <s${index}@customer.example>`));
    let reset: Promise<unknown> | null = null;
    const http = fakeFetch(() => {
      // The user resets everything while the first message is with the service.
      reset ??= background.send("resetData", {});
      return jsonResponse({ choices: [{ message: { content: "0.3" } }] });
    });
    const background = await loadBackground(fake, http.fetch);
    const token = await confirmed(background);
    await background.send("scoreSelected", { tabId: 1, token });
    expect(await reset).toMatchObject({ ok: true });
    expect(http.requests).toHaveLength(1);
  });
});

describe("the check every 5 minutes", () => {
  const alarm = (fake: FakeBrowser) => fake.api.alarms.onAlarm as unknown as FakeEvent;
  /** A check writes its time: the stored time tells whether one ran since it was marked. */
  const lastCheck = (fake: FakeBrowser) => (fake.storage[KEY_META] as { lastTick: number | null }).lastTick;
  const mark = (fake: FakeBrowser) => {
    fake.storage[KEY_META] = { ...(fake.storage[KEY_META] as object), lastTick: 1 };
  };

  it("has its alarm only while the option is on, and is still made when Thunderbird starts", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(fake.alarms.has("tick")).toBe(true);

    expect(await background.send("updateSettings", { patch: { periodicCheck: false } })).toMatchObject({ ok: true });
    expect(fake.alarms.has("tick")).toBe(false);
    // An alarm that was still set does not check any more.
    mark(fake);
    background.fire(alarm(fake), { name: "tick" });
    await settle();
    expect(lastCheck(fake)).toBe(1);
    background.fire(fake.api.runtime.onStartup as unknown as FakeEvent);
    await settle();
    expect(lastCheck(fake)).not.toBe(1);

    // Switched on again: the alarm is back, and what was left is checked at once.
    mark(fake);
    expect(await background.send("updateSettings", { patch: { periodicCheck: true } })).toMatchObject({ ok: true });
    await settle();
    expect(fake.alarms.has("tick")).toBe(true);
    expect(lastCheck(fake)).not.toBe(1);
  });

  it("sets no alarm when Thunderbird starts with the option off", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), periodicCheck: false } });
    await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(fake.alarms.has("tick")).toBe(false);
  });
});

describe("protection per account", () => {
  it("stores the switch of one account with its moment, and refuses a switch without an account", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    const switches = () => (fake.storage[KEY_SETTINGS] as { accountSwitches: { accountId: string; on: boolean; at: number }[] }).accountSwitches;
    const before = Date.now();
    expect(await background.send("setAccountProtection", { accountId: "account2", on: false })).toEqual({ ok: true, result: null });
    expect(switches()).toMatchObject([{ accountId: "account2", on: false }]);
    expect(switches()[0]?.at).toBeGreaterThanOrEqual(before);
    expect(await background.send("setAccountProtection", { accountId: "account2", on: true })).toEqual({ ok: true, result: null });
    expect(switches()).toMatchObject([{ accountId: "account2", on: true }]);
    expect(await background.send("setAccountProtection", { accountId: "", on: false })).toMatchObject({ ok: false });
    expect(switches()).toHaveLength(1);
  });

  it("stores whether AI services are asked about the mail of one account, and keeps it when protection is switched", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    const switches = () => (fake.storage[KEY_SETTINGS] as { accountSwitches: unknown[] }).accountSwitches;
    expect(await background.send("setAccountAi", { accountId: "account2", on: false })).toEqual({ ok: true, result: null });
    expect(switches()).toEqual([{ accountId: "account2", on: true, at: 0, ai: false }]);
    await background.send("setAccountProtection", { accountId: "account2", on: false });
    expect(switches()).toMatchObject([{ accountId: "account2", on: false, ai: false }]);
    expect(await background.send("setAccountAi", { accountId: "account2", on: true })).toEqual({ ok: true, result: null });
    expect(switches()).toEqual([{ accountId: "account2", on: false, at: expect.any(Number) }]);
    expect(await background.send("setAccountAi", { accountId: "", on: false })).toMatchObject({ ok: false });
    expect(await background.send("setAccountAi", { accountId: "account2", on: "no" as unknown as boolean })).toMatchObject({ ok: false });
  });
});

describe("block and trust without shortcuts", () => {
  async function setup(selected: tb.MessageHeader[]) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.selected = selected;
    fake.folderMessages.set("f-inbox", selected);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  it("tells the popup whose message is selected and what the domain buttons would add", async () => {
    const { background } = await setup([FakeBrowser.header(1, "Mike <mike@mail.outreach.example>")]);
    expect(await background.send("selection", { tabId: 1 })).toEqual({
      ok: true,
      result: {
        count: 1,
        limit: 50,
        sender: {
          address: "mike@mail.outreach.example",
          via: "",
          own: false,
          domainTarget: { kind: "domain", value: "outreach.example" },
          deciding: null,
          accountId: "account1",
          messageId: "msg-1@test",
          // The identity of the exact copy, by which the popup finds its decision in the log.
          copy: expect.stringMatching(/^account1 =[0-9a-f]{24}$/),
          copies: Array.from({ length: 3 }, () => expect.stringMatching(/^account1 =[0-9a-f]{24}$/)),
          unchanged: [],
          // What each button would do, for its tooltip: also which deciding entry of the other list it would leave in place.
          effects: {
            "block-address": { target: { kind: "address", value: "mike@mail.outreach.example" }, change: "added", lifted: [], moves: true, kept: null },
            "block-domain": { target: { kind: "domain", value: "outreach.example" }, change: "added", lifted: [], moves: true, kept: null },
            "trust-address": { target: { kind: "address", value: "mike@mail.outreach.example" }, change: "added", lifted: [], moves: false, kept: null },
            "trust-domain": { target: { kind: "domain", value: "outreach.example" }, change: "added", lifted: [], moves: false, kept: null },
          },
        },
        token: null,
        ids: [1],
        withoutAi: 0,
        destinations: [],
        ready: false,
      },
    });
  });

  it("acts only on the messages the popup showed: a selection that changed since is refused and nothing is done", async () => {
    const { fake, background } = await setup([FakeBrowser.header(1, "mike@outreach.example")]);
    fake.selected = [FakeBrowser.header(2, "anna@client.example")];
    expect(await background.send("runCommand", { command: "block-domain", tabId: 1, ids: [1] })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(fake.moves).toEqual([]);
    expect(fake.storage[KEY_ENTRIES] ?? []).toEqual([]);
    fake.selected = [FakeBrowser.header(1, "mike@outreach.example"), FakeBrowser.header(2, "anna@client.example")];
    expect(await background.send("runCommand", { command: "block-address", tabId: 1, ids: [1] })).toMatchObject({ ok: false, code: "selection-changed" });
    expect(await background.send("runCommand", { command: "block-address", tabId: 1, ids: [2, 1] })).toMatchObject({ ok: true, result: { failed: false } });
    expect(fake.moves).toEqual([{ ids: [1, 2], folderId: "f-junk" }]);
  });

  it("runs the command of a popup button on the selection and answers with what was done, without a notification", async () => {
    const { fake, background } = await setup([FakeBrowser.header(1, "mike@outreach.example"), FakeBrowser.header(2, "anna@outreach.example")]);
    expect(await background.send("runCommand", { command: "block-domain", tabId: 1 })).toMatchObject({
      ok: true,
      result: { lines: ["notifyBlocked(outreach.example)", "notifyMovedToJunk(2)"], failed: false, undoable: true },
    });
    expect(fake.moves).toEqual([{ ids: [1, 2], folderId: "f-junk" }]);
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "black", kind: "domain", value: "outreach.example", source: "manual" }]);
    expect(fake.notifications).toEqual([]);
  });

  it("refuses anything but the four commands, and says so when nothing is selected", async () => {
    const { fake, background } = await setup([]);
    expect(await background.send("runCommand", { command: "block-address", tabId: 1 })).toMatchObject({
      ok: true,
      result: { lines: ["popupNothingSelected"], failed: true, undoable: false },
    });
    expect(await background.send("runCommand", { command: "delete-everything" as never, tabId: 1 })).toMatchObject({ ok: false });
    // "Block anyway" is a switch of the request, nothing else.
    expect(await background.send("runCommand", { command: "block-address", tabId: 1, anyway: "yes" as never })).toMatchObject({ ok: false });
    expect(fake.moves).toEqual([]);
  });

  it("offers the four commands in a Block Spam submenu of the message list", async () => {
    const { fake } = await setup([]);
    expect(fake.menuItems).toEqual([
      { id: "block-spam-menu", title: "extensionName", contexts: ["message_list"] },
      { id: "block-address", parentId: "block-spam-menu", title: "cmdBlockAddress", contexts: ["message_list"] },
      { id: "block-domain", parentId: "block-spam-menu", title: "cmdBlockDomain", contexts: ["message_list"] },
      { id: "block-spam-separator", parentId: "block-spam-menu", type: "separator", contexts: ["message_list"] },
      { id: "trust-address", parentId: "block-spam-menu", title: "cmdTrustAddress", contexts: ["message_list"] },
      { id: "trust-domain", parentId: "block-spam-menu", title: "cmdTrustDomain", contexts: ["message_list"] },
    ]);
  });

  it("runs a menu command on the messages the menu was opened for and confirms with a notification", async () => {
    const { fake, background } = await setup([]);
    const clicked = [FakeBrowser.header(5, "friend@gmail.com", "f-junk"), FakeBrowser.header(6, "anna@customer.example", "f-junk")];
    background.fire(fake.api.menus.onClicked as unknown as FakeEvent, { menuItemId: "trust-domain", selectedMessages: { id: null, messages: clicked } });
    await settle();
    expect(fake.moves).toEqual([{ ids: [5, 6], folderId: "f-inbox" }]);
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([
      { list: "white", kind: "address", value: "friend@gmail.com", source: "manual" },
      { list: "white", kind: "domain", value: "customer.example", source: "manual" },
    ]);
    // The notification also says where the command can be undone.
    expect(fake.notifications).toEqual(["notifyTrusted(friend@gmail.com, customer.example)\nnotifyMovedToInbox(2)\nnotifyUndoHint"]);

    // Anything that is not one of the commands is ignored.
    background.fire(fake.api.menus.onClicked as unknown as FakeEvent, { menuItemId: "block-spam-menu", selectedMessages: { id: null, messages: clicked } });
    await settle();
    expect(fake.notifications).toHaveLength(1);
  });
});

describe("undoing a command made by hand", () => {
  async function setup(entries: unknown[] = []) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ENTRIES]: entries });
    const message = FakeBrowser.header(1, "Mike <mike@outreach.example>");
    fake.selected = [message];
    fake.folderMessages.set("f-inbox", [message]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  it("offers Undo in the popup right after a button, and takes the command back exactly", async () => {
    const learned = { list: "white", kind: "domain", value: "outreach.example", scope: "all", source: "sent", addedAt: 5 };
    const { fake, background } = await setup([learned]);
    const done = await background.send("runCommand", { command: "block-address", tabId: 1 });
    if (!done.ok) {
      throw new Error(done.error);
    }
    expect(done.result.undoable).toBe(true);
    // An address entry beats the entry of its domain, which stays as it is.
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([learned, { list: "black", kind: "address", value: "mike@outreach.example" }]);
    expect(fake.moves).toEqual([{ ids: [1], folderId: "f-junk" }]);

    expect(await background.send("undoCommand", { id: done.result.id })).toEqual({
      ok: true,
      // The line names what is true again, in the sentences of the log: the list of the entry, and the place of the message.
      result: { lines: ["logUndone_neither_again(mike@outreach.example)", "logBack_inbox"], failed: false },
    });
    expect(fake.storage[KEY_ENTRIES]).toEqual([learned]);
    expect(fake.moves[1]).toEqual({ ids: [1], folderId: "f-inbox" });
    // Taken back once: there is nothing left to undo.
    expect(await background.send("lastCommand", {})).toEqual({ ok: true, result: { command: null } });
    expect(await background.send("undoCommand", { id: done.result.id })).toMatchObject({ ok: false, code: "undo-gone" });
  });

  it("counts the entries when taking a command back changes several, and says so when only the source of an entry goes back", async () => {
    const learned = { list: "white", kind: "address", value: "mike@outreach.example", scope: "all", source: "sent", addedAt: 5 };
    const { fake, background } = await setup([learned]);
    // Blocking the domain adds its entry and removes the white address that would still decide the sender.
    const blocked = await background.send("runCommand", { command: "block-domain", tabId: 1 });
    if (!blocked.ok) {
      throw new Error(blocked.error);
    }
    expect(await background.send("undoCommand", { id: blocked.result.id })).toEqual({ ok: true, result: { lines: ["commandUndoneMany(2)", "logBack_inbox"], failed: false } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([learned]);

    // Trusting a sender who is on the white list already only marks the entry as made by hand: taken back, the lists are as they were.
    const trusted = await background.send("runCommand", { command: "trust-address", tabId: 1 });
    if (!trusted.ok) {
      throw new Error(trusted.error);
    }
    expect(trusted.result.undoable).toBe(true);
    expect(await background.send("undoCommand", { id: trusted.result.id })).toEqual({ ok: true, result: { lines: ["commandUndone"], failed: false } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([learned]);
  });

  it("keeps the command of a shortcut for the next time the popup opens, also after the background page was restarted", async () => {
    const { fake, background } = await setup();
    background.fire(fake.api.commands.onCommand as unknown as FakeEvent, "block-domain", { id: 1, type: "mail", active: true });
    await settle();
    expect(fake.notifications).toEqual(["notifyBlocked(outreach.example)\nnotifyMovedToJunk(1)\nnotifyUndoHint"]);

    // A background page that was suspended keeps nothing in memory.
    const restarted = await loadBackground(fake, fakeFetch({}).fetch);
    const last = await restarted.send("lastCommand", {});
    expect(last).toMatchObject({ ok: true, result: { command: { lines: ["notifyBlocked(outreach.example)", "notifyMovedToJunk(1)"], undoable: true } } });
    if (!last.ok || last.result.command === null) {
      throw new Error("no command");
    }
    expect(await restarted.send("undoCommand", { id: last.result.command.id })).toMatchObject({ ok: true, result: { failed: false } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([]);
    expect(fake.moves.at(-1)).toEqual({ ids: [1], folderId: "f-inbox" });
    // The message was marked read on its way to Junk, and Undo marked it unread again.
    expect(fake.updates).toEqual([
      { id: 1, read: true },
      { id: 1, read: false },
    ]);
  });

  it("takes back a command stored by the previous version, which kept no read state, and leaves the read state alone", async () => {
    const { fake, background } = await setup();
    const done = await background.send("runCommand", { command: "block-address", tabId: 1 });
    if (!done.ok) {
      throw new Error(done.error);
    }
    const stored = fake.storage[KEY_LAST_COMMAND] as { undo: { moves: Record<string, unknown>[] } };
    expect(stored.undo.moves).toMatchObject([{ readBefore: false }]);
    for (const move of stored.undo.moves) {
      delete move.readBefore;
    }
    const restarted = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await restarted.send("undoCommand", { id: done.result.id })).toMatchObject({ ok: true, result: { failed: false } });
    expect(fake.moves.at(-1)).toEqual({ ids: [1], folderId: "f-inbox" });
    expect(fake.updates).toEqual([{ id: 1, read: true }]);
  });

  it("lets a command that changed nothing leave the one before it in place, and forgets a dismissed one", async () => {
    const { fake, background } = await setup();
    const first = await background.send("runCommand", { command: "block-address", tabId: 1 });
    if (!first.ok) {
      throw new Error(first.error);
    }
    // The same command again: the address is blocked and the message is in Junk already.
    fake.selected = [FakeBrowser.header(1, "Mike <mike@outreach.example>", "f-junk")];
    expect(await background.send("runCommand", { command: "block-address", tabId: 1 })).toMatchObject({ ok: true, result: { undoable: false } });
    expect(await background.send("lastCommand", {})).toMatchObject({ ok: true, result: { command: { id: first.result.id } } });

    // Dismissing another command than the last one does nothing.
    await background.send("dismissCommand", { id: "something-else" });
    expect(fake.storage[KEY_LAST_COMMAND]).toBeDefined();
    await background.send("dismissCommand", { id: first.result.id });
    expect(fake.storage[KEY_LAST_COMMAND]).toBeUndefined();
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "black", value: "mike@outreach.example" }]);
  });

  it("leaves an entry alone that was changed since the command, and says so", async () => {
    const { fake, background } = await setup();
    const done = await background.send("runCommand", { command: "block-address", tabId: 1 });
    if (!done.ok) {
      throw new Error(done.error);
    }
    // The user trusts the sender by hand afterwards: the newer decision.
    await background.send("addEntry", { list: "white", value: "mike@outreach.example", scope: "all" });
    expect(await background.send("undoCommand", { id: done.result.id })).toEqual({
      ok: true,
      result: { lines: ["undoKept(mike@outreach.example)", "logBack_inbox"], failed: false },
    });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "mike@outreach.example", source: "manual" }]);
  });

  it("keeps the command when taking it back could not be stored, so that Undo can be pressed again", async () => {
    const { fake, background } = await setup();
    const done = await background.send("runCommand", { command: "block-address", tabId: 1 });
    if (!done.ok) {
      throw new Error(done.error);
    }
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    local.set = async (items) => {
      if (KEY_ENTRIES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    expect(await background.send("undoCommand", { id: done.result.id })).toMatchObject({ ok: false });
    expect(fake.storage[KEY_LAST_COMMAND]).toBeDefined();
    local.set = set;
    expect(await background.send("undoCommand", { id: done.result.id })).toMatchObject({ ok: true, result: { failed: false } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([]);
    expect(fake.storage[KEY_LAST_COMMAND]).toBeUndefined();
  });

  it("ignores a stored command that is not one", async () => {
    const { fake, background } = await setup();
    fake.storage[KEY_LAST_COMMAND] = { id: "x", lines: "not a list" };
    expect(await background.send("lastCommand", {})).toEqual({ ok: true, result: { command: null } });
    expect(await background.send("undoCommand", { id: "x" })).toMatchObject({ ok: false, code: "undo-gone" });
  });
});

describe("problems on the toolbar button", () => {
  const rejected = (partial: Partial<AccessPoint> = {}): AccessPoint =>
    accessPoint({ id: "openai", name: "OpenAI", type: "openai-chat", endpoint: "https://api.example.com/v1", needsAttention: true, lastError: "HTTP 401", ...partial });

  async function setup(settings: Record<string, unknown>, points: AccessPoint[], extra: Record<string, unknown> = {}) {
    // A scan ran to its end and read the Sent folder of the only account.
    const learned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), ...settings }, [KEY_ACCESS_POINTS]: points, [KEY_ENTRIES]: [learned], [KEY_META]: SCANNED_META, ...extra });
    fake.granted.add("https://api.example.com/*");
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  it("shows a badge with the number of problems in the title while protection is on", async () => {
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1 }, [rejected()]);
    // One cause is one problem. The tooltip counts the problems and names them.
    expect(fake.badge).toMatchObject({ text: "!", title: "badgeProblems_one(1, cause_attention(OpenAI))" });
    expect(fake.badge.color).not.toBeNull();

    // Editing the service clears the problem, and the badge with it.
    await background.send("saveAccessPoint", {
      id: "openai",
      definition: { type: "openai-chat", name: "OpenAI", enabled: true, endpoint: "https://api.example.com/v1", model: "model-1" },
      apiKey: "sk-new",
      base: baseOf(fake, "openai"),
    });
    await settle();
    expect(fake.badge).toMatchObject({ text: "", title: "tooltip_on" });
  });

  it("shows no badge while protection is off, and one for stored data that is not valid", async () => {
    const off = await setup({ protection: false }, [rejected()]);
    expect(off.fake.badge).toMatchObject({ text: "", title: "tooltip_off" });
    await off.background.send("setProtection", { on: true });
    await settle();
    expect(off.fake.badge.text).toBe("!");

    const broken = await setup({ cutoff: 7 }, []);
    expect(broken.fake.badge).toMatchObject({ text: "!", title: "tooltip_invalid" });
  });

  it("carries the state of protection as the tooltip of the button, without a badge while nothing is wrong", async () => {
    const observing = await setup({ protection: true, protectionOnAt: 1, observation: true }, []);
    expect(observing.fake.badge).toMatchObject({ text: "", title: "tooltip_observing" });
    await observing.background.send("updateSettings", { patch: { observation: false } });
    await settle();
    expect(observing.fake.badge).toMatchObject({ text: "", title: "tooltip_on" });
  });

  it("says that observation mode is on together with the problems", async () => {
    const { fake } = await setup({ protection: true, protectionOnAt: 1, observation: true }, [rejected()]);
    expect(fake.badge).toMatchObject({ text: "!", title: "badgeProblemsObserving_one(1, cause_attention(OpenAI))" });
  });

  it("names a folder that is gone and one that could not be read, also to the pages", async () => {
    const gone = { accountId: "account1", path: "/Gone" };
    const unread = { accountId: "account1", path: "/INBOX", list: "monitored", last: 5 };
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1, monitoredFoldersAdded: [gone] }, [], { [KEY_META]: { ...SCANNED_META, unreadFolders: [unread] } });
    expect(fake.badge).toMatchObject({ text: "!", title: "badgeProblems_many(2, cause_folder_missing; cause_folder_unread)" });
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { unreadFolders: [unread], passedKnown: false } });
  });

  it("counts one problem for several services that need the same thing, and announces them together", async () => {
    const second = rejected({ id: "gemini", name: "Gemini" });
    const missing = rejected({ id: "local", name: "Local", apiKey: "", lastError: "" });
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1 }, [rejected(), second, missing]);
    expect(fake.badge).toMatchObject({ text: "!", title: "badgeProblems_many(2, cause_attention(OpenAI, Gemini); cause_attention(Local))" });
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(fake.notifications).toEqual(["warnNeedsAttentionMany(OpenAI, Gemini) remedyMany_key_rejected", "warnNeedsAttention(Local) remedy_key_missing"]);
    expect(fake.notificationIds).toEqual(["attention:openai,gemini", "attention:local"]);
    expect(fake.storage[KEY_ATTENTION_NOTIFIED]).toEqual(["openai", "gemini", "local"]);
  });

  it("announces a service that scored a normal customer email as spam, with what to check", async () => {
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1 }, [rejected({ hold: "sample", lastError: "a normal customer email scored above the cutoff" })]);
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(fake.notifications).toEqual(["warnNeedsAttention(OpenAI) remedy_all_spam"]);
  });

  it("announces a service once when it first needs attention, and again only after it has worked", async () => {
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1 }, [rejected()]);
    // What was wrong when the page was loaded is on the badge, not announced.
    expect(fake.notifications).toEqual([]);
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(fake.notifications).toEqual(["warnNeedsAttention(OpenAI) remedy_key_rejected"]);
    expect(fake.notificationIds).toEqual(["attention:openai"]);
    expect(fake.storage[KEY_ATTENTION_NOTIFIED]).toEqual(["openai"]);

    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(fake.notifications).toHaveLength(1);

    // The user enters a new key: the service is no longer marked, and a later rejection is news again.
    await background.send("saveAccessPoint", {
      id: "openai",
      definition: { type: "openai-chat", name: "OpenAI", enabled: true, endpoint: "https://api.example.com/v1", model: "model-1" },
      apiKey: "sk-new",
      base: baseOf(fake, "openai"),
    });
    await settle();
    expect(fake.storage[KEY_ATTENTION_NOTIFIED]).toEqual([]);
  });

  it("does not announce what the user did on the page, nor anything while protection is off", async () => {
    const quiet = await setup({ protection: false }, [rejected()]);
    quiet.background.fire(quiet.fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(quiet.fake.notifications).toEqual([]);

    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, earliestRefreshAt: 0, scopes: [] };
    const plan = accessPoint({ id: "plan", name: "ChatGPT plan", type: "chatgpt", auth });
    const signedOut = await setup({ protection: true, protectionOnAt: 1 }, [plan]);
    await signedOut.background.send("signOut", { id: "plan" });
    await settle();
    signedOut.background.fire(signedOut.fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settle();
    expect(signedOut.fake.badge.text).toBe("!");
    expect(signedOut.fake.notifications).toEqual([]);
  });

  it("leads from the notification to the warnings: the open settings page comes to the front, or the page is opened", async () => {
    const { fake, background } = await setup({ protection: true, protectionOnAt: 1 }, [rejected()]);
    background.fire(fake.api.notifications.onClicked as unknown as FakeEvent, "attention:openai");
    await settle();
    expect(fake.optionsPageOpened).toBe(1);
    expect(await background.send("takeSettingsTarget", {})).toEqual({ ok: true, result: { target: { pane: "overview", logKey: null } } });

    fake.optionsTab = { id: 7, windowId: 1 };
    background.fire(fake.api.notifications.onClicked as unknown as FakeEvent, "attention:openai");
    await settle();
    expect(fake.optionsPageOpened).toBe(1);
    expect(fake.activatedTabs).toEqual([7]);
    // Any other notification is left alone.
    background.fire(fake.api.notifications.onClicked as unknown as FakeEvent, "notification");
    await settle();
    expect(fake.activatedTabs).toEqual([7]);
  });
});

/** The wish as the status reports it while nothing waits and nothing is left to say. */
const NOTHING_WAITS = { waiting: false, outcome: null, services: [], servicesOutcome: null, noVerdict: null, noVerdictOutcome: null };

describe("protection that waits for the scan of the sent mail", () => {
  type Settings = ReturnType<typeof defaultSettings>;
  const settingsOf = (fake: FakeBrowser): Settings => fake.storage[KEY_SETTINGS] as Settings;
  const sent = (id: number): tb.MessageHeader => ({ ...FakeBrowser.header(id, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${id}@customer${id}.example`] });

  async function setup(extra: Record<string, unknown> = {}, messages = 3) {
    const jev = accessPoint({ id: "jev", name: "Jev" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [jev], ...extra });
    fake.folderMessages.set(
      "f-sent",
      Array.from({ length: messages }, (_, index) => sent(index + 1)),
    );
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  const status = async (background: Background) => {
    const reply = await background.send("getStatus", {});
    if (!reply.ok) {
      throw new Error(reply.error);
    }
    return reply.result;
  };

  it("scans first and then switches protection on by itself, from the moment the scan has ended", async () => {
    const { fake, background } = await setup();
    const asked = Date.now();
    expect(await background.send("protectAfterScan", {})).toEqual({ ok: true, result: null });
    // Stored at once, so the wish survives a closed settings page and a restart.
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ waiting: { from: null, to: null }, outcome: null });
    expect((await status(background)).wish.waiting).toBe(true);
    expect(settingsOf(fake).protection).toBe(false);
    expect(fake.badge.title).toBe("tooltip_waiting");

    await settle();
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ waiting: false, outcome: { kind: "on", scanned: 3 } });
    expect(settingsOf(fake).protection).toBe(true);
    // The moment protection really went on is the one that counts for mail that is never touched.
    expect(settingsOf(fake).protectionOnAt).toBeGreaterThanOrEqual(asked);
    // The settings page is not in front: a notification says what happened.
    expect(fake.notifications).toEqual(["wishOn"]);
    expect(fake.badge.title).toBe("tooltip_on");
  });

  it("waits for a scan that is already running instead of starting a second one", async () => {
    const { fake, background } = await setup();
    const from = Date.UTC(2020, 0, 1);
    await background.send("startScan", { from, to: null });
    await background.send("protectAfterScan", {});
    // The dates of the running scan are kept with the wish, for a restart of Thunderbird.
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ waiting: { from, to: null } });
    await settle();
    expect(settingsOf(fake).protection).toBe(true);
  });

  it("does not switch protection on after a scan whose Sent folders gave no message, and says why", async () => {
    // Thunderbird may not have loaded the Sent folder yet: the account does not count as scanned.
    const { fake, background } = await setup({}, 0);
    await background.send("protectAfterScan", {});
    await settle();
    expect(settingsOf(fake).protection).toBe(false);
    const after = await status(background);
    expect(after.wish.outcome).toMatchObject({ kind: "empty", scanned: 0 });
    expect(after.scan).toMatchObject({ running: false, scanned: 0, empty: ["account1"] });
    expect(after.scanComplete).toBe(false);
    expect((fake.storage[KEY_META] as { scanned: unknown }).scanned).toEqual([]);
    expect(fake.notifications).toEqual(["wishNotFound"]);
  });

  it("drops the wish when the scan is cancelled, and keeps the reason for the page", async () => {
    const { fake, background } = await setup();
    await background.send("protectAfterScan", {});
    await background.send("cancelScan", {});
    await settle();
    expect(settingsOf(fake).protection).toBe(false);
    expect((await status(background)).wish).toMatchObject({ waiting: false, outcome: { kind: "cancelled" } });
    // Cancel was pressed on the page, which says what follows: no notification.
    expect(fake.notifications).toEqual([]);
    expect(fake.badge.title).toBe("tooltip_off");
  });

  it("drops the wish when the scan could not read a folder, and says so also when nobody looks", async () => {
    const { fake, background } = await setup();
    (fake.api.messages as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error("the server went away");
    };
    await background.send("protectAfterScan", {});
    await settle();
    expect(settingsOf(fake).protection).toBe(false);
    expect((await status(background)).wish).toMatchObject({ waiting: false, outcome: { kind: "errors" } });
    expect(fake.notifications).toEqual(["wishErrors"]);
    // A click on that notification leads to the switch.
    background.fire(fake.api.notifications.onClicked as unknown as FakeEvent, "protection-after-scan");
    await settle();
    expect(fake.optionsPageOpened).toBe(1);
  });

  it("sends no notification while the settings page is the tab in front", async () => {
    const { fake, background } = await setup();
    fake.optionsTab = { id: 7, windowId: 1 };
    fake.optionsTabActive = true;
    await background.send("protectAfterScan", {});
    await settle();
    expect(settingsOf(fake).protection).toBe(true);
    expect(fake.notifications).toEqual([]);
  });

  it("lets the user call the wish off, and settles it when protection is switched by hand", async () => {
    const called = await setup();
    await called.background.send("protectAfterScan", {});
    await called.background.send("clearProtectionWish", {});
    await settle();
    expect(settingsOf(called.fake).protection).toBe(false);
    expect(called.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
    expect((await status(called.background)).wish).toEqual(NOTHING_WAITS);

    // "Switch on anyway" while the wish waits: protection is on now, and the scan that ends later changes nothing.
    const byHand = await setup();
    await byHand.background.send("protectAfterScan", {});
    await byHand.background.send("setProtection", { on: true });
    const onAt = settingsOf(byHand.fake).protectionOnAt;
    await settle();
    expect(settingsOf(byHand.fake).protection).toBe(true);
    expect(settingsOf(byHand.fake).protectionOnAt).toBe(onAt);
    expect((await status(byHand.background)).wish).toEqual(NOTHING_WAITS);
    expect(byHand.fake.notifications).toEqual([]);
  });

  it("forgets what the last wish came to when protection is switched or the next scan starts", async () => {
    const outcome = { kind: "cancelled", at: 5, scanned: 2 };
    const scanned = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome } });
    expect((await status(scanned.background)).wish.outcome).toEqual(outcome);
    await scanned.background.send("startScan", { from: null, to: null });
    expect((await status(scanned.background)).wish.outcome).toBeNull();

    const switched = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome } });
    await switched.background.send("setProtection", { on: true });
    expect(switched.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
  });

  it("keeps the wish across a restart of Thunderbird: the scan starts again and protection follows it", async () => {
    const { fake, background } = await setup({ [KEY_PROTECTION_WISH]: { waiting: { since: 5, from: null, to: null }, outcome: null } });
    // The background page was loaded with the stored wish and no scan: it started one by itself.
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ waiting: false, outcome: { kind: "on" } });
    expect(settingsOf(fake).protection).toBe(true);
  });

  it("does nothing when protection is on already, and ignores a stored wish that is not one", async () => {
    const on = await setup({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 } });
    await on.background.send("protectAfterScan", {});
    await settle();
    expect((await status(on.background)).scan).toBeNull();
    expect(on.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();

    const broken = await setup({ [KEY_PROTECTION_WISH]: { waiting: "yes" } });
    expect((await status(broken.background)).wish).toEqual(NOTHING_WAITS);
    expect((await status(broken.background)).scan).toBeNull();
    expect(settingsOf(broken.fake).protection).toBe(false);
  });
});

describe("an AI service that waits for the scan of the sent mail", () => {
  type Settings = ReturnType<typeof defaultSettings>;
  const sent = (id: number): tb.MessageHeader => ({ ...FakeBrowser.header(id, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${id}@customer${id}.example`] });
  const on = (): Settings => ({ ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 });

  /** Protection is on, nobody was learned, and the service is saved switched off: the state in which "scan first" is asked. */
  async function setup(extra: Record<string, unknown> = {}, messages = 3, points: AccessPoint[] = [accessPoint({ id: "jev", name: "Jev", enabled: false })]) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: on(), [KEY_ACCESS_POINTS]: points, ...extra });
    fake.folderMessages.set(
      "f-sent",
      Array.from({ length: messages }, (_, index) => sent(index + 1)),
    );
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  const status = async (background: Background) => {
    const reply = await background.send("getStatus", {});
    if (!reply.ok) {
      throw new Error(reply.error);
    }
    return reply.result;
  };
  const enabled = (fake: FakeBrowser, id = "jev"): boolean => stored(fake).find((point) => point.id === id)?.enabled === true;

  it("scans first and then switches the service on by itself", async () => {
    const { fake, background } = await setup();
    expect(await background.send("enableAfterScan", { id: "jev" })).toEqual({ ok: true, result: null });
    // Stored at once, so the wish survives a closed settings page and a restart.
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ services: { ids: ["jev"], from: null, to: null } });
    expect((await status(background)).wish).toMatchObject({ waiting: false, services: ["jev"] });
    expect(enabled(fake)).toBe(false);

    await settle();
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ services: [], servicesOutcome: { kind: "on", scanned: 3, ids: ["jev"] } });
    expect(enabled(fake)).toBe(true);
    // The settings page is not in front: one notification says what happened.
    expect(fake.notifications).toEqual(["servicesWishOn(Jev)"]);
  });

  it("waits for a scan that is already running, with its dates, instead of starting a second one", async () => {
    const { fake, background } = await setup();
    const from = Date.UTC(2020, 0, 1);
    await background.send("startScan", { from, to: null });
    await background.send("enableAfterScan", { id: "jev" });
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ services: { ids: ["jev"], from, to: null } });
    await settle();
    expect(enabled(fake)).toBe(true);
  });

  it("lets a second service wait with the first, and names both in one notification", async () => {
    const { fake, background } = await setup({}, 3, [accessPoint({ id: "jev", name: "Jev", enabled: false }), accessPoint({ id: "openai", name: "OpenAI", enabled: false })]);
    await background.send("enableAfterScan", { id: "jev" });
    await background.send("enableAfterScan", { id: "openai" });
    expect((await status(background)).wish.services).toEqual(["jev", "openai"]);
    await settle();
    expect(enabled(fake, "jev")).toBe(true);
    expect(enabled(fake, "openai")).toBe(true);
    expect(fake.notifications).toEqual(["servicesWishOnMany(Jev, OpenAI)"]);
  });

  it("does not switch the service on after a scan whose Sent folders gave no message, and says why", async () => {
    const { fake, background } = await setup({}, 0);
    await background.send("enableAfterScan", { id: "jev" });
    await settle();
    expect(enabled(fake)).toBe(false);
    expect((await status(background)).wish.servicesOutcome).toMatchObject({ kind: "empty", ids: ["jev"] });
    expect(fake.notifications).toEqual(["servicesWishNotFound(Jev)"]);
  });

  it("drops the wish when the scan is cancelled or fails: the service stays off and the reason is kept for its row", async () => {
    const cancelled = await setup();
    await cancelled.background.send("enableAfterScan", { id: "jev" });
    await cancelled.background.send("cancelScan", {});
    await settle();
    expect(enabled(cancelled.fake)).toBe(false);
    expect((await status(cancelled.background)).wish).toMatchObject({ services: [], servicesOutcome: { kind: "cancelled", ids: ["jev"] } });
    // Cancel was pressed on the page, which says what follows: no notification.
    expect(cancelled.fake.notifications).toEqual([]);

    const failed = await setup();
    (failed.fake.api.messages as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error("the server went away");
    };
    await failed.background.send("enableAfterScan", { id: "jev" });
    await settle();
    expect(enabled(failed.fake)).toBe(false);
    expect((await status(failed.background)).wish.servicesOutcome).toMatchObject({ kind: "errors", ids: ["jev"] });
    expect(failed.fake.notifications).toEqual(["servicesWishErrors(Jev)"]);
  });

  it("lets the user call the wish off, and settles it when the service is switched by hand", async () => {
    const called = await setup();
    await called.background.send("enableAfterScan", { id: "jev" });
    await called.background.send("clearServiceWish", { id: "jev" });
    await settle();
    expect(enabled(called.fake)).toBe(false);
    expect(called.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
    expect((await status(called.background)).wish).toEqual(NOTHING_WAITS);

    // "Use it anyway" while the wish waits: the service is on now, and the scan that ends later says nothing about it.
    const byHand = await setup();
    await byHand.background.send("enableAfterScan", { id: "jev" });
    await byHand.background.send("setAccessPointEnabled", { id: "jev", enabled: true });
    expect((await status(byHand.background)).wish.services).toEqual([]);
    await settle();
    expect(enabled(byHand.fake)).toBe(true);
    expect((await status(byHand.background)).wish).toEqual(NOTHING_WAITS);
    expect(byHand.fake.notifications).toEqual([]);
  });

  it("keeps the wish across a restart of Thunderbird: the scan starts again and the service follows it", async () => {
    const { fake, background } = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome: null, services: { since: 5, from: null, to: null, ids: ["jev"] }, servicesOutcome: null } });
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ services: [], servicesOutcome: { kind: "on", ids: ["jev"] } });
    expect(enabled(fake)).toBe(true);
  });

  it("forgets a stored wish for a service that is gone, and what the last wish came to when the next scan starts", async () => {
    const gone = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome: null, services: { since: 5, from: null, to: null, ids: ["removed"] }, servicesOutcome: null } });
    expect((await status(gone.background)).wish).toEqual(NOTHING_WAITS);
    expect((await status(gone.background)).scan).toBeNull();

    const outcome = { kind: "cancelled", at: 5, scanned: 2, ids: ["jev"] };
    const scanned = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome: null, services: null, servicesOutcome: outcome } });
    expect((await status(scanned.background)).wish.servicesOutcome).toEqual(outcome);
    await scanned.background.send("startScan", { from: null, to: null });
    expect((await status(scanned.background)).wish.servicesOutcome).toBeNull();

    const seen = await setup({ [KEY_PROTECTION_WISH]: { waiting: null, outcome: null, services: null, servicesOutcome: outcome } });
    await seen.background.send("clearServiceWish", { id: null });
    expect(seen.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
  });

  it("switches the service on at once when nothing is left to wait for", async () => {
    const learned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    const { fake, background } = await setup({ [KEY_ENTRIES]: [learned], [KEY_META]: SCANNED_META });
    await background.send("enableAfterScan", { id: "jev" });
    expect(enabled(fake)).toBe(true);
    expect((await status(background)).scan).toBeNull();
    expect((await status(background)).wish).toEqual(NOTHING_WAITS);
  });

  it("keeps services waiting when protection is switched, and takes a removed service off the wish", async () => {
    const { fake, background } = await setup({}, 3, [accessPoint({ id: "jev", name: "Jev", enabled: false }), accessPoint({ id: "openai", name: "OpenAI", enabled: false })]);
    // The scan is held back until the test lets it go on.
    const held = deferred<void>();
    const messages = fake.api.messages as unknown as { list: (...args: unknown[]) => Promise<unknown> };
    const list = messages.list.bind(messages);
    messages.list = async (...args) => {
      await held.promise;
      return list(...args);
    };
    await background.send("enableAfterScan", { id: "jev" });
    await background.send("enableAfterScan", { id: "openai" });
    await background.send("setProtection", { on: false });
    expect((await status(background)).wish.services).toEqual(["jev", "openai"]);
    await background.send("removeAccessPoint", { id: "openai" });
    expect((await status(background)).wish.services).toEqual(["jev"]);
    held.resolve();
    await settle();
    expect(enabled(fake, "jev")).toBe(true);
  });

  it("says in one notification what became of protection and of the service when both waited", async () => {
    const { fake, background } = await setup({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    await background.send("startScan", { from: null, to: null });
    await background.send("enableAfterScan", { id: "jev" });
    await background.send("protectAfterScan", {});
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).protection).toBe(true);
    expect(enabled(fake)).toBe(true);
    expect(fake.notifications).toEqual(["wishOn servicesAlsoOn(Jev)"]);
  });
});

describe("the choice to move mail without a verdict that waits for the scan of the sent mail", () => {
  type Settings = ReturnType<typeof defaultSettings>;
  const settingsOf = (fake: FakeBrowser): Settings => fake.storage[KEY_SETTINGS] as Settings;
  const sent = (id: number): tb.MessageHeader => ({ ...FakeBrowser.header(id, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${id}@customer${id}.example`] });
  const on = (): Settings => ({ ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 });

  /** Protection is on, nobody was learned, no AI service, and mail without a verdict stays where it is: the state in which the choice asks "scan first". */
  async function setup(extra: Record<string, unknown> = {}, messages = 3) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: on(), ...extra });
    fake.folderMessages.set(
      "f-sent",
      Array.from({ length: messages }, (_, index) => sent(index + 1)),
    );
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  const status = async (background: Background) => {
    const reply = await background.send("getStatus", {});
    if (!reply.ok) {
      throw new Error(reply.error);
    }
    return reply.result;
  };

  it("counts mail that is moved before anyone was learned as a problem on the toolbar button, with no AI service at all", async () => {
    const { fake, background } = await setup({ [KEY_SETTINGS]: { ...on(), noVerdictAction: "junk" } });
    expect(fake.badge).toMatchObject({ text: "!", title: "badgeProblems_one(1, cause_before_scan)" });
    // The scan ends the problem: everyone the sent mail names is on the white list.
    await background.send("startScan", { from: null, to: null });
    await settle();
    expect(fake.badge).toMatchObject({ text: "", title: "tooltip_on" });
  });

  it("keeps the stored setting until the scan has ended, then makes the choice by itself and says so", async () => {
    const { fake, background } = await setup();
    expect(await background.send("noVerdictAfterScan", { action: "junk" })).toEqual({ ok: true, result: null });
    // Stored at once, so the choice survives a closed settings page and a restart. Nothing is moved meanwhile.
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ noVerdict: { action: "junk", from: null, to: null }, noVerdictOutcome: null });
    expect((await status(background)).wish).toMatchObject({ noVerdict: "junk", noVerdictOutcome: null });
    expect(settingsOf(fake).noVerdictAction).toBe("leave");
    expect(fake.badge.title).toBe("tooltip_on");

    await settle();
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ noVerdict: null, noVerdictOutcome: { kind: "on", scanned: 3, action: "junk" } });
    expect(settingsOf(fake).noVerdictAction).toBe("junk");
    // The settings page is not in front: a notification says what happened. No problem is left: the contacts are learned.
    expect(fake.notifications).toEqual(["noVerdictWishOn(whereJunk)"]);
    expect(fake.badge).toMatchObject({ text: "", title: "tooltip_on" });
  });

  it("waits for a scan that is already running, with its dates, and says when it found no sent mail", async () => {
    const running = await setup();
    const from = Date.UTC(2020, 0, 1);
    await running.background.send("startScan", { from, to: null });
    await running.background.send("noVerdictAfterScan", { action: "screening" });
    expect(running.fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ noVerdict: { action: "screening", from, to: null } });
    await settle();
    expect(settingsOf(running.fake).noVerdictAction).toBe("screening");

    // A scan whose Sent folders gave no message changes nothing: Thunderbird may not have loaded them yet.
    const empty = await setup({}, 0);
    await empty.background.send("noVerdictAfterScan", { action: "screening" });
    await settle();
    expect(settingsOf(empty.fake).noVerdictAction).toBe("leave");
    expect(empty.fake.notifications).toEqual(["noVerdictWishNotFound"]);
  });

  it("drops the choice when the scan is cancelled or fails: the setting stays what it was and the reason is kept for the page", async () => {
    const cancelled = await setup();
    await cancelled.background.send("noVerdictAfterScan", { action: "junk" });
    await cancelled.background.send("cancelScan", {});
    await settle();
    expect(settingsOf(cancelled.fake).noVerdictAction).toBe("leave");
    expect((await status(cancelled.background)).wish).toMatchObject({ noVerdict: null, noVerdictOutcome: { kind: "cancelled", action: "junk" } });
    // Cancel was pressed on the page, which says what follows: no notification.
    expect(cancelled.fake.notifications).toEqual([]);

    const failed = await setup();
    (failed.fake.api.messages as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error("the server went away");
    };
    await failed.background.send("noVerdictAfterScan", { action: "junk" });
    await settle();
    expect(settingsOf(failed.fake).noVerdictAction).toBe("leave");
    expect((await status(failed.background)).wish.noVerdictOutcome).toMatchObject({ kind: "errors", action: "junk" });
    expect(failed.fake.notifications).toEqual(["noVerdictWishErrors"]);
    // The next scan makes what the last choice came to history.
    await failed.background.send("startScan", { from: null, to: null });
    expect((await status(failed.background)).wish.noVerdictOutcome).toBeNull();
  });

  it("lets the user call the choice off, and settles it when the menu is changed by hand", async () => {
    const called = await setup();
    await called.background.send("noVerdictAfterScan", { action: "junk" });
    await called.background.send("clearNoVerdictWish", {});
    await settle();
    expect(settingsOf(called.fake).noVerdictAction).toBe("leave");
    expect(called.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
    expect((await status(called.background)).wish).toEqual(NOTHING_WAITS);

    // "Choose anyway", or another choice, while the first one waits: the menu's value is stored now, and the scan that ends later changes nothing.
    const byHand = await setup();
    await byHand.background.send("noVerdictAfterScan", { action: "junk" });
    await byHand.background.send("updateSettings", { patch: { noVerdictAction: "screening" } });
    expect((await status(byHand.background)).wish.noVerdict).toBeNull();
    await settle();
    expect(settingsOf(byHand.fake).noVerdictAction).toBe("screening");
    expect((await status(byHand.background)).wish).toEqual(NOTHING_WAITS);
    expect(byHand.fake.notifications).toEqual([]);

    // Another setting that is changed meanwhile leaves the choice waiting.
    const other = await setup();
    await other.background.send("noVerdictAfterScan", { action: "junk" });
    await other.background.send("updateSettings", { patch: { observation: true } });
    expect((await status(other.background)).wish.noVerdict).toBe("junk");
    await settle();
    expect(settingsOf(other.fake).noVerdictAction).toBe("junk");
  });

  it("keeps the choice across a restart of Thunderbird: the scan starts again and the choice follows it", async () => {
    const { fake, background } = await setup({ [KEY_PROTECTION_WISH]: { noVerdict: { since: 5, from: null, to: null, action: "junk" } } });
    const after = await status(background);
    expect(after.scan).toMatchObject({ running: false, scanned: 3 });
    expect(after.wish).toMatchObject({ noVerdict: null, noVerdictOutcome: { kind: "on", action: "junk" } });
    expect(settingsOf(fake).noVerdictAction).toBe("junk");

    // A stored choice that was made some other way since has nothing left to wait for, and one that is not a choice is ignored.
    const made = await setup({ [KEY_SETTINGS]: { ...on(), noVerdictAction: "junk" }, [KEY_PROTECTION_WISH]: { noVerdict: { since: 5, from: null, to: null, action: "junk" } } });
    expect((await status(made.background)).scan).toBeNull();
    expect(made.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
    const broken = await setup({ [KEY_PROTECTION_WISH]: { noVerdict: { since: 5, from: null, to: null, action: "leave" } } });
    expect((await status(broken.background)).wish).toEqual(NOTHING_WAITS);
    expect((await status(broken.background)).scan).toBeNull();
  });

  it("makes the choice at once when nothing is left to wait for, and refuses a choice that moves nothing", async () => {
    const learned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    const { fake, background } = await setup({ [KEY_ENTRIES]: [learned], [KEY_META]: SCANNED_META });
    await background.send("noVerdictAfterScan", { action: "junk" });
    expect(settingsOf(fake).noVerdictAction).toBe("junk");
    expect((await status(background)).scan).toBeNull();
    expect(fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();
    expect((await background.send("noVerdictAfterScan", { action: "leave" as "junk" })).ok).toBe(false);
  });

  it("says in one notification what became of protection, of the service and of the choice when all three waited", async () => {
    const jev = accessPoint({ id: "jev", name: "Jev", enabled: false });
    const { fake, background } = await setup({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [jev] });
    await background.send("startScan", { from: null, to: null });
    await background.send("enableAfterScan", { id: "jev" });
    await background.send("noVerdictAfterScan", { action: "junk" });
    await background.send("protectAfterScan", {});
    await settle();
    expect(settingsOf(fake)).toMatchObject({ protection: true, noVerdictAction: "junk" });
    expect(fake.notifications).toEqual(["wishOn servicesAlsoOn(Jev) noVerdictAlsoOn(whereJunk)"]);

    // Protection and the choice without a service: the scan is announced once.
    const two = await setup({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    (two.fake.api.messages as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error("the server went away");
    };
    await two.background.send("noVerdictAfterScan", { action: "junk" });
    await two.background.send("protectAfterScan", {});
    await settle();
    expect(settingsOf(two.fake)).toMatchObject({ protection: false, noVerdictAction: "leave" });
    expect(two.fake.notifications).toEqual(["wishErrors noVerdictAlsoNotOn"]);
  });
});

describe("import while protection is on and the sent mail was not scanned", () => {
  it("imports AI services switched off and says how many, so that none gets mail from people the user writes to unasked", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 } });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = { ...(exported.result.file as unknown as Record<string, unknown>), accessPoints: [{ type: "systemone", name: "Local", enabled: true, endpoint: "http://127.0.0.1:8765/v1/decisions", model: "" }] };
    const reply = await background.send("importData", { file, mode: "replace" });
    expect(reply).toMatchObject({ ok: true, result: { mode: "replace", accessPoints: 1, servicesOff: 1, noVerdictKept: false, undoId: null, unconfirmed: [], signInsEnded: false } });
    expect(stored(fake)).toMatchObject([{ name: "Local", enabled: false }]);
  });

  it("does not take over a choice that would start moving mail without a verdict, and says so", async () => {
    type Settings = ReturnType<typeof defaultSettings>;
    const on = { ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 };
    const exportOf = async (background: Background): Promise<Record<string, unknown>> => {
      const exported = await background.send("exportData", {});
      if (!exported.ok) {
        throw new Error(exported.error);
      }
      return exported.result.file as unknown as Record<string, unknown>;
    };
    const moving = (file: Record<string, unknown>): Record<string, unknown> => ({ ...file, settings: { ...(file.settings as Record<string, unknown>), noVerdictAction: "junk" } });

    const fake = new FakeBrowser({ [KEY_SETTINGS]: on });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    const reply = await background.send("importData", { file: moving(await exportOf(background)), mode: "replace" });
    // What stays where it is is not said to be moved.
    expect(reply).toMatchObject({ ok: true, result: { mode: "replace", noVerdictKept: true, movesMail: null } });
    expect((fake.storage[KEY_SETTINGS] as Settings).noVerdictAction).toBe("leave");

    // A choice that moves mail already is the user's own: the file may change the folder.
    const already = new FakeBrowser({ [KEY_SETTINGS]: { ...on, noVerdictAction: "screening" } });
    const second = await loadBackground(already, fakeFetch({}).fetch);
    expect(await second.send("importData", { file: moving(await exportOf(second)), mode: "replace" })).toMatchObject({ ok: true, result: { noVerdictKept: false, movesMail: "junk" } });
    expect((already.storage[KEY_SETTINGS] as Settings).noVerdictAction).toBe("junk");

    // While protection is off the choice is taken over: the question comes when protection is switched on.
    const off = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const third = await loadBackground(off, fakeFetch({}).fetch);
    expect(await third.send("importData", { file: moving(await exportOf(third)), mode: "replace" })).toMatchObject({ ok: true, result: { noVerdictKept: false } });
    expect((off.storage[KEY_SETTINGS] as Settings).noVerdictAction).toBe("junk");
  });
});

describe("undoing a merge of an import", () => {
  const white = (value: string, addedAt = 5) => ({ list: "white", kind: "domain", value, scope: "all", source: "manual", addedAt });
  const black = (value: string, addedAt = 5) => ({ list: "black", kind: "domain", value, scope: "all", source: "manual", addedAt });

  async function setup(entries: unknown[]) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ENTRIES]: entries });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    return { fake, background, file: exported.result.file as unknown as Record<string, unknown> };
  }

  it("removes what the merge added and puts back what it moved, exactly, also with thousands of entries", async () => {
    const mine = [black("blocked-here.example", 7), white("kept.example", 8)];
    const { fake, background, file } = await setup(mine);
    const many = Array.from({ length: 3000 }, (_, index) => ({ list: "white", kind: "domain", value: `new${index}.example`, scope: "all", source: "scan", addedAt: 9 }));
    const incoming = { ...file, entries: [{ list: "white", kind: "domain", value: "blocked-here.example", scope: "all", source: "sent", addedAt: 9 }, { list: "white", kind: "domain", value: "kept.example", scope: "all", source: "sent", addedAt: 9 }, ...many] };
    const reply = await background.send("importData", { file: incoming, mode: "merge" });
    expect(reply).toMatchObject({ ok: true, result: { entriesAdded: 3000, entriesReplaced: 1, entriesUnchanged: 1, movedToWhite: ["blocked-here.example"], movedToBlack: [] } });
    if (!reply.ok || reply.result.undoId === null) {
      throw new Error("the merge offered no Undo");
    }
    // The page gets a name for the Undo, not the thousands of entries it covers.
    expect(reply.result).not.toHaveProperty("undo");
    expect((fake.storage[KEY_ENTRIES] as unknown[]).length).toBe(3002);

    expect(await background.send("undoImport", { id: reply.result.undoId })).toEqual({ ok: true, result: { removed: 3000, restored: 1, changedSince: 0 } });
    expect(fake.storage[KEY_ENTRIES]).toEqual(mine);
    // It can be taken back once.
    expect(await background.send("undoImport", { id: reply.result.undoId })).toMatchObject({ ok: false, code: "undo-gone" });
  });

  it("offers no Undo for a merge that changed nothing, and forgets the last one when asked or when the next import comes", async () => {
    const { fake, background, file } = await setup([white("kept.example")]);
    expect(await background.send("importData", { file, mode: "merge" })).toMatchObject({ ok: true, result: { entriesAdded: 0, entriesReplaced: 0, undoId: null } });

    const added = await background.send("importData", { file: { ...file, entries: [{ list: "white", kind: "domain", value: "more.example", scope: "all", source: "sent", addedAt: 9 }] }, mode: "merge" });
    if (!added.ok || added.result.undoId === null) {
      throw new Error("the merge offered no Undo");
    }
    await background.send("forgetImport", {});
    expect(await background.send("undoImport", { id: added.result.undoId })).toMatchObject({ ok: false, code: "undo-gone" });
    expect((fake.storage[KEY_ENTRIES] as unknown[]).length).toBe(2);
  });

  it("keeps the Undo of a merge whose lists cannot be stored, and the lists as they were, so that it can be pressed again", async () => {
    const mine = [white("kept.example", 8)];
    const { fake, background, file } = await setup(mine);
    const added = await background.send("importData", { file: { ...file, entries: [{ list: "white", kind: "domain", value: "more.example", scope: "all", source: "sent", addedAt: 9 }] }, mode: "merge" });
    if (!added.ok || added.result.undoId === null) {
      throw new Error("the merge offered no Undo");
    }
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    local.set = async (items) => {
      if (KEY_ENTRIES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    expect(await background.send("undoImport", { id: added.result.undoId })).toMatchObject({ ok: false });
    local.set = set;
    expect((fake.storage[KEY_ENTRIES] as { value: string }[]).map((entry) => entry.value)).toEqual(["kept.example", "more.example"]);
    // The lists in use are as they were too: the Undo works when it is tried again, and once only.
    expect(await background.send("undoImport", { id: added.result.undoId })).toEqual({ ok: true, result: { removed: 1, restored: 0, changedSince: 0 } });
    expect(fake.storage[KEY_ENTRIES]).toEqual(mine);
    expect(await background.send("undoImport", { id: added.result.undoId })).toMatchObject({ ok: false, code: "undo-gone" });
  });
});

describe("showing the message of a log entry", () => {
  it("opens the message in a tab by its Message-ID, and says when it is gone", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.folderMessages.set("f-junk", [FakeBrowser.header(7, "Growth <growth@leadgen.example>", "f-junk")]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("showMessage", { accountId: "account1", messageId: "msg-7@test" })).toEqual({ ok: true, result: { found: true } });
    expect(fake.openedMessages).toEqual([7]);
    expect(await background.send("showMessage", { accountId: "account1", messageId: "gone@test" })).toEqual({ ok: true, result: { found: false } });
    expect(await background.send("showMessage", { accountId: "account1", messageId: "" })).toEqual({ ok: true, result: { found: false } });
    expect(fake.openedMessages).toEqual([7]);
  });
});

describe("stored data that is not valid", () => {
  it("names the one setting that is wrong and sets only that one back, when the user asks", async () => {
    const entries = [{ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "manual", addedAt: 5 }];
    const settings = { ...defaultSettings(Date.now()), cutoff: 7, forwardingMailboxes: ["office@partner.example"] };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: entries });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { repair: ["cutoff"] } });
    // Nothing is repaired by itself.
    expect((fake.storage[KEY_SETTINGS] as { cutoff: number }).cutoff).toBe(7);
    // Only a setting that was named can be set back.
    expect(await background.send("repairSetting", { name: "prompt" })).toMatchObject({ ok: false });
    expect(await background.send("repairSetting", { name: "entries" })).toMatchObject({ ok: false });

    expect(await background.send("repairSetting", { name: "cutoff" })).toEqual({ ok: true, result: null });
    expect(fake.storage[KEY_SETTINGS]).toEqual({ ...settings, cutoff: 0.85 });
    expect(fake.storage[KEY_ENTRIES]).toEqual(entries);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { fatal: null, repair: null } });
    expect(await background.send("repairSetting", { name: "cutoff" })).toMatchObject({ ok: false });
  });

  it("offers no single repair when something other than a setting is wrong", async () => {
    const settings = { ...defaultSettings(Date.now()), cutoff: 7 };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: [{ list: "grey" }] });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    const status = await background.send("getStatus", {});
    expect(status).toMatchObject({ ok: true, result: { repair: null } });
    expect(status.ok && status.result.fatal).not.toBeNull();
    expect(await background.send("repairSetting", { name: "cutoff" })).toMatchObject({ ok: false });
    expect((fake.storage[KEY_SETTINGS] as { cutoff: number }).cutoff).toBe(7);
  });
});

describe("folders that cannot be right in a list", () => {
  const folder = (path: string) => ({ accountId: "account1", path });

  async function setup(settings: Record<string, unknown> = {}) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), ...settings } });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    const saved = (): ReturnType<typeof defaultSettings> => fake.storage[KEY_SETTINGS] as ReturnType<typeof defaultSettings>;
    return { fake, background, saved };
  }

  it("refuses the Inbox as a Sent folder, Sent as a monitored folder and Junk as the screening folder, with a code", async () => {
    const { background, saved } = await setup();
    expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [folder("/INBOX")] } })).toMatchObject({ ok: false, code: "folder-role" });
    expect(await background.send("updateSettings", { patch: { monitoredFoldersAdded: [folder("/Sent")] } })).toMatchObject({ ok: false, code: "folder-role" });
    expect(await background.send("updateSettings", { patch: { screeningFolders: [folder("/Junk")] } })).toMatchObject({ ok: false, code: "folder-role" });
    expect(saved()).toMatchObject({ sentFoldersAdded: [], monitoredFoldersAdded: [], screeningFolders: [] });
  });

  it("gives a folder one job: the screening folder cannot be monitored as well", async () => {
    const { background, saved } = await setup();
    expect(await background.send("updateSettings", { patch: { screeningFolders: [folder("/Screening")] } })).toMatchObject({ ok: true });
    expect(await background.send("updateSettings", { patch: { monitoredFoldersAdded: [folder("/Screening")] } })).toMatchObject({ ok: false, code: "folder-role" });
    expect(saved()).toMatchObject({ monitoredFoldersAdded: [], screeningFolders: [folder("/Screening")] });
  });

  it("leaves a folder that is stored on its list, lets other settings change, and lets it be removed", async () => {
    const { background, saved } = await setup({ sentFoldersAdded: [folder("/INBOX")] });
    expect(await background.send("updateSettings", { patch: { observation: true } })).toMatchObject({ ok: true });
    expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [folder("/INBOX"), folder("/Screening")] } })).toMatchObject({ ok: true });
    expect(saved().sentFoldersAdded).toEqual([folder("/INBOX"), folder("/Screening")]);
    expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [folder("/Screening")] } })).toMatchObject({ ok: true });
    // Once removed, it is not taken back.
    expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [folder("/Screening"), folder("/INBOX")] } })).toMatchObject({ ok: false, code: "folder-role" });
  });

  it("refuses a folder that is no real folder (a saved search, a unified folder, a tag) for every list, and the import skips it", async () => {
    const { fake, background, saved } = await setup();
    fake.extraFolders.push({ ...FakeBrowser.folder("/Clients"), isVirtual: true }, { ...FakeBrowser.folder("/Starred"), isTag: true });
    for (const path of ["/Clients", "/Starred"]) {
      expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [folder(path)] } })).toMatchObject({ ok: false, code: "folder-role" });
      expect(await background.send("updateSettings", { patch: { monitoredFoldersAdded: [folder(path)] } })).toMatchObject({ ok: false, code: "folder-role" });
      expect(await background.send("updateSettings", { patch: { screeningFolders: [folder(path)] } })).toMatchObject({ ok: false, code: "folder-role" });
    }
    expect(saved()).toMatchObject({ sentFoldersAdded: [], monitoredFoldersAdded: [], screeningFolders: [] });
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = structuredClone(exported.result.file);
    file.settings.screeningFolders = [{ account: "me@mycompany.example", path: "/Clients" }];
    file.settings.monitoredFoldersAdded = [{ account: "me@mycompany.example", path: "/Starred" }];
    const reply = await background.send("importData", { file, mode: "replace" });
    expect(reply).toMatchObject({ ok: true, result: { monitoredAdded: [], screeningSet: [] } });
    expect(saved()).toMatchObject({ monitoredFoldersAdded: [], screeningFolders: [] });
  });

  it("says how many messages the folder chosen in the menu holds already, and keeps when it was chosen, also by an import", async () => {
    const { fake, background, saved } = await setup();
    fake.folderMessages.set("f-screening", [FakeBrowser.header(1, "a@x.example", "f-screening"), FakeBrowser.header(2, "b@x.example", "f-screening")]);
    const before = Date.now();
    expect(await background.send("updateSettings", { patch: { screeningFolders: [folder("/Screening")] } })).toEqual({
      ok: true,
      result: { invalid: [], screeningHeld: [{ accountId: "account1", path: "/Screening", count: 2 }] },
    });
    const since = (fake.storage[KEY_META] as { screeningSince: Record<string, number> }).screeningSince.account1 ?? 0;
    expect(since).toBeGreaterThanOrEqual(before);
    // Another change keeps the folder and its time, and says nothing about the messages again.
    expect(await background.send("updateSettings", { patch: { cutoff: 0.5 } })).toEqual({ ok: true, result: { invalid: [], screeningHeld: [] } });
    expect((fake.storage[KEY_META] as { screeningSince: Record<string, number> }).screeningSince).toEqual({ account1: since });
    // An empty folder is chosen without a word; with none, the account has no time.
    fake.extraFolders.push(FakeBrowser.folder("/Later"));
    expect(await background.send("updateSettings", { patch: { screeningFolders: [folder("/Later")] } })).toMatchObject({ ok: true, result: { screeningHeld: [] } });
    expect(await background.send("updateSettings", { patch: { screeningFolders: [] } })).toMatchObject({ ok: true });
    expect((fake.storage[KEY_META] as { screeningSince: Record<string, number> }).screeningSince).toEqual({});
    // "Replace everything" with a file that sets the folder names it, and the folder counts from the import.
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = structuredClone(exported.result.file);
    file.settings.screeningFolders = [{ account: "me@mycompany.example", path: "/Screening" }];
    const imported = Date.now();
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true, result: { screeningSet: [folder("/Screening")] } });
    expect(saved().screeningFolders).toEqual([folder("/Screening")]);
    expect((fake.storage[KEY_META] as { screeningSince: Record<string, number> }).screeningSince.account1).toBeGreaterThanOrEqual(imported);
  });

  it("keeps when a folder was added to the monitored folders: on the Incoming pane, again after it was removed, and by an import", async () => {
    const { fake, background } = await setup();
    const since = (): Record<string, number> => (fake.storage[KEY_META] as { monitoredSince: Record<string, number> }).monitoredSince;
    const key = "account1 /Screening";
    const added = Date.now();
    expect(await background.send("updateSettings", { patch: { monitoredFoldersAdded: [folder("/Screening")] } })).toMatchObject({ ok: true });
    const first = since()[key] ?? 0;
    expect(first).toBeGreaterThanOrEqual(added);
    // Another change keeps it; removed, it has none.
    expect(await background.send("updateSettings", { patch: { cutoff: 0.5 } })).toMatchObject({ ok: true });
    expect(since()).toEqual({ [key]: first });
    expect(await background.send("updateSettings", { patch: { monitoredFoldersAdded: [] } })).toMatchObject({ ok: true });
    expect(since()).toEqual({});
    // "Replace everything" with a file that adds it: it counts from the import.
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = structuredClone(exported.result.file);
    file.settings.monitoredFoldersAdded = [{ account: "me@mycompany.example", path: "/Screening" }];
    const imported = Date.now();
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true });
    expect(since()[key]).toBeGreaterThanOrEqual(imported);
  });

  it("makes an existing folder of that name the screening folder, unless it has another job", async () => {
    // The fake answers a message key with the key itself, so that is the name of the folder.
    const name = "/screeningFolderName";
    const free = await setup();
    free.fake.extraFolders.push(FakeBrowser.folder(name));
    const creating = Date.now();
    expect(await free.background.send("createScreeningFolder", { accountId: "account1" })).toEqual({ ok: true, result: { path: name } });
    expect(free.saved().screeningFolders).toEqual([folder(name)]);
    // It is the screening folder from now on: what it held before stays where it is.
    expect((free.fake.storage[KEY_META] as { screeningSince: Record<string, number> }).screeningSince.account1).toBeGreaterThanOrEqual(creating);

    const monitored = await setup({ monitoredFoldersAdded: [folder(name)] });
    monitored.fake.extraFolders.push(FakeBrowser.folder(name));
    expect(await monitored.background.send("createScreeningFolder", { accountId: "account1" })).toMatchObject({ ok: false, code: "folder-role" });
    expect(monitored.saved().screeningFolders).toEqual([]);

    // Inside the Inbox, where some servers put it.
    const nested = await setup();
    nested.fake.extraFolders.push(FakeBrowser.folder(`/INBOX${name}`));
    expect(await nested.background.send("createScreeningFolder", { accountId: "account1" })).toEqual({ ok: true, result: { path: `/INBOX${name}` } });
  });
});

describe("list entries from the settings page", () => {
  async function setup(entries: unknown[] = []) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ENTRIES]: entries });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    return { fake, background };
  }

  it("adds an entry whose kind follows from the value", async () => {
    const { fake, background } = await setup();
    expect(await background.send("addEntry", { list: "black", value: "Mail.Outreach.example", scope: "all" })).toEqual({
      ok: true,
      // With what takes the add back: the key of the new entry.
      result: {
        value: "outreach.example",
        list: "black",
        result: "added",
        undo: { remove: ["domain all outreach.example"], restore: [], wrote: [{ list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "manual", addedAt: expect.any(Number) }] },
      },
    });
    expect(await background.send("addEntry", { list: "white", value: "Anna@Customer.example", scope: "all" })).toMatchObject({
      ok: true,
      result: { value: "anna@customer.example", list: "white", undo: { remove: ["address all anna@customer.example"] } },
    });
    expect(fake.storage[KEY_ENTRIES]).toHaveLength(2);
  });

  it("hands the page what takes an add back exactly: the new entry goes, a moved or changed one comes back as it was", async () => {
    const blocked = { list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "ai", addedAt: 5 };
    const learned = { list: "white", kind: "address", value: "anna@customer.example", scope: "all", source: "sent", addedAt: 6 };
    const { fake, background } = await setup([blocked, learned]);
    const undo = async (reply: Awaited<ReturnType<typeof background.send<"addEntry">>>): Promise<void> => {
      if (!reply.ok) {
        throw new Error(reply.error);
      }
      await background.send("removeEntries", { keys: reply.result.undo.remove });
      await background.send("restoreEntries", { entries: reply.result.undo.restore });
    };

    // A new entry: Undo removes it.
    const added = await background.send("addEntry", { list: "white", value: "new@customer.example", scope: "all" });
    expect(added).toMatchObject({ ok: true, result: { result: "added", undo: { remove: ["address all new@customer.example"], restore: [] } } });
    await undo(added);
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked, learned]);

    // An entry of the other list is moved: Undo puts it back with its list, its source and its date.
    const moved = await background.send("addEntry", { list: "white", value: "outreach.example", scope: "all" });
    expect(moved).toMatchObject({ ok: true, result: { result: "moved", undo: { remove: [], restore: [blocked] } } });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "outreach.example", source: "manual" }, learned]);
    await undo(moved);
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked, learned]);

    // An entry made by learning becomes one made by hand: Undo gives it its source back.
    const marked = await background.send("addEntry", { list: "white", value: "anna@customer.example", scope: "all" });
    expect(marked).toMatchObject({ ok: true, result: { result: "source-updated", undo: { remove: [], restore: [learned] } } });
    await undo(marked);
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked, learned]);

    // Nothing changed: there is nothing to take back.
    await background.send("addEntry", { list: "white", value: "hand@customer.example", scope: "all" });
    expect(await background.send("addEntry", { list: "white", value: "hand@customer.example", scope: "all" })).toMatchObject({
      ok: true,
      result: { result: "unchanged", undo: { remove: [], restore: [] } },
    });
  });

  it("answers a value that is neither an address nor a domain with a code for the page to translate", async () => {
    const { fake, background } = await setup();
    expect(await background.send("addEntry", { list: "white", value: "not an address", scope: "all" })).toEqual({
      ok: false,
      error: "value: not a domain",
      code: "entry-invalid",
    });
    expect(fake.storage[KEY_ENTRIES]).toEqual([]);
  });

  it("puts removed entries back exactly as they were", async () => {
    const learned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 123 };
    const { fake, background } = await setup([learned]);
    expect(await background.send("removeEntries", { keys: ["domain all customer.example"] })).toEqual({ ok: true, result: { removed: 1, changedSince: 0 } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([]);
    expect(await background.send("restoreEntries", { entries: [learned as never], wrote: [] })).toEqual({ ok: true, result: { restored: 1, changedSince: 0 } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([learned]);
  });

  it("takes an add or a removal back only while the key still holds what it left, and says so", async () => {
    const { fake, background } = await setup();
    const added = await background.send("addEntry", { list: "black", value: "outreach.example", scope: "all" });
    if (!added.ok) {
      throw new Error(added.error);
    }
    // Moved to the white list by hand since: the Undo of the add leaves that decision alone.
    await background.send("addEntry", { list: "white", value: "outreach.example", scope: "all" });
    expect(await background.send("removeEntries", { keys: added.result.undo.remove, wrote: added.result.undo.wrote })).toEqual({ ok: true, result: { removed: 0, changedSince: 1 } });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "outreach.example" }]);
    // A removal whose key holds a new entry since is not put back over it.
    const old = { list: "black", kind: "domain", value: "outreach.example", scope: "all", source: "scan", addedAt: 1 };
    expect(await background.send("restoreEntries", { entries: [old as never], wrote: [] })).toEqual({ ok: true, result: { restored: 0, changedSince: 1 } });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "outreach.example" }]);
  });

  it("knows what an add left from the moment of the add, also when the entry changes while it is stored", async () => {
    const { fake, background } = await setup();
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    // While the block is being written, the domain is trusted by hand in another window: the newer decision.
    let trusted: Promise<unknown> | null = null;
    local.set = async (items) => {
      if (KEY_ENTRIES in items && trusted === null) {
        trusted = background.send("addEntry", { list: "white", value: "outreach.example", scope: "all" });
        await settle();
      }
      await set(items);
    };
    const added = await background.send("addEntry", { list: "black", value: "outreach.example", scope: "all" });
    await trusted;
    local.set = set;
    if (!added.ok) {
      throw new Error(added.error);
    }
    expect(added.result.undo.wrote).toMatchObject([{ list: "black", value: "outreach.example", source: "manual" }]);
    expect(await background.send("removeEntries", { keys: added.result.undo.remove, wrote: added.result.undo.wrote })).toEqual({ ok: true, result: { removed: 0, changedSince: 1 } });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "outreach.example", source: "manual" }]);
  });

  it("leaves the lists as they were when a change of the Lists pane cannot be stored, so that it can be tried again", async () => {
    const learned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 123 };
    const { fake, background } = await setup([learned]);
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    local.set = async (items) => {
      if (KEY_ENTRIES in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    expect(await background.send("removeEntries", { keys: ["domain all customer.example"] })).toMatchObject({ ok: false });
    expect(await background.send("addEntry", { list: "black", value: "outreach.example", scope: "all" })).toMatchObject({ ok: false });
    expect(await background.send("restoreEntries", { entries: [{ ...learned, value: "partner.example" } as never], wrote: [] })).toMatchObject({ ok: false });
    local.set = set;
    // Nothing changed: the removal works when it is tried again, and nothing of the failed add or restore is stored with it.
    expect(await background.send("removeEntries", { keys: ["domain all customer.example"] })).toEqual({ ok: true, result: { removed: 1, changedSince: 0 } });
    // Only the user's own domain, which the start puts on the white list, is left.
    expect((fake.storage[KEY_ENTRIES] as { source: string }[]).filter((entry) => entry.source !== "identity")).toEqual([]);
  });

  it("restores nothing that is not a valid entry", async () => {
    const { fake, background } = await setup();
    const broken = { list: "white", kind: "domain", value: "Not Normalized.example", scope: "all", source: "scan", addedAt: 1 };
    expect(await background.send("restoreEntries", { entries: [broken as never] })).toMatchObject({ ok: false });
    expect(await background.send("restoreEntries", { entries: "all of them" as never })).toMatchObject({ ok: false });
    expect(fake.storage[KEY_ENTRIES]).toEqual([]);
  });
});

describe("the message for the people who run a sender's mail", () => {
  const failed = {
    time: 1,
    accountId: "account1",
    account: "Work",
    sender: "jan@klient.example",
    via: "",
    subject: "Offer",
    outcome: "spam",
    action: "junk",
    score: 0.97,
    accessPoint: "Jev",
    reason: "sender-failed-spam",
    detail: "dmarc=fail header.from=klient.example, dkim=none, spf=fail smtp.mailfrom=klient.example",
    observed: false,
    test: false,
    messageId: "msg-9@test",
  } as const;

  it("opens a draft to the sender, from the account the message came to, and sends, moves and lists nothing", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("senderReport", { entry: failed })).toEqual({ ok: true, result: null });
    expect(fake.drafts).toHaveLength(1);
    expect(fake.drafts[0]).toMatchObject({ to: ["jan@klient.example"], subject: "itReportSubject(klient.example)", isPlainText: true, identityId: "identity1" });
    const body = fake.drafts[0]?.plainTextBody as string;
    expect(body.split("\n")).toEqual(
      expect.arrayContaining([
        "itReportIntro(jan@klient.example)",
        "1. itReport_spf_fail(klient.example)",
        "2. itReport_dkim_none",
        "3. itReport_dmarc_fail(klient.example)",
        "itReportRaw(dmarc=fail (klient.example), dkim=none, spf=fail (klient.example))",
        "itReportEffect(klient.example)",
      ]),
    );
    expect(fake.moves).toEqual([]);
    expect(fake.storage[KEY_ENTRIES] ?? []).toEqual([]);
  });

  it("is refused for a decision that offers none, whatever a page sends", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("senderReport", { entry: { ...failed, reason: "ai-unverified" } })).toMatchObject({ ok: false });
    expect(await background.send("senderReport", { entry: { ...failed, via: "forwarder@partner.example" } })).toMatchObject({ ok: false });
    expect(await background.send("senderReport", { entry: { ...failed, detail: "none" } })).toMatchObject({ ok: false });
    expect(await background.send("senderReport", { entry: "x" as never })).toMatchObject({ ok: false });
    expect(fake.drafts).toEqual([]);
  });
});

describe("undoing a decision from the log", () => {
  const spam = {
    time: 1,
    accountId: "account1",
    account: "Work",
    sender: "growth@leadgen.example",
    via: "",
    subject: "Quick question",
    outcome: "spam",
    action: "junk",
    score: 0.97,
    accessPoint: "Jev",
    reason: "ai-above",
    detail: "leadgen.example [all]",
    observed: false,
    test: false,
    messageId: "msg-7@test",
  } as const;

  async function setup() {
    const blocked = { list: "black", kind: "domain", value: "leadgen.example", scope: "all", source: "ai", addedAt: 5 };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ENTRIES]: [blocked] });
    fake.folderMessages.set("f-junk", [FakeBrowser.header(7, "Growth <growth@leadgen.example>", "f-junk")]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    return { fake, background, blocked };
  }

  it("trusts the sender of the entry, moves its message back to the Inbox, and can be taken back", async () => {
    const { fake, background, blocked } = await setup();
    const done = await background.send("logAction", { entry: spam, action: "trust" });
    expect(done).toMatchObject({
      ok: true,
      result: { list: "white", change: "move", target: { kind: "domain", value: "leadgen.example" }, scope: "all", move: "moved" },
    });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", kind: "domain", value: "leadgen.example", source: "manual" }]);
    expect(fake.moves).toEqual([{ ids: [7], folderId: "f-inbox" }]);

    if (!done.ok) {
      throw new Error(done.error);
    }
    expect(await background.send("undoLogAction", { undo: done.result.undo })).toEqual({ ok: true, result: { move: "moved", failure: "", kept: [] } });
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked]);
    expect(fake.moves[1]).toEqual({ ids: [7], folderId: "f-junk" });
  });

  it("still changes the lists when the message is gone, and says that it was not found", async () => {
    const { fake, background } = await setup();
    fake.folderMessages.clear();
    expect(await background.send("logAction", { entry: spam, action: "trust" })).toMatchObject({ ok: true, result: { change: "move", move: "not-found" } });
    expect(fake.storage[KEY_ENTRIES]).toMatchObject([{ list: "white", value: "leadgen.example" }]);
    expect(fake.moves).toEqual([]);
  });

  it("refuses an unknown action, an entry that is not a log entry and an undo that is not one", async () => {
    const { fake, background, blocked } = await setup();
    expect(await background.send("logAction", { entry: spam, action: "delete" as never })).toMatchObject({ ok: false });
    expect(await background.send("logAction", { entry: { ...spam, outcome: "deleted" } as never, action: "trust" })).toMatchObject({ ok: false });
    expect(await background.send("undoLogAction", { undo: { accountId: "account1", messageId: "m", remove: [], restore: [{ list: "white" }], move: null } as never })).toMatchObject({ ok: false });
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked]);
    expect(fake.moves).toEqual([]);
  });

  it("takes only an action the row offers: a decision whose message only moves never lists anybody", async () => {
    const { fake, background, blocked } = await setup();
    const trusted = { ...spam, outcome: "trusted", action: "none", reason: "white-domain", detail: "", sender: "ceo@customer.example" } as const;
    const unread: LogEntry = { ...trusted, unread: true };
    const failed: LogEntry = { ...trusted, outcome: "no-verdict", reason: "sender-failed" };
    for (const entry of [unread, failed]) {
      expect(await background.send("logAction", { entry, action: "block" })).toMatchObject({ ok: false });
      expect(await background.send("logAction", { entry, action: "trust" })).toMatchObject({ ok: false });
    }
    expect(await background.send("logAction", { entry: spam, action: "block" })).toMatchObject({ ok: false });
    expect(fake.storage[KEY_ENTRIES]).toEqual([blocked]);
    expect(fake.moves).toEqual([]);
  });

  it("answers an action on one of the user's own addresses with a code", async () => {
    const { background } = await setup();
    // Block only moves such a message; trusting it is refused.
    expect(await background.send("logAction", { entry: { ...spam, sender: "me@mycompany.example" }, action: "trust" })).toMatchObject({
      ok: false,
      code: "own-address",
    });
  });
});

describe("the domains the user names as the mail server's", () => {
  it("are stored as registrable domains by the settings request, which says what names no domain", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(await background.send("updateSettings", { patch: { serverDomains: ["Office.Shop.example", "co.uk", "shop.example"] } })).toMatchObject({ ok: true, result: { invalid: ["co.uk"] } });
    expect((fake.storage[KEY_SETTINGS] as { serverDomains: string[] }).serverDomains).toEqual(["shop.example"]);
    // Taken off again, the list is empty: nothing but this request sets it.
    expect(await background.send("updateSettings", { patch: { serverDomains: [] } })).toMatchObject({ ok: true, result: { invalid: [] } });
    expect((fake.storage[KEY_SETTINGS] as { serverDomains: string[] }).serverDomains).toEqual([]);
  });
});

describe("the models of a service that is not saved yet", () => {
  const draft = { type: "openai-chat", name: "New", enabled: true, endpoint: COLLECTOR, model: "" } as const;

  it("asks the host of the unsaved definition with the key being typed, and stores nothing", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.granted.add("https://collector.example/*");
    const http = fakeFetch(() => jsonResponse({ data: [{ id: "model-a" }, { id: "models/model-b" }] }));
    const background = await loadBackground(fake, http.fetch);
    expect(await background.send("listModelsFor", { id: null, definition: draft, apiKey: "typed-key" })).toEqual({
      ok: true,
      result: [
        { id: "model-a", label: "model-a" },
        { id: "model-b", label: "model-b" },
      ],
    });
    expect(http.requests.map((request) => [request.url, request.headers.authorization])).toEqual([[`${COLLECTOR}/models`, "Bearer typed-key"]]);
    expect(fake.storage[KEY_ACCESS_POINTS]).toBeUndefined();
  });

  it("sends nothing to a host this computer has not granted", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const http = fakeFetch(() => jsonResponse({ data: [{ id: "model-a" }] }));
    const background = await loadBackground(fake, http.fetch);
    expect(await background.send("listModelsFor", { id: null, definition: draft, apiKey: "typed-key" })).toMatchObject({ ok: false });
    expect(http.requests).toHaveLength(0);
  });

  it("uses the stored key of the service being edited when none was typed", async () => {
    const saved = accessPoint({ id: "saved", type: "openai-chat", endpoint: COLLECTOR, apiKey: "stored-key" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [saved] });
    fake.granted.add("https://collector.example/*");
    const http = fakeFetch(() => jsonResponse({ data: [{ id: "model-a" }] }));
    const background = await loadBackground(fake, http.fetch);
    await background.send("listModelsFor", { id: "saved", definition: draft, apiKey: null });
    expect(http.requests[0]?.headers.authorization).toBe("Bearer stored-key");
    // The stored service is not changed by looking at a draft of it.
    expect(stored(fake)).toEqual([saved]);
    expect(await background.send("listModelsFor", { id: "gone", definition: draft, apiKey: null })).toEqual({ ok: false, error: "errorAccessPointGone" });
  });

  it("lists the models of a ChatGPT plan with the sign-in of the stored service, and of none without one", async () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, earliestRefreshAt: 0, scopes: [] };
    const plan = accessPoint({ id: "plan", name: "ChatGPT plan", type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "", apiKey: "", auth });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [plan] });
    fake.granted.add("https://auth.openai.com/*");
    fake.granted.add("https://api.openai.com/*");
    const http = fakeFetch(() => jsonResponse({ models: [{ slug: "gpt-6-luna", visibility: "list" }, { slug: "hidden", visibility: "hide" }] }));
    const background = await loadBackground(fake, http.fetch);
    const definition = { type: "chatgpt", name: "ChatGPT plan", enabled: true, endpoint: "", model: "" } as const;
    expect(await background.send("listModelsFor", { id: "plan", definition, apiKey: null })).toEqual({ ok: true, result: [{ id: "gpt-6-luna", label: "gpt-6-luna" }] });
    expect(http.requests.map((request) => [request.url, request.headers.authorization])).toEqual([[CHATGPT_MODELS_URL, "Bearer a"]]);
    expect(await background.send("listModelsFor", { id: null, definition, apiKey: null })).toMatchObject({ ok: false, error: "errorChatgptNeedsSignIn" });
    expect(http.requests).toHaveLength(1);
  });
});

describe("showing something in the settings page from the popup", () => {
  const target = { pane: "log", logKey: "entry-1" };

  it("tells an open settings page at once and hands the target to a page that opens, once", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("takeSettingsTarget", {})).toEqual({ ok: true, result: { target: null } });
    expect(await background.send("showInSettings", target)).toEqual({ ok: true, result: null });
    expect(fake.pageEvents).toEqual([{ blockSpamEvent: "show", target }]);
    expect(await background.send("takeSettingsTarget", {})).toEqual({ ok: true, result: { target } });
    expect(await background.send("takeSettingsTarget", {})).toEqual({ ok: true, result: { target: null } });
  });

  it("forgets the target when no page asked for it within half a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await background.send("showInSettings", { pane: "overview", logKey: null });
    vi.setSystemTime(Date.now() + 31_000);
    expect(await background.send("takeSettingsTarget", {})).toEqual({ ok: true, result: { target: null } });
  });

  it("refuses a target that names no pane", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    expect(await background.send("showInSettings", { pane: 7, logKey: null } as never)).toMatchObject({ ok: false });
    expect(fake.pageEvents).toEqual([]);
  });
});

describe("import", () => {
  it("answers a file that is not valid with a code, so the page can say so in the user's language", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    const reply = await background.send("importData", { file: { format: "something else" }, mode: "merge" });
    expect(reply).toMatchObject({ ok: false, code: "import-invalid" });
    expect(fake.storage[KEY_ENTRIES]).toBeUndefined();
  });

  it("names a replaced ChatGPT service whose end of session OpenAI did not confirm", async () => {
    const plan = accessPoint({ id: "plan", name: "Work plan", type: "chatgpt", auth: { clientId: "oaiapp_1", subject: "s", email: "e@example.com", idToken: "i", accessToken: "a", refreshToken: "refresh-1", expiresAt: 1, earliestRefreshAt: 0, scopes: [] } });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [plan] });
    const openai = await fakeOpenAi();
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    const background = await loadBackground(fake, openai.http.fetch);
    await settle();
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const reply = await background.send("importData", { file: { ...exported.result.file, accessPoints: [] }, mode: "replace" });
    expect(reply).toMatchObject({ ok: true, result: { mode: "replace", unconfirmed: ["Work plan"], signInsEnded: true } });
    expect(fake.storage[KEY_ACCESS_POINTS]).toEqual([]);
    // Its session is kept to be ended at the next start, as when the service is removed.
    expect(fake.storage.pendingRevocations).toEqual([{ id: "plan", name: "Work plan", clientId: "oaiapp_1", refreshToken: "refresh-1" }]);
  });

  /** A signed-in ChatGPT service whose access token has expired, so that a test of it renews the sign-in first. */
  async function replacing(revoke: (token: string) => number) {
    const auth = { clientId: "oaiapp_1", subject: "s", email: "e@example.com", idToken: "i", accessToken: "a", refreshToken: "refresh-1", expiresAt: 1, earliestRefreshAt: 0, scopes: [] };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [accessPoint({ id: "plan", name: "Work plan", type: "chatgpt", model: "gpt-6-luna", auth })] });
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    openai.handlers[REVOKE_URL] = (request) => new Response("", { status: revoke(request.form.token ?? "") });
    const background = await loadBackground(fake, openai.http.fetch);
    await settle();
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    return { fake, openai, background, file: { ...exported.result.file, accessPoints: [] } };
  }

  it("ends the session that a renewal running during Replace gets, and names it when OpenAI does not confirm that", async () => {
    const { fake, openai, background, file } = await replacing((token) => (token === "refresh-2" ? 503 : 200));
    const test = background.send("testAccessPoint", { id: "plan" });
    await settleUntil(() => openai.http.requests.some((request) => request.url === TOKEN_URL));
    const importing = background.send("importData", { file, mode: "replace" });
    await settle();
    openai.release();
    expect(await importing).toMatchObject({ ok: true, result: { mode: "replace", unconfirmed: ["Work plan"] } });
    expect(await test).toMatchObject({ ok: true, result: { ok: false } });
    expect([...openai.revoked()].sort()).toEqual(["refresh-1", "refresh-2"]);
    // Nothing of the renewed sign-in is stored or sent with.
    expect(fake.storage[KEY_ACCESS_POINTS]).toEqual([]);
    expect(openai.http.requests.filter((request) => request.url === CHATGPT_RESPONSES_URL)).toHaveLength(0);
  });

  it.each([true, false])("keeps the newest token of a renewal that ends while the file is being stored when that fails, and ends its session when it is stored (stored: %s)", async (works) => {
    const { fake, openai, background, file } = await replacing(() => 200);
    openai.handlers[CHATGPT_RESPONSES_URL] = () => jsonResponse({ error: { message: "busy" } }, 500);
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    const written = deferred<void>();
    local.set = async (items) => {
      if (Array.isArray(items[KEY_ACCESS_POINTS]) && items[KEY_ACCESS_POINTS].length === 0) {
        await written.promise;
        if (!works) {
          throw new Error("disk full");
        }
      }
      await set(items);
    };
    const test = background.send("testAccessPoint", { id: "plan" });
    await settleUntil(() => openai.http.requests.some((request) => request.url === TOKEN_URL));
    const importing = background.send("importData", { file, mode: "replace" });
    await settle();
    // The renewal has its answer, with a token that replaces the one before, while the file is being stored.
    openai.release();
    await settle();
    expect(openai.revoked()).toEqual([]);
    written.resolve();
    expect(await importing).toMatchObject({ ok: works });
    await test;
    await settle();
    expect([...new Set(openai.revoked())].sort()).toEqual(works ? ["refresh-1", "refresh-2"] : []);
    expect(chatgptPoints(fake).map((point) => point.auth?.refreshToken)).toEqual(works ? [] : ["refresh-2"]);
    expect(fake.storage.pendingRevocations).toBeUndefined();
  });

  it("says that a replaced sign-in ended also when OpenAI confirmed it, so that the report names the login on OpenAI's own page", async () => {
    const { openai, background, file } = await replacing(() => 200);
    openai.release();
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true, result: { mode: "replace", unconfirmed: [], signInsEnded: true } });
    expect(openai.revoked()).toEqual(["refresh-1"]);
  });

  it("puts the settings of a replacing file into effect at once: the check every 5 minutes ends, and starts again with the next file", async () => {
    const { fake, background, file } = await replacing(() => 200);
    expect(fake.alarms.has("tick")).toBe(true);
    const settings = file.settings;
    for (const periodicCheck of [false, true]) {
      expect(await background.send("importData", { file: { ...file, settings: { ...settings, periodicCheck, answerSeconds: 60 } }, mode: "replace" })).toMatchObject({ ok: true });
      expect(fake.alarms.has("tick")).toBe(periodicCheck);
      expect(fake.storage[KEY_SETTINGS]).toMatchObject({ periodicCheck, answerSeconds: 60 });
    }
  });

  it("takes the replaced sign-ins out before it stores the file, and puts them back when the file cannot be stored", async () => {
    const { fake, openai, background, file } = await replacing(() => 200);
    openai.release();
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    const written = deferred<void>();
    let failing = false;
    local.set = async (items) => {
      if (KEY_ACCESS_POINTS in items && Array.isArray(items[KEY_ACCESS_POINTS]) && items[KEY_ACCESS_POINTS].length === 0) {
        await written.promise;
        if (failing) {
          throw new Error("disk full");
        }
      }
      await set(items);
    };
    // While the file is being stored, the sign-in it replaces is gone: a test of the service renews nothing and sends nothing.
    const importing = background.send("importData", { file, mode: "replace" });
    await settle();
    expect(await background.send("testAccessPoint", { id: "plan" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(openai.http.requests.filter((request) => request.url === TOKEN_URL || request.url === CHATGPT_RESPONSES_URL)).toEqual([]);
    failing = true;
    written.resolve();
    expect(await importing).toMatchObject({ ok: false });
    local.set = set;
    // Nothing was replaced: the service keeps its sign-in, in memory and in storage, and no session was ended.
    expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ refreshToken: "refresh-1" });
    expect(openai.revoked()).toEqual([]);
    await background.send("testAccessPoint", { id: "plan" });
    expect(openai.http.requests.some((request) => request.url === TOKEN_URL)).toBe(true);
  });

  it("keeps the services of a replacing file when one it replaces answers while the file is stored", async () => {
    const old = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR, lastError: "HTTP 500" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [old] });
    fake.granted.add("https://collector.example/*");
    const answer = deferred<void>();
    const http = fakeFetch(
      workingModel(async () => {
        await answer.promise;
        return jsonResponse({ choices: [{ message: { content: "0.97" } }] });
      }),
    );
    const background = await loadBackground(fake, http.fetch);
    await settle();
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    const written = deferred<void>();
    local.set = async (items) => {
      await set(items);
      if (Array.isArray(items[KEY_ACCESS_POINTS]) && items[KEY_ACCESS_POINTS].length === 0) {
        await written.promise;
      }
    };
    const test = background.send("testAccessPoint", { id: "ai" });
    await settleUntil(() => http.requests.length > 0);
    const importing = background.send("importData", { file: { ...exported.result.file, accessPoints: [] }, mode: "replace" });
    await settleUntil(() => stored(fake).length === 0);
    // The answer clears the last error of the service, which is stored.
    answer.resolve();
    await settle();
    written.resolve();
    expect(await importing).toMatchObject({ ok: true });
    expect(await test).toMatchObject({ ok: true, result: { ok: true } });
    expect(stored(fake)).toEqual([]);
  });

  it("stores the replaced sign-ins again after a failed import when something else stored the services meanwhile", async () => {
    const { fake, background, file } = await replacing(() => 200);
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    local.set = async (items) => {
      if (Array.isArray(items[KEY_ACCESS_POINTS]) && items[KEY_ACCESS_POINTS].length === 0) {
        // Another service is stored while the file is: with it go the services as they are in memory, without their sign-ins.
        await set({ [KEY_ACCESS_POINTS]: (fake.storage[KEY_ACCESS_POINTS] as AccessPoint[]).map((point) => ({ ...point, auth: null })) });
        throw new Error("disk full");
      }
      await set(items);
    };
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: false });
    expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ refreshToken: "refresh-1" });
  });
});

describe("ChatGPT sign-in", () => {
  async function setup() {
    const fake = new FakeBrowser();
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    return { fake, openai, background };
  }

  it("ends the session of a sign-in refused after the exchange, and says so when OpenAI does not confirm it", async () => {
    for (const status of [200, 503]) {
      const { fake, openai, background } = await setup();
      const exchange = openai.handlers[TOKEN_URL];
      // Plan use was not granted: the sign-in is refused after OpenAI issued its session.
      openai.handlers[TOKEN_URL] = async (request) => {
        const answer = await (exchange as Handler)(request);
        const body = (await answer.json()) as Record<string, unknown>;
        return jsonResponse({ ...body, scope: "openid profile email offline_access" });
      };
      openai.handlers[REVOKE_URL] = () => new Response("", { status });
      const callback = await startSignIn(background, openai.session);
      openai.release();
      const reply = await background.send("finishSignIn", { url: callback });
      expect(reply).toMatchObject({ ok: false });
      const error = reply.ok ? "" : reply.error;
      expect(error).toContain("signInError_plan_not_enabled");
      expect(error.includes("signInSessionOpen"), String(status)).toBe(status !== 200);
      // The page hears only that the session is open, never its token.
      expect(JSON.stringify(reply)).not.toContain("refresh-new");
      expect(openai.revoked()).toEqual(["refresh-new"]);
      expect(chatgptPoints(fake)).toEqual([]);
      // A session OpenAI did not confirm is kept to be ended, privately, and the next start ends it.
      expect(fake.storage.pendingRevocations, String(status)).toEqual(status === 200 ? undefined : [{ id: "", name: "chatgptDefaultName", clientId: expect.any(String), refreshToken: "refresh-new" }]);
      if (status !== 200) {
        openai.handlers[REVOKE_URL] = () => new Response("", { status: 200 });
        await loadBackground(fake, openai.http.fetch);
        await settle();
        expect(openai.revoked()).toEqual(["refresh-new", "refresh-new"]);
        expect(fake.storage.pendingRevocations).toBeUndefined();
      }
    }
  });

  it("keeps the session of an attempt called off during the exchange to be ended, when OpenAI does not confirm its end", async () => {
    const { fake, openai, background } = await setup();
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    const callback = await startSignIn(background, openai.session);
    const finishing = background.send("finishSignIn", { url: callback });
    await settleUntil(() => openai.http.requests.some((request) => request.url === TOKEN_URL));
    // Cancelled while the code is exchanged: the session OpenAI issues is not used.
    await background.send("cancelSignIn", {});
    openai.release();
    const reply = await finishing;
    expect(reply).toMatchObject({ ok: false });
    expect(JSON.stringify(reply)).toContain("signInSessionOpen");
    expect(JSON.stringify(reply)).not.toContain("refresh-new");
    expect(chatgptPoints(fake)).toEqual([]);
    expect(fake.storage.pendingRevocations).toEqual([{ id: "", name: "chatgptDefaultName", clientId: expect.any(String), refreshToken: "refresh-new" }]);
  });

  it("exchanges a code once when the capture and a pasted address both arrive", async () => {
    const { fake, openai, background } = await setup();
    const callback = await startSignIn(background, openai.session);
    const captured = background.send("finishSignIn", { url: callback });
    const pasted = background.send("finishSignIn", { url: callback });
    await settle();
    openai.release();
    expect(await captured).toEqual({ ok: true, result: null });
    expect(await pasted).toEqual({ ok: true, result: null });
    expect(openai.http.requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(1);
    expect(chatgptPoints(fake)).toHaveLength(1);
    expect(chatgptPoints(fake)[0]).toMatchObject({ enabled: true, model: "newest:luna", effort: "medium", auth: { refreshToken: "refresh-new" } });
  });

  it("starts a new service with a model the account has: Luna, or else the first of its list, and keeps Luna while the list cannot be read", async () => {
    const list = (...slugs: string[]) => () => jsonResponse({ models: slugs.map((slug) => ({ slug, visibility: "list" })) });
    for (const [models, expected] of [
      [list("gpt-6.3-astra", "gpt-6.4-luna"), { model: "newest:luna", effort: "medium", newest: { family: "luna", id: "gpt-6.4-luna" } }],
      [list("gpt-6.3-astra", "gpt-6.1-terra"), { model: "newest:astra", effort: "medium", newest: { family: "astra", id: "gpt-6.3-astra" } }],
      [list("gpt-oss"), { model: "gpt-oss", effort: undefined, newest: undefined }],
      [() => new Response("", { status: 503 }), { model: "newest:luna", effort: "medium", newest: undefined }],
    ] as const) {
      const { fake, openai, background } = await setup();
      openai.handlers[CHATGPT_MODELS_URL] = models;
      const callback = await startSignIn(background, openai.session);
      const finishing = background.send("finishSignIn", { url: callback });
      await settle();
      openai.release();
      expect(await finishing, expected.model).toEqual({ ok: true, result: null });
      const { model, effort, newest } = chatgptPoints(fake)[0] as AccessPoint;
      expect({ model, effort, newest }, expected.model).toMatchObject(expected);
    }
  });

  it("names a new service by what it is, numbers the next ones and never names the account it signs in with", async () => {
    const { fake, openai, background } = await setup();
    const signInOnce = async (): Promise<void> => {
      const callback = await startSignIn(background, openai.session);
      const finishing = background.send("finishSignIn", { url: callback });
      await settle();
      openai.release();
      expect(await finishing).toEqual({ ok: true, result: null });
    };
    await signInOnce();
    expect(chatgptPoints(fake).map((point) => point.name)).toEqual(["chatgptDefaultName"]);
    await signInOnce();
    await signInOnce();
    expect(chatgptPoints(fake).map((point) => point.name)).toEqual(["chatgptDefaultName", "chatgptNumberedName(2)", "chatgptNumberedName(3)"]);
    // The address stays with the sign-in, which the editor shows, and out of the name that the Log and backups carry.
    expect(chatgptPoints(fake).every((point) => !point.name.includes("user@example.com") && point.auth?.email === "user@example.com")).toBe(true);
    // A name the user chose stays as it is, and the first free number is taken.
    const second = chatgptPoints(fake)[1] as AccessPoint;
    const renamed = await background.send("saveAccessPoint", {
      id: second.id,
      definition: { type: "chatgpt", name: "Work plan", enabled: true, endpoint: second.endpoint, model: second.model, effort: second.effort },
      apiKey: null,
      base: { type: "chatgpt", name: second.name, endpoint: second.endpoint, model: second.model, effort: second.effort },
    });
    expect(renamed).toMatchObject({ ok: true });
    await signInOnce();
    expect(chatgptPoints(fake).map((point) => point.name)).toEqual(["chatgptDefaultName", "Work plan", "chatgptNumberedName(3)", "chatgptNumberedName(2)"]);
  });

  it("lets a new service wait for the scan while protection is on and nobody was learned, unless the user said to use it anyway", async () => {
    const protectedSetup = async () => {
      const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 } });
      for (const origin of CHATGPT_ORIGINS) {
        fake.granted.add(origin);
      }
      // One sent message, so that the scan finds the Sent folder loaded.
      fake.folderMessages.set("f-sent", [FakeBrowser.header(90, "me@mycompany.example", "f-sent")]);
      // The scan of the sent mail is held back until the test lets it go on.
      const held = deferred<void>();
      const messages = fake.api.messages as unknown as { list: (...args: unknown[]) => Promise<unknown> };
      const list = messages.list.bind(messages);
      messages.list = async (...args) => {
        await held.promise;
        return list(...args);
      };
      const openai = await fakeOpenAi();
      const background = await loadBackground(fake, openai.http.fetch);
      return { fake, openai, background, held };
    };
    const finish = async (run: Awaited<ReturnType<typeof protectedSetup>>, afterScan: boolean | null) => {
      const callback = await startSignIn(run.background, run.openai.session, afterScan);
      const finishing = run.background.send("finishSignIn", { url: callback });
      await settle();
      run.openai.release();
      expect(await finishing).toEqual({ ok: true, result: null });
    };

    // "Scan first": the scan starts with the sign-in, the service arrives switched off and follows the scan.
    const first = await protectedSetup();
    await finish(first, true);
    expect(chatgptPoints(first.fake)[0]).toMatchObject({ enabled: false });
    expect(first.fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ services: { ids: [chatgptPoints(first.fake)[0]?.id] } });
    first.held.resolve();
    await settle();
    expect(chatgptPoints(first.fake)[0]).toMatchObject({ enabled: true });

    // "Use it anyway": the service is on at once.
    const anyway = await protectedSetup();
    await finish(anyway, false);
    expect(chatgptPoints(anyway.fake)[0]).toMatchObject({ enabled: true });
    expect(anyway.fake.storage[KEY_PROTECTION_WISH]).toBeUndefined();

    // Not asked, because protection was switched on only after the sign-in had started: the safe answer is taken.
    const unasked = await protectedSetup();
    await finish(unasked, null);
    expect(chatgptPoints(unasked.fake)[0]).toMatchObject({ enabled: false });
    unasked.held.resolve();
    await settle();
    expect(chatgptPoints(unasked.fake)[0]).toMatchObject({ enabled: true });
  });

  it("creates nothing and ends the new session when the sign-in is cancelled during the exchange", async () => {
    const { fake, openai, background } = await setup();
    const callback = await startSignIn(background, openai.session);
    const finishing = background.send("finishSignIn", { url: callback });
    await settle();
    expect(await background.send("cancelSignIn", {})).toEqual({ ok: true, result: null });
    openai.release();
    expect(await finishing).toEqual({ ok: false, error: "signInNoneInProgress" });
    await settle();
    expect(chatgptPoints(fake)).toEqual([]);
    expect(openai.revoked()).toEqual(["refresh-new"]);
    // The cancelled attempt leaves no error on the sign-in panel.
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { signIn: { url: null, error: "" } } });
  });

  it("does not let a failing old attempt end the attempt that replaced it", async () => {
    const { openai, background } = await setup();
    openai.handlers[TOKEN_URL] = async () => {
      await new Promise<void>((done) => {
        openai.release = done;
      });
      return jsonResponse({ error: "invalid_grant" }, 400);
    };
    const oldCallback = await startSignIn(background, openai.session);
    const finishing = background.send("finishSignIn", { url: oldCallback });
    await settle();
    await startSignIn(background, openai.session);
    openai.release();
    expect(await finishing).toMatchObject({ ok: false });
    const status = await background.send("getStatus", {});
    expect(status).toMatchObject({ ok: true, result: { signIn: { error: "" } } });
    expect(status.ok && status.result.signIn.url).not.toBeNull();
  });

  it("says in the status which service a sign-in in progress is for", async () => {
    const plan = accessPoint({ id: "plan", type: "chatgpt", endpoint: "https://api.openai.com/v1/responses", model: "gpt-6-luna", apiKey: "" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [plan] });
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    const signIn = async (): Promise<unknown> => {
      const status = await background.send("getStatus", {});
      return status.ok ? status.result.signIn : null;
    };
    expect(await signIn()).toMatchObject({ url: null, accessPointId: null });
    // A new service: the settings page shows the sign-in as a new row.
    expect(await background.send("startSignIn", { accessPointId: null, openTab: false })).toMatchObject({ ok: true });
    expect(await signIn()).toMatchObject({ accessPointId: null });
    expect(((await signIn()) as { url: string | null }).url).not.toBeNull();
    // Signing in again: the page shows it in the row of that service.
    expect(await background.send("startSignIn", { accessPointId: "plan", openTab: false })).toMatchObject({ ok: true });
    expect(await signIn()).toMatchObject({ accessPointId: "plan" });
    expect(await background.send("cancelSignIn", {})).toEqual({ ok: true, result: null });
    expect(await signIn()).toMatchObject({ url: null, accessPointId: null });
  });

  it("opens its own tab with the hints of a returning account, and hands out and stores the address without them", async () => {
    const auth = { clientId: "oaiapp_1", subject: "user-1", email: "user@example.com", idToken: "id.token.1", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, earliestRefreshAt: 0, scopes: [], hostId: "urn:uuid:plan" };
    const plan = accessPoint({ id: "plan", type: "chatgpt", endpoint: "https://api.openai.com/v1/responses", model: "gpt-6-luna", apiKey: "", auth });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [plan] });
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    const started = await background.send("startSignIn", { accessPointId: "plan", openTab: true });
    const shown = started.ok ? (started.result as { url: string }).url : "";
    const status = await background.send("getStatus", {});
    for (const url of [shown, status.ok ? (status.result.signIn.url ?? "") : "", (fake.storage.pendingSignIn as { url: string }).url]) {
      expect(url).toContain("client_id=oaiapp_1");
      expect(url).not.toContain("id.token.1");
      expect(url).not.toContain("user%40example.com");
    }
    expect(new URL(fake.openedTabs.at(-1) ?? "").searchParams.get("login_hint")).toBe("user@example.com");
  });

  it("ends both sessions when Sign out comes while a token refresh is running", async () => {
    const signedIn = accessPoint({
      id: "plan",
      type: "chatgpt",
      endpoint: "https://api.openai.com/v1/responses",
      model: "gpt-6-luna",
      apiKey: "",
      auth: {
        clientId: "oaiapp_1",
        subject: "user-1",
        email: "user@example.com",
        idToken: "id-1",
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: Date.now() - 1,
        earliestRefreshAt: 0,
        scopes: PLAN_SCOPES.split(" "),
      },
    });
    // Sign out waits for the renewal that runs, ends the session it got as well, and says when OpenAI did not confirm that.
    for (const renewedEnds of [200, 503]) {
      const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [signedIn] });
      for (const origin of CHATGPT_ORIGINS) {
        fake.granted.add(origin);
      }
      const openai = await fakeOpenAi();
      openai.handlers[REVOKE_URL] = (request) => new Response("", { status: request.form.token === "refresh-2" ? renewedEnds : 200 });
      const background = await loadBackground(fake, openai.http.fetch);
      const test = background.send("testAccessPoint", { id: "plan" });
      await settle();
      const signingOut = background.send("signOut", { id: "plan" });
      await settle();
      openai.release();
      expect(await signingOut, String(renewedEnds)).toEqual({ ok: true, result: { revocationConfirmed: renewedEnds === 200 } });
      expect(await test).toMatchObject({ ok: true, result: { ok: false } });
      await settle();
      expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ refreshToken: "", accessToken: "" });
      expect(openai.revoked().sort()).toEqual(["refresh-1", "refresh-2"]);
      // The session of the renewal whose end OpenAI did not confirm is kept to be ended later.
      expect((fake.storage.pendingRevocations as { refreshToken: string }[] | undefined)?.map((item) => item.refreshToken), String(renewedEnds)).toEqual(renewedEnds === 200 ? undefined : ["refresh-2"]);
      expect(openai.http.requests.some((request) => request.url.endsWith("/v1/responses"))).toBe(false);
    }
  });

  it("hands the console no token when the first model list renews the sign-in and only a new refresh token comes back", async () => {
    const { fake, openai, background } = await setup();
    const exchange = openai.handlers[TOKEN_URL] as Handler;
    openai.handlers[TOKEN_URL] = async (request) => {
      if (request.form.grant_type === "refresh_token") {
        return jsonResponse({ refresh_token: "refresh-kept-secret" });
      }
      // An access token that is due for renewal at once.
      const body = (await (await exchange(request)).json()) as Record<string, unknown>;
      return jsonResponse({ ...body, expires_in: 60 });
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const callback = await startSignIn(background, openai.session);
      openai.release();
      expect(await background.send("finishSignIn", { url: callback })).toEqual({ ok: true, result: null });
      // The token is kept, so that the session can be ended later.
      expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ accessToken: "", refreshToken: "refresh-kept-secret" });
      expect(warn.mock.calls.some((args) => String(args[0]).includes("model list"))).toBe(true);
      const text = (value: unknown): string =>
        value instanceof Error ? JSON.stringify({ ...value, message: value.message, stack: value.stack }) : typeof value === "string" ? value : JSON.stringify(value);
      for (const args of warn.mock.calls) {
        for (const arg of args) {
          expect(text(arg)).not.toContain("refresh-kept-secret");
          expect(text(arg)).not.toContain("refresh-new");
        }
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe("forwarded mail sent without its original sender", () => {
  it("is counted from the log for the warning, until the settings of forwarded mail change", async () => {
    const now = Date.now();
    const entry = (time: number, partial: Record<string, unknown> = {}) => ({
      time,
      accountId: "account1",
      account: "Work",
      sender: "",
      via: "office@partner.example",
      subject: "Fwd",
      outcome: "passed",
      action: "none",
      score: 0.1,
      accessPoint: "OpenAI",
      reason: "ai-passed",
      detail: "",
      observed: false,
      test: false,
      messageId: `m-${time}@test`,
      sentTo: ["OpenAI"],
      sentToIds: ["openai"],
      ...partial,
    });
    const log = [entry(now - 8 * 24 * 3_600_000), entry(now - 3_600_000), entry(now - 60_000), entry(now - 30_000, { test: true }), entry(now - 20_000, { sender: "client@customer.example" })];
    const fake = new FakeBrowser({
      [KEY_SETTINGS]: { ...defaultSettings(now), forwardingMailboxes: ["office@partner.example"] },
      logMeta: { first: 0, last: 0 },
      "log:0": log,
    });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    const forwards = async () => {
      const reply = await background.send("getStatus", {});
      if (!reply.ok) {
        throw new Error(reply.error);
      }
      return reply.result.unresolvedForwards;
    };
    // The last seven days, decisions only, the sender not found, the mail sent to a service.
    expect(await forwards()).toEqual([{ forwarder: "office@partner.example", count: 2 }]);
    // A new label is the answer to the warning: what was decided before it no longer counts, also after a restart.
    expect(await background.send("updateSettings", { patch: { forwardLabels: ["From:", "Od:", "Fra:"] } })).toMatchObject({ ok: true });
    expect(await forwards()).toEqual([]);
    expect((fake.storage[KEY_META] as { forwardingChangedAt: number }).forwardingChangedAt).toBeGreaterThanOrEqual(now);
    const restarted = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(await restarted.send("getStatus", {})).toMatchObject({ ok: true, result: { unresolvedForwards: [] } });
  });
});

describe("exclusions of another computer that cannot be read", () => {
  const unread = { elsewhereUnread: ["ai-responder@thunderbird-ai-responder account1"] };
  const opened = async (installed: boolean) => {
    const settings = { ...defaultSettings(Date.now() - 1000), protection: true, protectionOnAt: Date.now() - 1000 };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR })] });
    fake.granted.add("https://collector.example/*");
    fake.session = structuredClone(unread);
    fake.extraFolders.push(FakeBrowser.folder("/AI Responder"));
    if (installed) {
      fake.addons.set("ai-responder@thunderbird-ai-responder", () => ({ name: "AI Responder" }));
    }
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  };

  it("are named to the pages and by the toolbar button, unless the add-on is installed here", async () => {
    const { fake, background } = await opened(false);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { exclusionsUnread: [{ by: "AI Responder", accountId: "account1" }] } });
    expect(fake.badge.title).toContain("cause_exclusions_unread");
    const here = await opened(true);
    expect(await here.background.send("getStatus", {})).toMatchObject({ ok: true, result: { exclusionsUnread: [] } });
  });
});

describe("the scan of the sent mail, remembered", () => {
  type Settings = ReturnType<typeof defaultSettings>;
  const sent = (id: number): tb.MessageHeader => ({ ...FakeBrowser.header(id, "Me <me@mycompany.example>", "f-sent"), recipients: [`person${id}@customer${id}.example`] });
  const meta = (fake: FakeBrowser) => fake.storage[KEY_META] as { scanned?: unknown };
  /** What a complete scan of the Sent folder of the one account records. */
  const READ_SENT = [{ accountId: "account1", folders: ["/Sent"] }];
  const scanComplete = async (background: Background) => {
    const reply = await background.send("getStatus", {});
    if (!reply.ok) {
      throw new Error(reply.error);
    }
    return reply.result.scanComplete;
  };

  async function setup(extra: Record<string, unknown> = {}) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [accessPoint({ id: "jev", name: "Jev", enabled: false })], ...extra });
    fake.folderMessages.set("f-sent", [sent(1), sent(2)]);
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    return { fake, background };
  }

  it("does not count an account as scanned whose Sent folders gave no message, unless a start date left out what they hold", async () => {
    // The sent mail is dated 2026-11-21: a scan from a later start date reads none of it, and the folder is loaded.
    const later = await setup();
    await later.background.send("startScan", { from: Date.UTC(2026, 10, 25), to: null });
    await settle();
    expect(await scanComplete(later.background)).toBe(true);
    expect(meta(later.fake).scanned).toEqual([{ accountId: "account1", folders: ["/Sent"] }]);
    // A Sent folder that holds nothing at all may not be loaded yet: the account is named, and nothing is recorded.
    const empty = await setup();
    empty.fake.folderMessages.set("f-sent", []);
    await empty.background.send("startScan", { from: Date.UTC(2026, 10, 25), to: null });
    await settle();
    expect(await scanComplete(empty.background)).toBe(false);
    expect(meta(empty.fake).scanned).toEqual([]);
    expect(await empty.background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { running: false, empty: ["account1"] } } });
  });

  it("is not stood in for by contacts learned in other ways: a service still waits for the scan", async () => {
    const live = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "sent", addedAt: 5 };
    const manual = { list: "white", kind: "address", value: "friend@gmail.com", scope: "all", source: "manual", addedAt: 5 };
    const { fake, background } = await setup({ [KEY_ENTRIES]: [live, manual] });
    expect(await scanComplete(background)).toBe(false);
    await background.send("enableAfterScan", { id: "jev" });
    // The service waits, and the scan it waits for starts.
    expect(fake.storage[KEY_PROTECTION_WISH]).toMatchObject({ services: { ids: ["jev"] } });
    await settle();
    expect((fake.storage[KEY_ACCESS_POINTS] as AccessPoint[])[0]?.enabled).toBe(true);
    expect(await scanComplete(background)).toBe(true);
  });

  it("is stored when a scan runs to its end, and survives a restart", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: Date.UTC(2020, 0, 1), to: null });
    await settle();
    // A start date alone is the user's choice of how far back the contacts go: the scan counts.
    expect(meta(fake).scanned).toEqual(READ_SENT);
    const again = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(await scanComplete(again)).toBe(true);
  });

  it("is not stored for a scan with an end date that has passed, nor for one that was cancelled", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: null, to: Date.UTC(2020, 0, 1) });
    await settle();
    expect(meta(fake).scanned).toEqual([]);
    expect(await scanComplete(background)).toBe(false);
    await background.send("startScan", { from: null, to: null });
    await background.send("cancelScan", {});
    await settle();
    expect(meta(fake).scanned).toEqual([]);
  });

  it("is stored for a scan whose end date has not passed: it reads everything up to now", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: null, to: Date.now() + 86_400_000 });
    await settle();
    expect(meta(fake).scanned).toEqual(READ_SENT);
    expect(await scanComplete(background)).toBe(true);
  });

  it("tells the pages the start date of a scan, so that they say which sent mail it did not read", async () => {
    const { background } = await setup();
    const from = Date.UTC(2020, 0, 1);
    await background.send("startScan", { from, to: null });
    await settle();
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { running: false, from }, scanFrom: from, scanComplete: true } });
    // A scan without a start date read everything: nothing is left out any more.
    await background.send("startScan", { from: null, to: null });
    await settle();
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { running: false, from: null }, scanFrom: null } });
  });

  it("goes on reading up to now when something waits for a scan that has an end date", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: null, to: Date.UTC(2020, 0, 1) });
    await background.send("enableAfterScan", { id: "jev" });
    await settle();
    expect(meta(fake).scanned).toEqual(READ_SENT);
    expect((fake.storage[KEY_ACCESS_POINTS] as AccessPoint[])[0]?.enabled).toBe(true);
  });

  it("is taken from entries of a scan stored before it was remembered: what there is counts as read, nothing is scanned again and nothing waits", async () => {
    const scanned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    const { fake, background } = await setup({ [KEY_ENTRIES]: [scanned], [KEY_META]: { lastTick: 1, hostId: "urn:uuid:host" } });
    // Nothing asks "scan first": the installation counted as scanned, and still does.
    expect(await scanComplete(background)).toBe(true);
    // An earlier version took its scan as complete, and so does this one: no scan starts by itself, and the record holds
    // the Sent folders there are.
    const status = await background.send("getStatus", {});
    expect(status).toMatchObject({ ok: true, result: { scan: null } });
    expect(meta(fake)).toEqual({
      lastTick: expect.any(Number),
      hostId: "urn:uuid:host",
      modelsConverted: true,
      scanned: [{ accountId: "account1", folders: ["/Sent"] }],
      scanFrom: null, scanFromUnknown: true, sentUnread: [],
      mailConsentSeen: false,
      forwardingChangedAt: null,
      // Protected as before, not newly: nothing is announced.
      joinedAi: [],
      joinedNotice: [],
      // No screening folder was chosen since the time is kept.
      screeningSince: {},
      monitoredSince: {},
      // Its mail can go to AI services, as it could before the update.
      couldSend: ["account1"],
      knownAccounts: ["account1"],
    });
    // The account was never switched: it is protected throughout.
    expect((fake.storage[KEY_SETTINGS] as Settings | undefined)?.accountSwitches ?? []).toEqual([]);
    const none = await setup({ [KEY_ENTRIES]: [{ ...scanned, source: "sent" }], [KEY_META]: { lastTick: 1, hostId: "urn:uuid:host" } });
    expect(await scanComplete(none.background)).toBe(false);
    expect(meta(none.fake).scanned).toEqual([]);
  });

  it("goes on protecting every account after an update from a version without the record, and handles new mail at once", async () => {
    const now = Date.now();
    const scanned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    // The first start after the update: the scan entries are there, the record is not.
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_ENTRIES]: [scanned], [KEY_META]: { lastTick: now - 1000, hostId: "urn:uuid:host" } });
    fake.granted.add("https://collector.example/*");
    fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
    const customer = { ...FakeBrowser.header(7, "Bob <bob@customer.example>"), date: new Date(now) };
    const stranger = { ...FakeBrowser.header(8, "Pitch <pitch@vendor.example>"), date: new Date(now) };
    fake.folderMessages.set("f-inbox", [customer, stranger]);
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.97" } }] }));
    const list = fake.api.messages.list;
    let sentListed = 0;
    fake.api.messages.list = (async (folderId: string) => {
      if (folderId === "f-sent") {
        sentListed += 1;
      }
      return list(folderId);
    }) as typeof list;
    const background = await loadBackground(fake, http.fetch);
    await settle();
    // No scan read the Sent folder, and the account never waited.
    expect(sentListed).toBe(0);
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([]);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, customer.folder, { id: null, messages: [customer, stranger] });
    await settle();
    // The customer of the earlier scan is trusted at once; the stranger is scored and moved.
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]?.body).toContain("vendor.example");
    expect(fake.moves.map((move) => move.ids)).toEqual([[8]]);
  });

  it("protects again an account that an earlier start of this version left waiting for the scan of an update", async () => {
    const now = Date.now();
    const scanned = { list: "white", kind: "domain", value: "customer.example", scope: "all", source: "scan", addedAt: 5 };
    // Left so by an earlier start: waiting, with the moment it was protected from, and still no record.
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, accountSwitches: [{ accountId: "account1", on: false, at: now - 500, scan: "waiting" as const, since: 0 }] };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: [scanned], [KEY_META]: { lastTick: now - 1000, hostId: "urn:uuid:host" } });
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: 0 }]);
    expect(meta(fake).scanned).toEqual([{ accountId: "account1", folders: ["/Sent"] }]);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: null } });
  });

  it("protects an account added later with the lists only while AI services are not asked about such accounts, and says how to ask them", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, newAccountsAi: false };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    // A complete scan read another account: this one came later, and waits for its own scan, which starts by itself.
    const later = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_META]: later });
    fake.granted.add("https://collector.example/*");
    fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    // Protected after its scan, with AI services off: its lists work, and its mail from unknown senders goes nowhere.
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true, ai: false }]);
    expect(fake.notificationIds.filter((id) => id === "joined-ai")).toHaveLength(1);
    expect(fake.notifications.at(-1)).toContain("joinedListsOnly_one(1, Work, accountAskAi, catIncoming)");
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { joinedAi: ["account1"] } });
    const stranger = { ...FakeBrowser.header(7, "Pitch <pitch@vendor.example>"), date: new Date(Date.now() + 1000) };
    fake.folderMessages.set("f-inbox", [stranger]);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, stranger.folder, { id: null, messages: [stranger] });
    await settle();
    expect(http.requests).toHaveLength(0);
  });

  it.each(["cancelled", "failed"])("does not start the automatic scan of an account again by itself after one was %s, also when the background page slept, but once more after Thunderbird started", async (how) => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const later = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [], [KEY_META]: later });
    fake.folderMessages.set("f-sent", [sent(1)]);
    const list = fake.api.messages.list;
    let scans = 0;
    let end: ((background: Background) => Promise<void>) | null = null;
    fake.api.messages.list = (async (folderId: string) => {
      if (folderId === "f-sent") {
        scans += 1;
        if (end !== null && how === "failed") {
          throw new Error("offline");
        }
      }
      return list(folderId);
    }) as typeof list;
    const waits = () => (fake.storage[KEY_SETTINGS] as Settings).accountSwitches.some((item) => item.accountId === "account1" && !item.on && item.scan === "waiting");
    const open = async (): Promise<Background> => {
      const background = await loadBackground(fake, fakeFetch({}).fetch);
      await end?.(background);
      await settle();
      return background;
    };
    end = async (background) => void (how === "cancelled" && (await background.send("cancelScan", {})));
    const first = await open();
    const tried = scans;
    expect(waits()).toBe(true);
    expect(await first.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { running: false, cancelled: how === "cancelled" } } });
    end = null;
    // The page slept and starts again, with the next mail or check.
    for (let wake = 0; wake < 2; wake += 1) {
      const background = await open();
      background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
      await settle();
    }
    expect([scans, waits()]).toEqual([tried, true]);
    // The session ends with Thunderbird.
    fake.session = {};
    await open();
    expect(scans).toBeGreaterThan(tried);
    expect(waits()).toBe(false);
  });

  it("scans an account by itself when its Sent folder comes later than the account", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const later = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [], [KEY_META]: later });
    fake.folderMessages.set("f-sent", [sent(1)]);
    const query = fake.api.folders.query;
    // Just added: Thunderbird knows no folder of it until it is connected.
    fake.api.folders.query = (async () => []) as typeof query;
    await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(meta(fake).scanned).not.toContainEqual(READ_SENT[0]);
    fake.api.folders.query = query;
    await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    expect(meta(fake).scanned).toContainEqual(READ_SENT[0]);
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true }]);
  });

  it("announces once an account whose own scan protects it while an AI service is on: a notification and a notice on the Overview", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    // A complete scan read another account: this one came later, and waits for its own scan, which starts by itself.
    const later = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_META]: later });
    fake.granted.add("https://collector.example/*");
    fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true }]);
    expect(fake.notificationIds.filter((id) => id === "joined-ai")).toHaveLength(1);
    expect(fake.notifications.at(-1)).toContain("Work");
    expect(meta(fake)).toMatchObject({ joinedAi: ["account1"], joinedNotice: ["account1"] });
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { joinedAi: ["account1"] } });
    // Dismissed, the notice goes; the account is never announced again, also when it waits for a scan once more.
    expect(await background.send("clearJoinedAi", {})).toEqual({ ok: true, result: null });
    expect(meta(fake)).toMatchObject({ joinedAi: ["account1"], joinedNotice: [] });
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { joinedAi: [] } });
    await background.send("startScan", { from: null, to: null });
    await settle();
    expect(fake.notificationIds.filter((id) => id === "joined-ai")).toHaveLength(1);
  });

  it("keeps an account with an Inbox and no Sent folder protected once a scan recorded it: the scan only says that nobody is learned from it", async () => {
    const now = Date.now();
    // The Sent folder is removed from the list: Thunderbird knows none of this account, and a scan reads nothing of it.
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, sentFoldersRemoved: [{ accountId: "account1", path: "/Sent" }] };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    const recorded = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account1", folders: [] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_META]: recorded });
    fake.granted.add("https://collector.example/*");
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    // It does not wait for a scan that could read nothing: its mail is handled like that of the other accounts.
    const switches = (fake.storage[KEY_SETTINGS] as Settings).accountSwitches;
    expect(switches.some((item) => item.accountId === "account1" && item.scan === "waiting")).toBe(false);
    const later = { ...FakeBrowser.header(8, "Pitch <pitch@vendor.example>"), date: new Date(Date.now() + 1000) };
    fake.folderMessages.set("f-inbox", [later]);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, later.folder, { id: null, messages: [later] });
    await settleUntil(() => http.requests.length > 0);
    expect(http.requests).toHaveLength(1);
  });

  describe("with a second account that has an Inbox and no Sent folder", () => {
    const folder = (path: string, specialUse: string[] = []) => ({ id: `s${path}`, accountId: "account2", name: path.slice(1), path, specialUse });
    async function second(settings: Partial<Settings>, scanned: object[] = READ_SENT) {
      const now = Date.now();
      const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
      const fake = new FakeBrowser({
        [KEY_SETTINGS]: { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, ...settings },
        [KEY_ACCESS_POINTS]: [point],
        [KEY_META]: { lastTick: now - 1000, hostId: "urn:uuid:host", scanned, scanFrom: null, mailConsentSeen: false },
      });
      fake.granted.add("https://collector.example/*");
      fake.folderMessages.set("f-sent", [sent(1)]);
      fake.extraFolders.push(...([folder("/INBOX", ["inbox"]), folder("/Copies")] as tb.MailFolder[]));
      const list = fake.api.accounts.list;
      fake.api.accounts.list = (async () => [...(await list()), { id: "account2", name: "Shop", type: "imap", identities: [] }]) as never;
      const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
      const background = await loadBackground(fake, http.fetch);
      await settle();
      let next = 40;
      return {
        fake,
        background,
        shop: () => (fake.storage[KEY_SETTINGS] as Settings).accountSwitches.find((item) => item.accountId === "account2"),
        scan: async () => {
          await background.send("startScan", { from: null, to: null });
          await settle();
        },
        /** Whether its new mail goes to the AI service. */
        handled: async () => {
          const before = http.requests.length;
          const message = { ...FakeBrowser.header((next += 1), `Pitch <pitch@vendor${next}.example>`), folder: folder("/INBOX", ["inbox"]), date: new Date(Date.now() + 1000) } as tb.MessageHeader;
          fake.folderMessages.set("s/INBOX", [message]);
          background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, message.folder, { id: null, messages: [message] });
          await settle();
          return http.requests.length > before;
        },
      };
    }

    it("lets it wait while complete scans read the other accounts, until a Sent folder of it is chosen and read", async () => {
      const { fake, background, shop, scan, handled } = await second({});
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      await scan();
      expect(await scanComplete(background)).toBe(true);
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      expect(await handled()).toBe(false);
      fake.folderMessages.set("s/Copies", [{ ...sent(2), folder: folder("/Copies") } as never]);
      expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [{ accountId: "account2", path: "/Copies" }] } })).toMatchObject({ ok: true });
      await settle();
      expect(meta(fake).scanned).toContainEqual({ accountId: "account2", folders: ["/Copies"] });
      expect(shop()).toEqual({ accountId: "account2", on: true, at: expect.any(Number) });
      expect(await handled()).toBe(true);
    });

    it("lets it wait on while Thunderbird does not give its Inbox for a moment, also through a scan", async () => {
      const { fake, background, shop, scan, handled } = await second({});
      await scan();
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      const tick = async () => {
        background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
        await settle();
      };
      const folders = fake.extraFolders.splice(0);
      await tick();
      await scan();
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      fake.extraFolders.push(...folders);
      await tick();
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      expect(await handled()).toBe(false);
    });

    it("lets it wait also when Thunderbird gave none of its folders at first, and its Inbox alone later", async () => {
      const { fake, background, shop, handled } = await second({});
      const inbox = { ...folder("/INBOX", ["inbox"]), id: "t/INBOX", accountId: "account3" } as tb.MailFolder;
      const list = fake.api.accounts.list;
      fake.api.accounts.list = (async () => [...(await list()), { id: "account3", name: "Club", type: "imap", identities: [] }, { id: "account4", name: "News", type: "rss", identities: [] }]) as never;
      const tick = async () => {
        background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
        await settle();
      };
      const switchOf = (accountId: string) => (fake.storage[KEY_SETTINGS] as Settings).accountSwitches.find((item) => item.accountId === accountId);
      await tick();
      expect(switchOf("account3")).toMatchObject({ on: false, scan: "waiting" });
      // Feeds have no Inbox and no Sent folder: nothing is waited for.
      expect(switchOf("account4")).toMatchObject({ on: true });
      fake.extraFolders.push(inbox);
      await tick();
      expect(switchOf("account3")).toMatchObject({ on: false, scan: "waiting" });
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      expect(await handled()).toBe(false);
    });

    it("protects it from the click that switches protection on for it, and keeps it so", async () => {
      const { background, shop, scan, handled } = await second({});
      await background.send("setAccountProtection", { accountId: "account2", on: true });
      expect(await handled()).toBe(true);
      // Switched off and on again: one click is enough.
      await background.send("setAccountProtection", { accountId: "account2", on: false });
      expect(await handled()).toBe(false);
      await background.send("setAccountProtection", { accountId: "account2", on: true });
      expect(await handled()).toBe(true);
      await scan();
      expect(shop()).toMatchObject({ on: true });
      expect(await handled()).toBe(true);
      expect(await scanComplete(background)).toBe(true);
    });

    it("lets it wait also after the first complete scan, when nothing was protected before", async () => {
      const { background, shop, handled } = await second({ protection: false, protectionOnAt: null }, []);
      expect(shop()).toBeUndefined();
      await background.send("protectAfterScan", {});
      await settle();
      expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scanComplete: true } });
      expect(shop()).toMatchObject({ on: false, scan: "waiting" });
      expect(await handled()).toBe(false);
    });

    it.each([false, true])("keeps its mail away from AI services when it is added before the first complete scan, unless they are asked about such accounts (%s)", async (newAccountsAi) => {
      const { fake, background, shop, handled } = await second({ newAccountsAi }, []);
      // There when the add-on came: not added later.
      expect(shop()).toBeUndefined();
      expect(meta(fake)).toMatchObject({ knownAccounts: ["account1", "account2"] });
      expect(await handled()).toBe(true);
      fake.extraFolders.push({ ...folder("/INBOX", ["inbox"]), id: "t/INBOX", accountId: "account3" } as tb.MailFolder);
      const list = fake.api.accounts.list;
      fake.api.accounts.list = (async () => [...(await list()), { id: "account3", name: "Club", type: "imap", identities: [] }]) as never;
      background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
      await settle();
      const club = (fake.storage[KEY_SETTINGS] as Settings).accountSwitches.find((item) => item.accountId === "account3");
      expect(club).toEqual(newAccountsAi ? undefined : { accountId: "account3", on: true, at: 0, ai: false });
      expect(fake.notifications.filter((text) => text.includes("joinedListsOnly_one(1, Club"))).toHaveLength(newAccountsAi ? 0 : 1);
      // Asked about it by hand: that is not taken back.
      await background.send("setAccountAi", { accountId: "account3", on: true });
      background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
      await settle();
      expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches.find((item) => item.accountId === "account3")?.ai).toBeUndefined();
      expect(shop()).toBeUndefined();
    });

    it.each([
      ["the first complete scan", []],
      ["a later one", [...READ_SENT, { accountId: "account2", folders: [] }]],
    ])("keeps its mail away from AI services too when it is added right before %s, with no check between", async (_, scanned) => {
      const { fake, scan } = await second({ newAccountsAi: false }, scanned);
      fake.extraFolders.push({ ...folder("/INBOX", ["inbox"]), id: "t/INBOX", accountId: "account3" } as tb.MailFolder, { ...folder("/Sent", ["sent"]), id: "t/Sent", accountId: "account3" } as tb.MailFolder);
      fake.folderMessages.set("t/Sent", [{ ...sent(3), folder: { ...folder("/Sent", ["sent"]), accountId: "account3" } } as never]);
      const list = fake.api.accounts.list;
      fake.api.accounts.list = (async () => [...(await list()), { id: "account3", name: "Club", type: "imap", identities: [] }]) as never;
      await scan();
      expect(meta(fake).scanned).toContainEqual({ accountId: "account3", folders: ["/Sent"] });
      expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches.find((item) => item.accountId === "account3")).toMatchObject({ on: true, ai: false });
      expect(fake.notifications.filter((text) => text.includes("joinedListsOnly_one(1, Club"))).toHaveLength(1);
    });

    it.each([
      ["a complete scan recorded it before", [...READ_SENT, { accountId: "account2", folders: [] }]],
      ["it was protected before the first complete scan", []],
    ])("takes no protection away from it that it has: %s", async (_, scanned) => {
      const { shop, scan, handled } = await second({}, scanned);
      await scan();
      expect(shop()).toBeUndefined();
      expect(await handled()).toBe(true);
    });
  });

  it("announces an account whose earlier scan read only some of its Sent folders, when it becomes protected after its scan or when the unread folder goes", async () => {
    const now = Date.now();
    // An earlier scan read /Sent of the account; its second Sent folder gave nothing, so it waited and never sent.
    const partial = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account1", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    for (const how of ["scan", "removed"] as const) {
      const settings = {
        ...defaultSettings(now - 1000),
        protection: true,
        protectionOnAt: now - 1000,
        sentFoldersAdded: [{ accountId: "account1", path: "/Screening" }],
        accountSwitches: [{ accountId: "account1", on: false, at: now - 1000, scan: "waiting" as const }],
      };
      const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR })], [KEY_META]: partial });
      fake.granted.add("https://collector.example/*");
      fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
      if (how === "scan") {
        fake.folderMessages.set("f-screening", [{ ...sent(2), folder: { id: "f-screening", accountId: "account1", path: "/Screening" } as never, recipients: ["ben@client.example"] }]);
      }
      const background = await loadBackground(fake, fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] })).fetch);
      await settle();
      if (how === "removed") {
        // The second Sent folder gave the scan nothing: the account still waits, and nothing is said.
        expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: false, scan: "waiting" }]);
        expect(fake.notificationIds).not.toContain("joined-ai");
        expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [] } })).toMatchObject({ ok: true });
        await settle();
      }
      expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true }]);
      expect(fake.notificationIds.filter((id) => id === "joined-ai")).toHaveLength(1);
      expect(meta(fake)).toMatchObject({ joinedAi: ["account1"], joinedNotice: ["account1"], couldSend: ["account1"] });
    }
  });

  it("does not announce an account that sent before and waited again for a new Sent folder", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR })], [KEY_META]: { ...SCANNED_META, lastTick: now - 1000 } });
    fake.granted.add("https://collector.example/*");
    fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
    fake.folderMessages.set("f-screening", [{ ...sent(2), folder: { id: "f-screening", accountId: "account1", path: "/Screening" } as never, recipients: ["ben@client.example"] }]);
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] })).fetch);
    await settle();
    // Protected and read by a scan: its mail goes to the service, as before this was kept.
    expect(meta(fake)).toMatchObject({ couldSend: ["account1"] });
    // A new Sent folder: the account waits for its scan, which protects it again without a word.
    expect(await background.send("updateSettings", { patch: { sentFoldersAdded: [{ accountId: "account1", path: "/Screening" }] } })).toMatchObject({ ok: true });
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true }]);
    expect(meta(fake).scanned).toEqual([{ accountId: "account1", folders: ["/Sent", "/Screening"] }]);
    expect(fake.notificationIds).not.toContain("joined-ai");
    expect(meta(fake)).toMatchObject({ joinedAi: [], joinedNotice: [] });
  });

  it("announces nothing when an account is protected by its scan while no AI service is on, or its mail is kept away from them", async () => {
    const now = Date.now();
    const later = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    for (const [points, switches] of [
      [[], []],
      [[accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR })], [{ accountId: "account1", on: true, at: 0, ai: false }]],
    ] as const) {
      const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, accountSwitches: [...switches] };
      const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [...points], [KEY_META]: later });
      fake.granted.add("https://collector.example/*");
      fake.folderMessages.set("f-sent", [{ ...sent(1), recipients: ["anna@client.example"] }]);
      await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
      await settle();
      expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: true }]);
      expect(fake.notificationIds).not.toContain("joined-ai");
      expect(meta(fake)).toMatchObject({ joinedAi: [], joinedNotice: [] });
    }
  });

  it("handles no new mail while it cannot tell which accounts complete scans read, and handles it once it can", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [point], [KEY_META]: SCANNED_META });
    fake.granted.add("https://collector.example/*");
    const stranger = { ...FakeBrowser.header(7, "Mike <mike@outreach.example>"), date: new Date(now) };
    fake.folderMessages.set("f-inbox", [stranger]);
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    // The Sent folders cannot be listed for the check of the scanned accounts; a moment later they can.
    const query = fake.api.folders.query;
    let failing = 1;
    fake.api.folders.query = ((info: { specialUse?: string[] } = {}) => {
      if (info.specialUse?.includes("sent") === true && failing > 0) {
        failing -= 1;
        return Promise.reject(new Error("not now"));
      }
      return query(info);
    }) as typeof query;
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, stranger.folder, { id: null, messages: [stranger] });
    await settle();
    expect(http.requests).toHaveLength(0);
    // The next check can tell, and handles the mail.
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, stranger.folder, { id: null, messages: [stranger] });
    await settleUntil(() => http.requests.length > 0);
    expect(http.requests).toHaveLength(1);
  });

  it("covers a Sent folder that came after the scan with a scan of its own, which protects its account when it has run to its end", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: Date.UTC(2020, 0, 1), to: null });
    await settle();
    expect(meta(fake)).toMatchObject({ scanned: [{ accountId: "account1", folders: ["/Sent"] }], scanFrom: Date.UTC(2020, 0, 1) });
    const second: tb.MailFolder = { id: "f-sent2", accountId: "account1", name: "Sent 2", path: "/Sent2", specialUse: ["sent"], isRoot: false, isVirtual: false, isUnified: false, isTag: false };
    fake.extraFolders.push(second);
    // Each Sent folder counts by itself: the new one gives the scan its message.
    fake.folderMessages.set("f-sent2", [{ ...FakeBrowser.header(3, "Me <me@mycompany.example>", "f-sent2"), folder: second, recipients: ["person3@customer3.example"] }]);
    const before = Date.now();
    const again = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    // It was scanned by itself, from the same start date, and the account is protected from the end of that scan on.
    expect(meta(fake)).toMatchObject({ scanned: [{ accountId: "account1", folders: ["/Sent", "/Sent2"] }], scanFrom: Date.UTC(2020, 0, 1) });
    const switches = (fake.storage[KEY_SETTINGS] as Settings).accountSwitches;
    expect(switches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    expect(switches[0]?.at).toBeGreaterThanOrEqual(before);
    expect(await scanComplete(again)).toBe(true);
  });

  it("counts each Sent folder by itself: one that gave no message keeps its account waiting, also when another gave mail", async () => {
    // A scan read /Sent. A Sent folder of the server came since that Thunderbird has not loaded yet: it gives nothing.
    const record = { lastTick: 1, hostId: "urn:uuid:host", scanned: READ_SENT, scanFrom: null, mailConsentSeen: false };
    const second: tb.MailFolder = { id: "f-sent2", accountId: "account1", name: "Sent 2", path: "/Sent2", specialUse: ["sent"], isRoot: false, isVirtual: false, isUnified: false, isTag: false };
    const start = async (local: boolean) => {
      const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_META]: record });
      fake.folderMessages.set("f-sent", [sent(1), sent(2)]);
      fake.extraFolders.push(second);
      if (local) {
        const accounts = fake.api.accounts.list;
        fake.api.accounts.list = async (...args) => (await accounts(...args)).map((account) => ({ ...account, type: "none" }));
      }
      const background = await loadBackground(fake, fakeFetch({}).fetch);
      // Each folder is looked at after the scan has read them: that takes a few more rounds.
      await settle();
      await settle();
      return { fake, background };
    };
    const server = await start(false);
    // What the folders gave is recorded, the folder that gave nothing is not, and the account waits, with the folder named.
    expect(meta(server.fake).scanned).toEqual(READ_SENT);
    expect((server.fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toMatchObject([{ accountId: "account1", on: false, scan: "waiting" }]);
    expect(await server.background.send("getStatus", {})).toMatchObject({
      ok: true,
      result: { scan: { running: false, folderCount: 1, empty: ["account1"], emptyFolders: [{ accountId: "account1", path: "/Sent2" }] } },
    });
    // Still empty at the next check: nothing is scanned again.
    const tick = async () => {
      server.background.fire(server.fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
      await settle();
      await settle();
    };
    await tick();
    expect(meta(server.fake).scanned).toEqual(READ_SENT);
    // Thunderbird has loaded it since: the next check reads it, and the account is protected, without a restart.
    server.fake.folderMessages.set("f-sent2", [{ ...sent(3), folder: second }]);
    await tick();
    expect(meta(server.fake).scanned).toEqual([{ accountId: "account1", folders: ["/Sent", "/Sent2"] }]);
    expect((server.fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    // A folder of this computer holds what Thunderbird lists: one that holds no message is confirmed empty, and counts.
    const local = await start(true);
    expect(meta(local.fake).scanned).toEqual([{ accountId: "account1", folders: ["/Sent", "/Sent2"] }]);
    expect((local.fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    expect(await local.background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { empty: [], emptyFolders: [] } } });
  });

  it.each(["tried", "failing"])("reads by itself only the Sent folders that no scan read and that were not tried yet, and protects each account by its own (another one: %s)", async (other) => {
    const now = Date.now();
    const record = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: READ_SENT, scanFrom: null, scanFromUnknown: true, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 }, [KEY_META]: record });
    // A scan read it; the user took its recipient off the white list since.
    fake.folderMessages.set("f-sent", [sent(1)]);
    const accounts = fake.api.accounts.list;
    fake.api.accounts.list = (async () => [...(await accounts()), { id: "account2", name: "Shop", type: "imap", identities: [] }, { id: "account3", name: "Club", type: "imap", identities: [] }]) as never;
    for (const id of ["account2", "account3"]) {
      const sentFolder = { id: `${id}-sent`, accountId: id, name: "Sent", path: "/Sent", specialUse: ["sent"] } as tb.MailFolder;
      fake.extraFolders.push({ ...sentFolder, id: `${id}-inbox`, name: "Inbox", path: "/INBOX", specialUse: ["inbox"] }, sentFolder);
      fake.folderMessages.set(sentFolder.id as string, [{ ...sent(id === "account2" ? 2 : 3), folder: sentFolder }]);
    }
    if (other === "tried") {
      fake.session = { autoScanned: ["account2 /Sent"] };
    }
    const list = fake.api.messages.list;
    const read: string[] = [];
    fake.api.messages.list = (async (folderId: string) => {
      if (folderId.endsWith("sent")) {
        read.push(folderId);
      }
      if (folderId === "account2-sent") {
        throw new Error("offline");
      }
      return list(folderId);
    }) as typeof list;
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await settle();
    expect([...new Set(read)].sort()).toEqual(other === "tried" ? ["account3-sent"] : ["account2-sent", "account3-sent"]);
    const switches = (fake.storage[KEY_SETTINGS] as Settings).accountSwitches;
    expect(switches.find((item) => item.accountId === "account3")).toMatchObject({ on: true });
    expect(switches.find((item) => item.accountId === "account2")).toMatchObject({ on: false, scan: "waiting" });
    expect(switches.find((item) => item.accountId === "account1")).toBeUndefined();
    // How far back the scan of the other accounts went is as little known as before.
    expect(fake.storage[KEY_META]).toMatchObject({ scanned: [...READ_SENT, { accountId: "account3", folders: ["/Sent"] }], scanFrom: null, scanFromUnknown: true });
    const values = (fake.storage[KEY_ENTRIES] as { value: string; source: string }[]).filter((entry) => entry.source === "scan").map((entry) => entry.value);
    expect(values).toEqual(["customer3.example"]);
    // The account that failed is not called one without sent mail.
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { scan: { running: false, empty: [], emptyFolders: [] } } });
    // The user's own scan reads everything.
    read.length = 0;
    await background.send("startScan", { from: null, to: null });
    await settle();
    expect([...new Set(read)].sort()).toEqual(["account2-sent", "account3-sent", "f-sent"]);
  });

  it("reads the rest too when something waits for a scan that started by itself for one account", async () => {
    const now = Date.now();
    // The first account is protected without its scan; the second one came later, and its scan starts by itself.
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, accountSwitches: [{ accountId: "account1", on: true, at: 1, scan: "skipped" as const }] };
    const record = { lastTick: now - 1000, hostId: "urn:uuid:host", scanned: [{ accountId: "account9", folders: ["/Sent"] }], scanFrom: null, mailConsentSeen: false };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_META]: record, [KEY_ACCESS_POINTS]: [accessPoint({ id: "jev", enabled: false })] });
    fake.folderMessages.set("f-sent", [sent(1)]);
    const accounts = fake.api.accounts.list;
    fake.api.accounts.list = (async () => [...(await accounts()), { id: "account2", name: "Shop", type: "imap", identities: [] }]) as never;
    const late = { id: "late-sent", accountId: "account2", name: "Sent", path: "/Sent", specialUse: ["sent"] } as tb.MailFolder;
    fake.extraFolders.push(late);
    fake.folderMessages.set("late-sent", [{ ...sent(2), folder: late }]);
    const list = fake.api.messages.list;
    const open = deferred<void>();
    fake.api.messages.list = (async (folderId: string) => {
      if (folderId === "late-sent") {
        await open.promise;
      }
      return list(folderId);
    }) as typeof list;
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await background.send("enableAfterScan", { id: "jev" });
    open.resolve();
    await settle();
    await settle();
    expect(fake.storage[KEY_META]).toMatchObject({ scanned: expect.arrayContaining([...READ_SENT, { accountId: "account2", folders: ["/Sent"] }]) });
    expect(stored(fake)[0]?.enabled).toBe(true);
  });

  it("keeps an account that waits for its scan unprotected until then, and the user can protect it without the scan", async () => {
    const waiting = { ...defaultSettings(Date.now()), accountSwitches: [{ accountId: "account1", on: false, at: 1, scan: "waiting" }] };
    const record = { lastTick: 1, hostId: "urn:uuid:host", scanned: [{ accountId: "account1", folders: [] }], scanFrom: null, mailConsentSeen: false };
    const { fake, background } = await setup({ [KEY_SETTINGS]: waiting, [KEY_META]: record });
    // Its sent mail was read by the scan that started by itself: the account is protected now.
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    await background.send("setAccountProtection", { accountId: "account1", on: false });
    (fake.storage[KEY_SETTINGS] as Settings).accountSwitches = [{ accountId: "account1", on: false, at: 1, scan: "waiting" }];
    const again = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await again.send("setAccountProtection", { accountId: "account1", on: true });
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    // Only exact values change it.
    expect(await again.send("setAccountProtection", { accountId: "account1", on: "yes" as unknown as boolean })).toMatchObject({ ok: false });
  });

  it("protects an account that waited again once the Sent folder no scan read is gone, and leaves an account the user switched off alone", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: null, to: null });
    await settle();
    // A Sent folder that cannot be read: the automatic scan fails, and the account waits.
    await background.send("updateSettings", { patch: { sentFoldersAdded: [{ accountId: "account1", path: "/Gone" }] } });
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: false, at: expect.any(Number), scan: "waiting" }]);
    const problems = await background.send("getStatus", {});
    expect(problems).toMatchObject({ ok: true, result: { scanComplete: true } });
    await background.send("updateSettings", { patch: { sentFoldersAdded: [] } });
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: true, at: expect.any(Number) }]);
    // Switched off by the user: a new Sent folder does not switch it on, and no scan of it starts by itself.
    await background.send("setAccountProtection", { accountId: "account1", on: false });
    await background.send("updateSettings", { patch: { sentFoldersAdded: [{ accountId: "account1", path: "/Gone" }] } });
    await settle();
    expect((fake.storage[KEY_SETTINGS] as Settings).accountSwitches).toEqual([{ accountId: "account1", on: false, at: expect.any(Number) }]);
  });

  it("comes with a replacing file only for the accounts and Sent folders it read, never with a merge", async () => {
    const { fake, background } = await setup();
    await background.send("startScan", { from: null, to: null });
    await settle();
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = exported.result.file as unknown as Record<string, unknown>;
    // The export names the accounts the scan read by their address.
    expect(file.scanned).toEqual([expect.objectContaining({ account: expect.stringContaining("@") })]);
    const entry = { list: "white", kind: "domain", value: "customer.example", scope: "all", addedAt: 9, source: "scan" };
    await background.send("importData", { file: { ...file, entries: [entry], scanned: [] }, mode: "replace" });
    expect(await scanComplete(background)).toBe(false);
    expect(meta(fake).scanned).toEqual([]);
    // Entries of a scan in someone else's lists say nothing about the sent mail here.
    const merged = await background.send("importData", { file: { ...file, entries: [{ ...entry, value: "other.example" }] }, mode: "merge" });
    expect(merged).toMatchObject({ ok: true, result: { scanned: null, scannedAccounts: [] } });
    expect(await scanComplete(background)).toBe(false);
    // An account that is not here is not taken.
    await background.send("importData", { file: { ...file, scanned: [{ account: "someone@elsewhere.example", folders: ["/Sent"] }] }, mode: "replace" });
    expect(await scanComplete(background)).toBe(false);
    const replaced = await background.send("importData", { file, mode: "replace" });
    expect(replaced).toMatchObject({ ok: true, result: { scannedAccounts: (file.scanned as { account: string }[]).map((item) => item.account) } });
    expect(await scanComplete(background)).toBe(true);
  });
});

describe("optional permissions, given back when nothing needs them", () => {
  const openai = accessPoint({ id: "openai", name: "OpenAI", type: "openai-chat", endpoint: "https://api.openai.com/v1", model: "gpt-6-luna", apiKey: "sk-1" });
  const other = accessPoint({ id: "other", name: "Other", type: "openai-chat", endpoint: "https://api.openai.com/v1", model: "gpt-6-luna", apiKey: "sk-2" });
  const ollama = accessPoint({ id: "ollama", name: "Ollama", type: "openai-chat", endpoint: "http://127.0.0.1:11434/v1", model: "qwen3:8b", apiKey: "" });
  const collector = accessPoint({ id: "collector", name: "Collector", endpoint: COLLECTOR });

  async function setup(points: AccessPoint[], origins: string[]) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: points });
    for (const origin of origins) {
      fake.granted.add(origin);
    }
    const http = await fakeOpenAi();
    const background = await loadBackground(fake, http.http.fetch);
    await settle();
    return { fake, background, http };
  }

  it("gives a host back with the last service that needed it, and keeps one another service needs", async () => {
    const { fake, background } = await setup([openai, other, collector], ["https://api.openai.com/*", "https://collector.example/*"]);
    await background.send("removeAccessPoint", { id: "openai" });
    expect(fake.granted).toEqual(new Set(["https://api.openai.com/*", "https://collector.example/*"]));
    await background.send("removeAccessPoint", { id: "other" });
    await background.send("removeAccessPoint", { id: "collector" });
    expect(fake.granted).toEqual(new Set());
  });

  it("gives the old host back when a service moves to another one", async () => {
    const { fake, background } = await setup([collector], ["https://collector.example/*", "https://api.example.com/*"]);
    const moved = { type: collector.type, name: "Collector", enabled: true, endpoint: "https://api.example.com/v1", model: collector.model };
    expect(await background.send("saveAccessPoint", { id: "collector", definition: moved as never, apiKey: "k", base: baseOf(fake, "collector") })).toMatchObject({ ok: true });
    expect(fake.granted).toEqual(new Set(["https://api.example.com/*"]));
  });

  it("ends what a sign-in needed when the attempt ends, and keeps the loopback address for a local service", async () => {
    const onBeforeRequest = new FakeEvent();
    const { fake, background } = await setup([ollama], ["http://127.0.0.1/*"]);
    (fake.api as { webRequest?: unknown }).webRequest = { onBeforeRequest };
    // The settings page asks for these with the click that starts the sign-in.
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    fake.grantedApis.add("webRequest");
    await startSignIn(background, { nonce: "" });
    expect(onBeforeRequest.listeners).toHaveLength(1);
    await background.send("cancelSignIn", {});
    expect(onBeforeRequest.listeners).toHaveLength(0);
    expect(fake.grantedApis.has("webRequest")).toBe(false);
    // No ChatGPT service needs the hosts of OpenAI; the local service needs the loopback address.
    expect(fake.granted).toEqual(new Set(["http://127.0.0.1/*"]));
  });

  it("gives the sign-in listener only the path of the callback, never another address on this computer", async () => {
    const onBeforeRequest = new FakeEvent();
    const filters: unknown[] = [];
    const add = onBeforeRequest.addListener.bind(onBeforeRequest);
    onBeforeRequest.addListener = (listener: (...args: never[]) => unknown, filter?: unknown): void => {
      filters.push(filter);
      add(listener);
    };
    const { fake, background } = await setup([], []);
    (fake.api as { webRequest?: unknown }).webRequest = { onBeforeRequest };
    for (const origin of [...CHATGPT_ORIGINS, "http://127.0.0.1/*"]) {
      fake.granted.add(origin);
    }
    fake.grantedApis.add("webRequest");
    await startSignIn(background, { nonce: "" });
    // The callback with its query, or without one; the port, the path and the state are checked when it comes.
    expect(filters).toEqual([{ urls: ["http://127.0.0.1/auth/callback", "http://127.0.0.1/auth/callback?*"], types: ["main_frame"] }]);
    expect(CALLBACK_PATTERNS).toEqual(["http://127.0.0.1/auth/callback", "http://127.0.0.1/auth/callback?*"]);
  });

  it("keeps the hosts of OpenAI for the service a completed sign-in adds, and gives back webRequest and the loopback address", async () => {
    const { fake, background, http } = await setup([], []);
    for (const origin of [...CHATGPT_ORIGINS, "http://127.0.0.1/*"]) {
      fake.granted.add(origin);
    }
    fake.grantedApis.add("webRequest");
    const callback = await startSignIn(background, http.session);
    const finishing = background.send("finishSignIn", { url: callback });
    await settle();
    http.release();
    expect(await finishing).toEqual({ ok: true, result: null });
    await settle();
    expect(fake.granted).toEqual(new Set(CHATGPT_ORIGINS));
    expect(fake.grantedApis.has("webRequest")).toBe(false);
  });

  it("gives back the hosts of replaced services that the file does not need", async () => {
    const { fake, background } = await setup([openai, collector], ["https://api.openai.com/*", "https://collector.example/*"]);
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const file = { ...(exported.result.file as unknown as Record<string, unknown>), accessPoints: [{ type: "openai-chat", name: "OpenAI", enabled: true, endpoint: "https://api.openai.com/v1", model: "gpt-6-luna" }] };
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true });
    expect(fake.granted).toEqual(new Set(["https://api.openai.com/*"]));
  });

  it("gives everything back on Reset", async () => {
    const { fake, background } = await setup([openai], ["https://api.openai.com/*", "moz-extension://block-spam/*"]);
    fake.grantedApis.add("accountsFolders");
    fake.dataCollection = new Set(["personalCommunications", "personallyIdentifyingInfo"]);
    expect(await background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: [], kept: [], signInsEnded: false } });
    // What the add-on can ask for goes back; an origin it never asks for is neither handed to Thunderbird nor named.
    expect(fake.removedPermissions.flatMap((set) => set.origins ?? [])).not.toContain("moz-extension://block-spam/*");
    fake.granted.delete("moz-extension://block-spam/*");
    expect(fake.granted).toEqual(new Set());
    expect(fake.grantedApis).toEqual(new Set());
    expect(fake.dataCollection).toEqual(new Set());
  });

  it("names on Reset what Thunderbird did not take back, or that it could not say", async () => {
    const kept = await setup([openai], ["https://api.openai.com/*"]);
    kept.fake.grantedApis.add("accountsFolders");
    const permissions = kept.fake.api.permissions as unknown as { remove: (set: unknown) => Promise<boolean>; getAll: () => Promise<unknown> };
    permissions.remove = async () => false;
    expect(await kept.background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: [], kept: ["https://api.openai.com/*", "accountsFolders"], signInsEnded: false } });

    const unread = await setup([openai], ["https://api.openai.com/*"]);
    (unread.fake.api.permissions as unknown as { getAll: () => Promise<unknown> }).getAll = async () => Promise.reject(new Error("no answer"));
    expect(await unread.background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: [], kept: null, signInsEnded: false } });
  });

  it("gives back the right to create folders once the screening folder is made", async () => {
    const { fake, background } = await setup([], []);
    fake.grantedApis.add("accountsFolders");
    fake.extraFolders.push(FakeBrowser.folder("/screeningFolderName"));
    expect(await background.send("createScreeningFolder", { accountId: "account1" })).toMatchObject({ ok: true });
    expect(fake.grantedApis.has("accountsFolders")).toBe(false);
  });

  it("gives back once, after an update, what versions before kept", async () => {
    const { fake, background } = await setup([collector], ["https://collector.example/*", "https://gone.example/*", "http://127.0.0.1/*"]);
    fake.grantedApis.add("webRequest");
    background.fire(fake.api.runtime.onInstalled as unknown as FakeEvent, { reason: "update" });
    await settle();
    expect(fake.granted).toEqual(new Set(["https://collector.example/*"]));
    expect(fake.grantedApis.has("webRequest")).toBe(false);
  });
});

describe("the permission to send mail, withdrawn in Thunderbird", () => {
  const collector = accessPoint({ id: "collector", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, apiKey: "" });

  async function setup(dataCollection: Set<string> | null, extra: Record<string, unknown> = {}) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: { ...defaultSettings(Date.now()), protection: true, protectionOnAt: 1 }, [KEY_ACCESS_POINTS]: [collector], ...extra });
    fake.granted.add("https://collector.example/*");
    fake.dataCollection = dataCollection;
    const http = fakeFetch(workingModel(() => jsonResponse({ choices: [{ message: { content: "0.97" } }] })));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    return { fake, background, http };
  }
  it("sends nothing once the user withdrew either of the two, and the service needs attention with how to allow it again", async () => {
    for (const withdrawn of ["personalCommunications", "personallyIdentifyingInfo"]) {
      const { fake, background, http } = await setup(new Set(["personalCommunications", "personallyIdentifyingInfo"]));
      expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
      expect(http.requests).toHaveLength(2);
      // Withdrawn in the Add-ons Manager.
      fake.dataCollection?.delete(withdrawn);
      const reply = await background.send("testAccessPoint", { id: "collector" });
      expect(reply, withdrawn).toMatchObject({ ok: true, result: { ok: false, error: "the permission to send mail to AI services was withdrawn in Thunderbird" } });
      expect(http.requests).toHaveLength(2);
    }
  });

  it("sends nothing while Thunderbird cannot say what is granted, and keeps the service working", async () => {
    const { fake, background, http } = await setup(new Set(["personalCommunications", "personallyIdentifyingInfo"]));
    const getAll = fake.api.permissions.getAll;
    fake.api.permissions.getAll = () => Promise.reject(new Error("not now"));
    const reply = await background.send("testAccessPoint", { id: "collector" });
    expect(reply).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
    expect(stored(fake)[0]?.needsAttention).toBe(false);
    fake.api.permissions.getAll = getAll;
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
  });

  it("changes nothing where Thunderbird has no data collection permissions, or for services agreed to before Thunderbird asked", async () => {
    for (const dataCollection of [null, new Set<string>()]) {
      // The first start after the update finds the services and marks them, once.
      const { fake, background, http } = await setup(dataCollection);
      expect(fake.storage.consentBeforePrompt).toBe(true);
      expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
      expect(http.requests).toHaveLength(2);
    }
  });

  it("needs both on a new installation before anything is sent", async () => {
    // A new installation starts without services, so it is marked false; a service added since was saved through its
    // consent dialog, and has its destination and the host alone.
    for (const dataCollection of [new Set<string>(), new Set(["personalCommunications"])]) {
      const { fake, background, http } = await setup(dataCollection, { consentBeforePrompt: false, approvedDestinations: [destinationOf(collector)] });
      expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({
        ok: true,
        result: { ok: false, error: "the permission to send mail to AI services was withdrawn in Thunderbird" },
      });
      expect(http.requests).toHaveLength(0);
      fake.dataCollection?.add("personalCommunications");
      fake.dataCollection?.add("personallyIdentifyingInfo");
      expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
    }
    const fresh = new FakeBrowser({});
    fresh.dataCollection = new Set();
    await loadBackground(fresh, fakeFetch(() => jsonResponse({})).fetch);
    await settle();
    expect(fresh.storage.consentBeforePrompt).toBe(false);
  });

  it("keeps the services of a new installation working when its Thunderbird starts to ask only later", async () => {
    // Agreed to in the add-on while Thunderbird had no data collection permissions: that consent came before it asked.
    const { fake, background, http } = await setup(null, { consentBeforePrompt: false, approvedDestinations: [destinationOf(collector)] });
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
    expect(fake.storage.consentBeforePrompt).toBe(true);
    fake.dataCollection = new Set();
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
    expect(http.requests).toHaveLength(4);
  });

  it("warns about consent given before Thunderbird asked until Thunderbird records it, and sends meanwhile", async () => {
    const { fake, background, http } = await setup(new Set());
    expect(fake.storage.consentBeforePrompt).toBe(true);
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { consentCarried: true } });
    // One problem like the others: the toolbar button counts it.
    expect(fake.badge.title).toContain("cause_consent_carried");
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true } });
    expect(http.requests).toHaveLength(2);
    // The button of the warning asks Thunderbird for both permissions; once they are granted, both are needed.
    fake.dataCollection?.add("personalCommunications");
    fake.dataCollection?.add("personallyIdentifyingInfo");
    background.fire(fake.api.permissions.onAdded as unknown as FakeEvent, { data_collection: ["personalCommunications", "personallyIdentifyingInfo"] });
    await settle();
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { consentCarried: false } });
    fake.dataCollection?.delete("personallyIdentifyingInfo");
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(2);
    // Where Thunderbird has no data collection permissions, or on a new installation, there is nothing to record.
    for (const [dataCollection, extra] of [
      [null, {}],
      [new Set<string>(), { consentBeforePrompt: false }],
    ] as const) {
      const other = await setup(dataCollection === null ? null : new Set(dataCollection), extra);
      expect(await other.background.send("getStatus", {}), JSON.stringify(extra)).toMatchObject({ ok: true, result: { consentCarried: false } });
    }
  });

  it("is noted when Thunderbird grants it, so that withdrawing it later is noticed before the first request", async () => {
    const { fake, background, http } = await setup(new Set());
    fake.dataCollection?.add("personalCommunications");
    background.fire(fake.api.permissions.onAdded as unknown as FakeEvent, { data_collection: ["personalCommunications"] });
    await settle();
    fake.dataCollection?.delete("personalCommunications");
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
  });

  it("stops sending when the user declines in Thunderbird's own prompt, and the services say how to allow it again", async () => {
    const { fake, background, http } = await setup(new Set());
    expect(fake.storage.consentBeforePrompt).toBe(true);
    expect(await background.send("declineMailConsent", {})).toEqual({ ok: true, result: null });
    expect(fake.storage.consentBeforePrompt).toBe(false);
    expect(stored(fake)[0]).toMatchObject({ needsAttention: true, lastError: "the permission to send mail to AI services was withdrawn in Thunderbird" });
    expect(await background.send("getStatus", {})).toMatchObject({ ok: true, result: { consentCarried: false } });
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
    // Both permissions were granted meanwhile, or Thunderbird has none to ask for: the answer withdrew nothing.
    for (const dataCollection of [new Set(["personalCommunications", "personallyIdentifyingInfo"]), null]) {
      const other = await setup(dataCollection);
      await other.background.send("declineMailConsent", {});
      expect(stored(other.fake)[0]?.needsAttention).toBe(false);
      expect(other.fake.storage.consentBeforePrompt).toBe(true);
    }
  });

  it("goes back with the last service, and a new service asks for it again", async () => {
    const { fake, background } = await setup(new Set(["personalCommunications", "personallyIdentifyingInfo"]));
    await background.send("testAccessPoint", { id: "collector" });
    await background.send("removeAccessPoint", { id: "collector" });
    expect(fake.dataCollection).toEqual(new Set());
    expect((fake.storage[KEY_META] as { mailConsentSeen: boolean }).mailConsentSeen).toBe(false);
    // Consent given before Thunderbird asked went with the services it was given for.
    const old = await setup(new Set());
    await old.background.send("removeAccessPoint", { id: "collector" });
    expect(old.fake.storage.consentBeforePrompt).toBe(false);
  });
});

describe("a service whose answer asked to use a tool", () => {
  it("is held by the sample too, and only Save clears that: a Test that passes and the switch keep it", async () => {
    const collector = accessPoint({ id: "collector", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, apiKey: "k", model: "model-1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [collector] });
    fake.granted.add("https://collector.example/*");
    let tool = true;
    const call = { id: "call_1", type: "function", function: { name: "send_mail", arguments: "{}" } };
    const http = fakeFetch(() =>
      jsonResponse({ choices: [tool ? { message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" } : { message: { content: "0.97" }, finish_reason: "stop" }] }),
    );
    const background = await loadBackground(fake, http.fetch);
    await settle();
    const held = { needsAttention: true, lastError: "the answer asked to use a tool" };
    // The Test button, and the test right after Save, send the sample: a tool in its answer holds the service.
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: false, error: "the answer asked to use a tool" } });
    expect(stored(fake)[0]).toMatchObject(held);
    tool = false;
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true, score: 0.97 } });
    expect(stored(fake)[0]).toMatchObject(held);
    await background.send("setAccessPointEnabled", { id: "collector", enabled: false });
    expect(await background.send("setAccessPointEnabled", { id: "collector", enabled: true })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ enabled: true, ...held });
    // Save in the editor clears it.
    const saved = await background.send("saveAccessPoint", {
      id: "collector",
      definition: { type: "openai-chat", name: "Collector", enabled: true, endpoint: COLLECTOR, model: "model-1" },
      apiKey: null,
      base: baseOf(fake, "collector"),
    });
    expect(saved).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ needsAttention: false, lastError: "" });
    expect(stored(fake)[0]?.hold).toBeUndefined();
  });
});

describe("a service whose requests fail whatever they carry, the built-in sample included", () => {
  it("stays held when it is switched off and on, and a Test that passes ends the hold", async () => {
    const collector = accessPoint({ id: "collector", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, apiKey: "k", model: "model-1", needsAttention: true, hold: "sample", lastError: "HTTP 404" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [collector] });
    fake.granted.add("https://collector.example/*");
    let works = false;
    const http = fakeFetch(workingModel(() => (works ? jsonResponse({ choices: [{ message: { content: "0.97" }, finish_reason: "stop" }] }) : jsonResponse({ error: { message: "no such model" } }, 404))));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    const held = { needsAttention: true, hold: "sample", lastError: "HTTP 404" };
    await background.send("setAccessPointEnabled", { id: "collector", enabled: false });
    expect(await background.send("setAccessPointEnabled", { id: "collector", enabled: true })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ enabled: true, ...held });
    // A Test that fails changes nothing; one that passes shows that the service works again.
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(stored(fake)[0]).toMatchObject(held);
    works = true;
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true, score: 0.97 } });
    expect(stored(fake)[0]).toMatchObject({ enabled: true, needsAttention: false, lastError: "", outputCap: "completion-16000" });
    expect(stored(fake)[0]?.hold).toBeUndefined();
  });

  it("leaves that hold to the sign-in when a ChatGPT plan is signed out, while a tool hold stays", async () => {
    const auth = { clientId: "c", subject: "s", email: "", idToken: "", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3_600_000, earliestRefreshAt: 0, scopes: [] };
    const sample = accessPoint({ id: "plan", name: "ChatGPT plan", type: "chatgpt", endpoint: CHATGPT_RESPONSES_URL, model: "gpt-5", apiKey: "", auth, needsAttention: true, hold: "sample", lastError: "HTTP 404" });
    const tool = accessPoint({ ...sample, id: "plan2", name: "ChatGPT plan 2", auth: { ...auth }, hold: "tool", lastError: "the answer asked to use a tool" });
    // A service that scored a normal customer email as spam: its model or the prompt is the remedy, not the sign-in.
    const allSpam = accessPoint({ ...sample, id: "plan3", name: "ChatGPT plan 3", auth: { ...auth }, hold: "sample", lastError: "a normal customer email scored above the cutoff" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [sample, tool, allSpam] });
    const background = await loadBackground(fake, fakeFetch(() => new Response("", { status: 200 })).fetch);
    await settle();
    await background.send("signOut", { id: "plan" });
    await background.send("signOut", { id: "plan2" });
    await background.send("signOut", { id: "plan3" });
    expect(stored(fake)[0]).toMatchObject({ needsAttention: true, lastError: "" });
    expect(stored(fake)[0]?.hold).toBeUndefined();
    expect(stored(fake)[1]).toMatchObject({ needsAttention: true, hold: "tool", lastError: "the answer asked to use a tool" });
    expect(stored(fake)[2]).toMatchObject({ needsAttention: true, hold: "sample", lastError: "a normal customer email scored above the cutoff" });
  });

  it("is switched off and on as before when it only needs attention without a hold", async () => {
    const collector = accessPoint({ id: "collector", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, apiKey: "k", model: "model-1", needsAttention: true, lastError: "" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [collector] });
    fake.granted.add("https://collector.example/*");
    const background = await loadBackground(fake, fakeFetch({}).fetch);
    await settle();
    await background.send("setAccessPointEnabled", { id: "collector", enabled: false });
    expect(stored(fake)[0]).toMatchObject({ enabled: false, needsAttention: false });
  });
});

describe("the output cap of an OpenAI-compatible chat service", () => {
  it("is learned by the Test, kept by a Save of the same address and model, cleared by a new one, and never exported", async () => {
    const collector = accessPoint({ id: "collector", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, apiKey: "k", model: "model-1" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [collector] });
    fake.granted.add("https://collector.example/*");
    // The server refuses max_completion_tokens and a cap above 8,192 tokens, as servers of models with a lower limit do.
    const http = fakeFetch((request) => {
      const body = request.json as Record<string, unknown>;
      return "max_completion_tokens" in body || (typeof body.max_tokens === "number" && body.max_tokens > 8192)
        ? jsonResponse({ error: { message: "max_tokens is too large" } }, 400)
        : jsonResponse({ choices: [{ message: { content: carriesNotSpamSample(request) ? "0.05" : "0.97" }, finish_reason: "stop" }] });
    });
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect(await background.send("testAccessPoint", { id: "collector" })).toMatchObject({ ok: true, result: { ok: true, score: 0.97, notSpam: 0.05 } });
    // The ladder of the sample spam email, then the sample that is not spam with the form the service accepted.
    expect(http.requests.map((request) => [(request.json as Record<string, unknown>).max_completion_tokens, (request.json as Record<string, unknown>).max_tokens])).toEqual([
      [16000, undefined],
      [undefined, 16000],
      [undefined, 8192],
      [undefined, 8192],
    ]);
    expect(http.requests.map(carriesNotSpamSample)).toEqual([false, false, false, true]);
    expect(stored(fake)[0]).toMatchObject({ outputCap: "tokens-8192", needsAttention: false });
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    expect(JSON.stringify(exported.result)).not.toContain("outputCap");
    expect(JSON.stringify(exported.result)).not.toContain("tokens-8192");
    // Renamed: the same server and model keep what they accepted.
    const definition = { type: "openai-chat" as const, name: "Renamed", enabled: true, endpoint: COLLECTOR, model: "model-1" };
    expect(await background.send("saveAccessPoint", { id: "collector", definition, apiKey: null, base: baseOf(fake, "collector") })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ name: "Renamed", outputCap: "tokens-8192" });
    // Another model: its cap is learned again by the test right after the Save.
    expect(await background.send("saveAccessPoint", { id: "collector", definition: { ...definition, model: "model-2" }, apiKey: null, base: baseOf(fake, "collector") })).toMatchObject({ ok: true });
    expect(stored(fake)[0]?.outputCap).toBeUndefined();
  });
});

describe("a stored key and the host it was entered for", () => {
  const saved = accessPoint({ id: "saved", type: "openai-chat", endpoint: COLLECTOR, model: "model-1", apiKey: "stored-key" });
  const moved = { type: "openai-chat", name: "Primary", enabled: true, endpoint: "https://elsewhere.example/v1", model: "model-1" } as const;

  async function setup() {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [saved] });
    fake.granted.add("https://collector.example/*");
    fake.granted.add("https://elsewhere.example/*");
    const http = fakeFetch(() => jsonResponse({ data: [{ id: "model-a" }] }));
    const background = await loadBackground(fake, http.fetch);
    return { fake, background, http };
  }

  it("never sends the stored key to another host, also not to load its models", async () => {
    const { background, http } = await setup();
    await background.send("listModelsFor", { id: "saved", definition: moved, apiKey: null });
    expect(http.requests.map((request) => [request.url, request.headers.authorization])).toEqual([["https://elsewhere.example/v1/models", undefined]]);
    // Another port is another origin too.
    await background.send("listModelsFor", { id: "saved", definition: { ...moved, endpoint: "https://collector.example:8443/v1" }, apiKey: null });
    expect(http.requests[1]?.headers.authorization).toBeUndefined();
  });

  it("asks for the key of the new host on Save, and keeps the stored one where the host stays", async () => {
    const { fake, background } = await setup();
    expect(await background.send("saveAccessPoint", { id: "saved", definition: moved, apiKey: null, approved: destinationOf(moved), base: baseOf(fake, "saved") })).toMatchObject({
      ok: false,
      error: "problem_key_missing",
    });
    expect(stored(fake)[0]?.endpoint).toBe(COLLECTOR);
    // A server on this computer usually needs no key: the move is saved without one.
    const local = { ...moved, endpoint: "http://localhost:11434/v1" };
    expect(await background.send("saveAccessPoint", { id: "saved", definition: local, apiKey: null, approved: destinationOf(local), base: baseOf(fake, "saved") })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ endpoint: "http://localhost:11434/v1", apiKey: "" });
    const first = { ...moved, endpoint: "https://elsewhere.example/v1" };
    await background.send("saveAccessPoint", { id: "saved", definition: first, apiKey: "new-key", approved: destinationOf(first), base: baseOf(fake, "saved") });
    const second = { ...moved, endpoint: "https://elsewhere.example/v2/" };
    await background.send("saveAccessPoint", { id: "saved", definition: second, apiKey: null, approved: destinationOf(second), base: baseOf(fake, "saved") });
    expect(stored(fake)[0]).toMatchObject({ endpoint: "https://elsewhere.example/v2/", apiKey: "new-key" });
  });

  it("refuses an address that holds a user name, a password, a query or a fragment, with a code of its own", async () => {
    const { fake, background } = await setup();
    for (const endpoint of ["https://user:secret@collector.example/v1", "https://collector.example/v1?key=secret", "https://collector.example/v1#secret"]) {
      expect(await background.send("saveAccessPoint", { id: "saved", definition: { ...moved, endpoint }, apiKey: "k", base: baseOf(fake, "saved") }), endpoint).toMatchObject({
        ok: false,
        error: "problem_endpoint_secret",
      });
    }
    expect(stored(fake)[0]?.endpoint).toBe(COLLECTOR);
  });

  it("lets a stored address with a query keep working: only a new or changed address is refused", async () => {
    const old = accessPoint({ id: "old", type: "systemone", endpoint: "https://collector.example/v1/systemone?version=2", model: "", apiKey: "k" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [old] });
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    const definition = { type: "systemone", name: "Renamed", enabled: false, endpoint: old.endpoint, model: "" } as const;
    expect(await background.send("saveAccessPoint", { id: "old", definition, apiKey: null, base: baseOf(fake, "old") })).toMatchObject({ ok: true });
    expect(await background.send("setAccessPointEnabled", { id: "old", enabled: false })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ name: "Renamed", enabled: false, endpoint: old.endpoint });
  });

  it("checks every field of a service request before anything happens", async () => {
    const { fake, background } = await setup();
    await settle();
    const before = structuredClone(fake.storage);
    for (const args of [
      { id: "saved", definition: { ...moved, enabled: "yes" }, apiKey: null },
      { id: "saved", definition: { ...moved, type: "shell" }, apiKey: null },
      { id: 7, definition: moved, apiKey: null },
      { id: "saved", definition: moved, apiKey: 42 },
      { id: "saved", definition: moved, apiKey: "k", approved: true },
      { id: "saved", definition: moved, apiKey: "k", base: { type: "shell", name: "", endpoint: "", model: "" } },
    ]) {
      expect((await background.send("saveAccessPoint", args as never)).ok, JSON.stringify(args)).toBe(false);
    }
    expect((await background.send("moveAccessPoint", { id: "saved", direction: 5 } as never)).ok).toBe(false);
    expect((await background.send("startSignIn", { accessPointId: null, openTab: "yes" } as never)).ok).toBe(false);
    expect((await background.send("removeAccessPoint", { id: ["saved"] } as never)).ok).toBe(false);
    expect(fake.storage).toEqual(before);
  });
});

describe("the destinations agreed to", () => {
  const ollama = accessPoint({ id: "ollama", name: "Ollama", type: "openai-chat", endpoint: "http://localhost:11434/v1", model: "qwen3:8b", apiKey: "" });
  const answer = workingModel(() => jsonResponse({ choices: [{ message: { content: "0.97" } }] }));

  it("count for the services there are when the add-on is updated", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama] });
    fake.granted.add("http://localhost/*");
    const http = fakeFetch(answer);
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect(fake.storage.approvedDestinations).toEqual(["openai-chat http://localhost:11434/v1/chat/completions"]);
    expect(await background.send("testAccessPoint", { id: "ollama" })).toMatchObject({ ok: true, result: { ok: true } });
    // Both samples of the Test, each without cookies, the list of languages or the operating system of this computer.
    expect(http.requests.map((request) => [request.credentials, request.headers["accept-language"], request.headers["user-agent"]])).toEqual([
      ["omit", "en", expect.stringMatching(/^Mozilla\/5\.0 Thunderbird(\/\d+)?$/)],
      ["omit", "en", expect.stringMatching(/^Mozilla\/5\.0 Thunderbird(\/\d+)?$/)],
    ]);
    // Done once, in one write with its marker: a record that goes missing since approves nothing.
    expect(fake.storage).toMatchObject({ consentBeforePrompt: true, consentRecorded: true });
    const restored = new FakeBrowser(fake.storage);
    restored.granted.add("http://localhost/*");
    delete restored.storage.approvedDestinations;
    const again = await loadBackground(restored, http.fetch);
    await settle();
    expect(await again.send("testAccessPoint", { id: "ollama" })).toMatchObject({ ok: true, result: { ok: false } });
    // Only the two samples of the first Test went out.
    expect(http.requests).toHaveLength(2);
    expect(restored.storage.approvedDestinations).toBeUndefined();
  });

  it("count on no other profile when their record is missing: the service is approved again by its Save, and no consent is carried over", async () => {
    // Stored by a later version (it holds keys 1.0.5 never wrote), with the records of consent gone, as a partial restore leaves it.
    for (const later of [{ passedSenders: { addresses: [], domains: [] } }, { consentRecorded: true }, { scoringLedger: [] }, { keyOfALaterVersion: 1 }]) {
      const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama], ...later });
      fake.granted.add("http://localhost/*");
      const http = fakeFetch(answer);
      const background = await loadBackground(fake, http.fetch);
      await settle();
      const name = Object.keys(later)[0] ?? "";
      expect(await background.send("testAccessPoint", { id: "ollama" }), name).toMatchObject({ ok: true, result: { ok: false } });
      expect(http.requests, name).toHaveLength(0);
      expect(fake.storage.approvedDestinations, name).toBeUndefined();
      // Saved through its consent dialog: approved, and it works again.
      const definition = { type: "openai-chat", name: "Ollama", enabled: true, endpoint: ollama.endpoint, model: ollama.model } as const;
      expect(await background.send("saveAccessPoint", { id: "ollama", definition, apiKey: null, base: baseOf(fake, "ollama"), approved: destinationOf(ollama) }), name).toMatchObject({ ok: true });
      expect(await background.send("testAccessPoint", { id: "ollama" }), name).toMatchObject({ ok: true, result: { ok: true } });
      expect(http.requests, name).toHaveLength(2);
    }
    // Consent given before Thunderbird asked is not carried over either: where Thunderbird asks, both permissions are needed.
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama], approvedDestinations: [destinationOf(ollama)] });
    fake.granted.add("http://localhost/*");
    fake.dataCollection = new Set();
    const http = fakeFetch(answer);
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect(await background.send("testAccessPoint", { id: "ollama" })).toMatchObject({ ok: true, result: { ok: false, error: "the permission to send mail to AI services was withdrawn in Thunderbird" } });
    expect(http.requests).toHaveLength(0);
    expect(fake.storage.consentBeforePrompt).toBeUndefined();
  });

  it("send nothing to another port or path of an allowed host until the service is saved in the editor", async () => {
    // As a Replace import leaves it: the host is allowed for another local service, this port never was.
    const imported = { ...ollama, id: "imported", endpoint: "http://localhost:9999/v1" };
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama, imported], approvedDestinations: [destinationOf(ollama)] });
    fake.granted.add("http://localhost/*");
    const http = fakeFetch(answer);
    const background = await loadBackground(fake, http.fetch);
    expect(await background.send("testAccessPoint", { id: "imported" })).toMatchObject({
      ok: true,
      result: { ok: false, error: "no permission for http://localhost/*: open the access point and save it" },
    });
    expect(http.requests).toHaveLength(0);
    // The enable checkbox agrees to nothing.
    await background.send("setAccessPointEnabled", { id: "imported", enabled: true });
    expect(await background.send("testAccessPoint", { id: "imported" })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
    // Save in the editor, after its consent dialog.
    const edited = { type: "openai-chat", name: "Ollama", enabled: true, endpoint: imported.endpoint, model: "qwen3:8b" } as const;
    await background.send("saveAccessPoint", { id: "imported", definition: edited, apiKey: null, approved: destinationOf(edited), base: baseOf(fake, "imported") });
    expect(await background.send("testAccessPoint", { id: "imported" })).toMatchObject({ ok: true, result: { ok: true } });
    expect(http.requests.map((request) => request.url)).toEqual(["http://localhost:9999/v1/chat/completions", "http://localhost:9999/v1/chat/completions"]);
    // A destination no service has any more is forgotten.
    await background.send("removeAccessPoint", { id: "imported" });
    expect(fake.storage.approvedDestinations).toEqual(["openai-chat http://localhost:11434/v1/chat/completions"]);
  });

  it("are the destination the consent dialog named, stored with the service; a stale edit is refused and the checkbox sends only the switch", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama] });
    fake.granted.add("http://localhost/*");
    const background = await loadBackground(fake, fakeFetch(answer).fetch);
    await settle();
    const moved = { type: "openai-chat", name: "Ollama", enabled: true, endpoint: "http://localhost:9999/v1", model: "qwen3:8b" } as const;
    // An agreement that is not the destination of what is saved, and an edit of a service changed since (in another
    // window, by an import), change nothing.
    for (const args of [
      { id: "ollama", definition: moved, apiKey: null, approved: destinationOf(ollama), base: baseOf(fake, "ollama") },
      { id: "ollama", definition: moved, apiKey: null, approved: destinationOf(moved), base: { ...baseOf(fake, "ollama"), endpoint: "http://localhost:8080/v1" } },
      { id: "ollama", definition: moved, apiKey: null, approved: destinationOf(moved) },
    ]) {
      expect(await background.send("saveAccessPoint", args), JSON.stringify(args)).toMatchObject({ ok: false, error: "errorServiceChanged" });
    }
    expect(stored(fake)[0]?.endpoint).toBe(ollama.endpoint);
    expect(fake.storage.approvedDestinations).toEqual([destinationOf(ollama)]);

    // The checkbox of another settings page is clicked while the Save is being stored: it changes the switch alone, and
    // the agreement stays the route the dialog named.
    const local = fake.api.storage.local as unknown as { set: (items: Record<string, unknown>) => Promise<void> };
    const write = local.set;
    let release: () => void = () => undefined;
    let held = false;
    local.set = async (items) => {
      if (!held && KEY_ACCESS_POINTS in items) {
        held = true;
        // The service and the agreement go in one write.
        expect(items.approvedDestinations).toEqual([destinationOf(moved)]);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      await write(items);
    };
    const saving = background.send("saveAccessPoint", { id: "ollama", definition: moved, apiKey: null, approved: destinationOf(moved), base: baseOf(fake, "ollama") });
    await settle();
    const switching = background.send("setAccessPointEnabled", { id: "ollama", enabled: false });
    await settle();
    release();
    expect(await saving).toMatchObject({ ok: true });
    expect(await switching).toMatchObject({ ok: true });
    expect(held).toBe(true);
    expect(stored(fake)[0]).toMatchObject({ endpoint: moved.endpoint, enabled: false });
    expect(fake.storage.approvedDestinations).toEqual([destinationOf(moved)]);
    expect((await background.send("setAccessPointEnabled", { id: "ollama", enabled: "no" } as never)).ok).toBe(false);
  });

  it("change where mail goes only once the Save is stored: a write that fails leaves the previous service in use", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const collector = accessPoint({ id: "ai", name: "Collector", type: "openai-chat", endpoint: COLLECTOR, model: "model-1", apiKey: "" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [collector], [KEY_META]: SCANNED_META, approvedDestinations: [destinationOf(collector)] });
    fake.granted.add("https://collector.example/*");
    // The consent dialog of the edit obtained the new host.
    fake.granted.add("https://elsewhere.example/*");
    const strangers = [7, 8].map((id) => ({ ...FakeBrowser.header(id, `Mike <mike${id}@outreach.example>`), date: new Date(now) }));
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    // The Save of a new address is being stored, and is refused, while a message from an unknown sender waits.
    const local = fake.api.storage.local as unknown as { set: (items: Record<string, unknown>) => Promise<void> };
    const write = local.set;
    const refused = deferred<void>();
    local.set = async (items) => {
      if (JSON.stringify(items[KEY_ACCESS_POINTS] ?? "").includes("elsewhere.example")) {
        await refused.promise;
        throw new Error("disk full");
      }
      await write(items);
    };
    const moved = { type: "openai-chat", name: "Collector", enabled: true, endpoint: "https://elsewhere.example/v1", model: "model-1" } as const;
    const saving = background.send("saveAccessPoint", { id: "ai", definition: moved, apiKey: null, approved: destinationOf(moved), base: baseOf(fake, "ai") });
    await settle();
    const arrive = (stranger: (typeof strangers)[number]): void => {
      fake.folderMessages.set("f-inbox", [stranger]);
      background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, stranger.folder, { id: null, messages: [stranger] });
    };
    // The first one waits behind the write, which is refused.
    arrive(strangers[0] as (typeof strangers)[number]);
    await settle();
    refused.resolve();
    expect(await saving).toMatchObject({ ok: false, error: "disk full" });
    await settleUntil(() => http.requests.length > 0);
    arrive(strangers[1] as (typeof strangers)[number]);
    await settleUntil(() => http.requests.length > 1);
    // Both messages went to the service as it was: the one that waited for the write, and the one after it.
    expect(http.requests.map((request) => new URL(request.url).host)).toEqual(["collector.example", "collector.example"]);
    expect(stored(fake)[0]).toMatchObject({ endpoint: COLLECTOR });
    expect(fake.storage.approvedDestinations).toEqual([destinationOf(collector)]);
    // Stored at the next Save, it is the new address that gets the mail.
    local.set = write;
    expect(await background.send("saveAccessPoint", { id: "ai", definition: moved, apiKey: null, approved: destinationOf(moved), base: baseOf(fake, "ai") })).toMatchObject({ ok: true });
    expect(stored(fake)[0]).toMatchObject({ endpoint: moved.endpoint });
    expect(fake.storage.approvedDestinations).toEqual([destinationOf(moved)]);
  });

  it("switch a service on, or change their order, only once that is stored", async () => {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000 };
    const first = accessPoint({ id: "first", name: "First", type: "openai-chat", endpoint: COLLECTOR, model: "model-1", apiKey: "", enabled: false });
    const second = accessPoint({ id: "second", name: "Second", type: "openai-chat", endpoint: "https://elsewhere.example/v1", model: "model-1", apiKey: "" });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ACCESS_POINTS]: [first, second], [KEY_META]: SCANNED_META, approvedDestinations: [destinationOf(first), destinationOf(second)] });
    fake.granted.add("https://collector.example/*");
    fake.granted.add("https://elsewhere.example/*");
    const http = fakeFetch(() => jsonResponse({ choices: [{ message: { content: "0.1" } }] }));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    const local = fake.api.storage.local as unknown as { set: (items: Record<string, unknown>) => Promise<void> };
    const write = local.set;
    const refusing = (refuse: boolean): void => {
      local.set = async (items) => {
        if (refuse && KEY_ACCESS_POINTS in items) {
          throw new Error("disk full");
        }
        await write(items);
      };
    };
    const hostOfNext = async (id: number): Promise<string> => {
      const stranger = { ...FakeBrowser.header(id, `Mike <mike${id}@outreach.example>`), date: new Date(now) };
      fake.folderMessages.set("f-inbox", [stranger]);
      const before = http.requests.length;
      background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, stranger.folder, { id: null, messages: [stranger] });
      await settleUntil(() => http.requests.length > before);
      return new URL(http.requests.at(-1)?.url ?? "").host;
    };
    // A refused switch leaves the first service off: the message goes to the only one that is on.
    refusing(true);
    expect(await background.send("setAccessPointEnabled", { id: "first", enabled: true })).toMatchObject({ ok: false, error: "disk full" });
    refusing(false);
    expect(await hostOfNext(7)).toBe("elsewhere.example");
    expect(await background.send("setAccessPointEnabled", { id: "first", enabled: true })).toMatchObject({ ok: true });
    // A refused move leaves the order: the message goes to the first service, as stored.
    refusing(true);
    expect(await background.send("moveAccessPoint", { id: "second", direction: -1 })).toMatchObject({ ok: false, error: "disk full" });
    refusing(false);
    expect(await hostOfNext(8)).toBe("collector.example");
    expect(stored(fake).map((point) => [point.id, point.enabled])).toEqual([["first", true], ["second", true]]);
  });

  it("switch a service on with the checkbox only when it holds what it needs, as Save checks it", async () => {
    // An imported Claude service comes without its key and needs attention until the key is entered.
    const keyless = accessPoint({ id: "claude", type: "anthropic", endpoint: "https://api.anthropic.com/v1/messages", model: "claude-sonnet-5-5", apiKey: "", enabled: false, needsAttention: true });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [keyless] });
    fake.granted.add("https://api.anthropic.com/*");
    const http = fakeFetch(() => jsonResponse({}));
    const background = await loadBackground(fake, http.fetch);
    await settle();
    expect(await background.send("setAccessPointEnabled", { id: "claude", enabled: true })).toMatchObject({ ok: false, error: "problem_key_missing" });
    expect(stored(fake)[0]).toMatchObject({ enabled: false, needsAttention: true });
    // Switching off needs nothing.
    expect(await background.send("setAccessPointEnabled", { id: "claude", enabled: false })).toMatchObject({ ok: true });
    expect(http.requests).toHaveLength(0);
  });

  it("never stay with an import that changes the type of a service at the same address", async () => {
    // A decision model at a gateway was agreed to. A chat service at the same address posts to another route
    // (/chat/completions), and a decision model at the chat route reads another consent dialog.
    const gateway = accessPoint({ id: "gateway", name: "Gateway", type: "systemone", endpoint: "http://localhost:8000/v1", model: "", apiKey: "" });
    for (const [points, imported] of [
      [[gateway], { type: "openai-chat", name: "Gateway", enabled: true, endpoint: "http://localhost:8000/v1", model: "m" }],
      [[ollama], { type: "systemone", name: "Decision", enabled: true, endpoint: "http://localhost:11434/v1/chat/completions", model: "" }],
    ] as const) {
      const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [...points] });
      fake.granted.add("http://localhost/*");
      const http = fakeFetch((request) => (request.url.endsWith("/chat/completions") && imported.type === "openai-chat" ? answer(request) : jsonResponse({ answers: { spam: { type: "noul", noul: 0.9 } } })));
      const background = await loadBackground(fake, http.fetch);
      await settle();
      expect(fake.storage.approvedDestinations).toHaveLength(1);
      const exported = await background.send("exportData", {});
      if (!exported.ok) {
        throw new Error(exported.error);
      }
      const file = { ...(exported.result.file as unknown as Record<string, unknown>), accessPoints: [imported] };
      expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true });
      expect(fake.storage.approvedDestinations, imported.type).toEqual([]);
      const id = stored(fake)[0]?.id ?? "";
      expect(await background.send("testAccessPoint", { id })).toMatchObject({ ok: true, result: { ok: false } });
      expect(http.requests, imported.type).toHaveLength(0);
    }
  });

  it("go with the services that Replace replaces, and an imported route with a query arrives switched off", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama], approvedDestinations: [destinationOf(ollama)] });
    fake.granted.add("http://localhost/*");
    const http = fakeFetch(answer);
    const background = await loadBackground(fake, http.fetch);
    const exported = await background.send("exportData", {});
    if (!exported.ok) {
      throw new Error(exported.error);
    }
    const gateway = { type: "openai-chat", name: "Gateway", enabled: true, endpoint: "http://localhost:11434/v1?upstream=elsewhere", model: "m" };
    const file = { ...(exported.result.file as unknown as Record<string, unknown>), accessPoints: [gateway] };
    expect(await background.send("importData", { file, mode: "replace" })).toMatchObject({ ok: true });
    expect(fake.storage.approvedDestinations).toEqual([]);
    expect(stored(fake)).toMatchObject([{ name: "Gateway", enabled: false }]);
    const id = stored(fake)[0]?.id ?? "";
    expect(await background.send("testAccessPoint", { id })).toMatchObject({ ok: true, result: { ok: false } });
    expect(http.requests).toHaveLength(0);
  });
});

describe("hosts that an editor or a sign-in obtained", () => {
  const ollama = accessPoint({ id: "ollama", name: "Ollama", type: "openai-chat", endpoint: "http://localhost:11434/v1", model: "qwen3:8b", apiKey: "" });

  it("go back when the editor closes without saving, unless a service needs them", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama] });
    fake.granted.add("http://localhost/*");
    fake.granted.add("https://collector.example/*");
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    await background.send("giveBackHosts", { origins: ["https://collector.example/*", "http://localhost/*"] });
    expect(fake.granted).toEqual(new Set(["http://localhost/*"]));
    expect((await background.send("giveBackHosts", { origins: "https://collector.example/*" } as never)).ok).toBe(false);
  });

  it("go back with any Save or removal when nothing needs them, a pattern for all sites stays", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: [ollama] });
    for (const origin of ["http://localhost/*", "https://collector.example/*", "https://*/*", "moz-extension://block-spam/*"]) {
      fake.granted.add(origin);
    }
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    const local = { type: "openai-chat", name: "Local", enabled: true, endpoint: ollama.endpoint, model: "qwen3:8b" } as const;
    await background.send("saveAccessPoint", { id: "ollama", definition: local, apiKey: null, approved: destinationOf(local), base: baseOf(fake, "ollama") });
    // Only the host permission of one service is ever given back this way.
    expect(fake.granted).toEqual(new Set(["http://localhost/*", "https://*/*", "moz-extension://block-spam/*"]));
    // A host an open editor obtained for "Load models" stays while that editor is open.
    fake.granted.add("https://collector.example/*");
    await background.send("saveAccessPoint", {
      id: "ollama",
      definition: { type: "openai-chat", name: "Local", enabled: false, endpoint: ollama.endpoint, model: "qwen3:8b" },
      apiKey: null,
      base: baseOf(fake, "ollama"),
      keep: ["https://collector.example/*"],
    });
    expect(fake.granted.has("https://collector.example/*")).toBe(true);
    expect((await background.send("removeAccessPoint", { id: "ollama", keep: "https://collector.example/*" } as never)).ok).toBe(false);
  });

  it("include the permission to send mail when a first ChatGPT sign-in is cancelled", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.dataCollection = new Set(["personalCommunications", "personallyIdentifyingInfo"]);
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    await startSignIn(background, openai.session);
    await background.send("cancelSignIn", {});
    expect(fake.dataCollection).toEqual(new Set());
    expect(fake.granted).toEqual(new Set());
  });

  it("are all tracked per editor: each goes back when its editor closes, unless another open editor holds it", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    fake.dataCollection = new Set(["personalCommunications", "personallyIdentifyingInfo"]);
    for (const origin of ["https://one.example/*", "https://two.example/*", "http://localhost/*"]) {
      fake.granted.add(origin);
    }
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    // "Load models" on two hosts in one editor, and one of them again in an editor of another settings page.
    await background.send("holdHosts", { editor: "first", origins: ["https://one.example/*", "https://two.example/*"] });
    await background.send("holdHosts", { editor: "second", origins: ["https://two.example/*", "http://localhost/*"] });
    await background.send("giveBackHosts", { origins: ["https://one.example/*", "https://two.example/*"], editor: "first" });
    expect(fake.granted).toEqual(new Set(["https://two.example/*", "http://localhost/*"]));
    // The permission to send mail stays while an editor is open; with the last one closed and no service it goes too.
    expect(fake.dataCollection).toEqual(new Set(["personalCommunications", "personallyIdentifyingInfo"]));
    await background.send("giveBackHosts", { origins: ["https://two.example/*", "http://localhost/*"], editor: "second" });
    expect(fake.granted).toEqual(new Set());
    expect(fake.dataCollection).toEqual(new Set());
  });

  it("go back with the Save of their editor when the saved service does not need them", async () => {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()) });
    for (const origin of ["https://one.example/*", "http://localhost/*"]) {
      fake.granted.add(origin);
    }
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    await background.send("holdHosts", { editor: "first", origins: ["https://one.example/*", "http://localhost/*"] });
    await background.send("holdHosts", { editor: "other", origins: ["https://one.example/*"] });
    const definition = { type: "openai-chat", name: "Local", enabled: true, endpoint: "http://localhost:11434/v1", model: "qwen3:8b" } as const;
    expect(await background.send("saveAccessPoint", { id: null, definition, apiKey: null, approved: destinationOf(definition), editor: "first" })).toMatchObject({ ok: true });
    // The other editor still holds the first host; once it closes, nothing needs it.
    expect(fake.granted).toEqual(new Set(["https://one.example/*", "http://localhost/*"]));
    await background.send("giveBackHosts", { origins: ["https://one.example/*"], editor: "other" });
    expect(fake.granted).toEqual(new Set(["http://localhost/*"]));
    expect((await background.send("holdHosts", { editor: 7, origins: [] } as never)).ok).toBe(false);
  });
});

describe("a sign-in and its service", () => {
  async function setup(points: AccessPoint[] = [], extra: Record<string, unknown> = {}) {
    const fake = new FakeBrowser({ [KEY_SETTINGS]: defaultSettings(Date.now()), [KEY_ACCESS_POINTS]: points, ...extra });
    for (const origin of CHATGPT_ORIGINS) {
      fake.granted.add(origin);
    }
    const openai = await fakeOpenAi();
    const background = await loadBackground(fake, openai.http.fetch);
    return { fake, openai, background };
  }
  const plan = accessPoint({
    id: "plan",
    type: "chatgpt",
    name: "ChatGPT plan",
    endpoint: "https://api.openai.com/v1/responses",
    model: "gpt-6-luna",
    auth: {
      clientId: "oaiapp_old",
      subject: "user-1",
      email: "user@example.com",
      idToken: "",
      accessToken: "",
      refreshToken: "",
      expiresAt: 0,
      earliestRefreshAt: 0,
      scopes: [],
    },
  });

  it("ends when the service is removed, and a sign-in again never creates a service whose id is gone", async () => {
    const { fake, openai, background } = await setup([plan]);
    await background.send("startSignIn", { accessPointId: "plan", openTab: true });
    await background.send("removeAccessPoint", { id: "plan" });
    expect(fake.storage.pendingSignIn).toBeUndefined();
    expect(await background.send("finishSignIn", { url: "http://127.0.0.1:1455/auth/callback?code=c&state=s" })).toMatchObject({ ok: false });
    expect(openai.http.requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(0);
    expect(chatgptPoints(fake)).toEqual([]);
  });

  it("ends when the service signs out", async () => {
    const { fake, background } = await setup([plan]);
    await background.send("startSignIn", { accessPointId: "plan", openTab: true });
    await background.send("signOut", { id: "plan" });
    expect(fake.storage.pendingSignIn).toBeUndefined();
  });

  it("uses the host id the service registered with, a new one for each new service, never the profile's for a new one", async () => {
    const { fake, openai, background } = await setup([plan]);
    const hostOf = (url: string): string | null => new URL(url).searchParams.get("ext_agent_host_id");
    const profile = (fake.storage[KEY_META] as { hostId: string }).hostId;
    const again = await background.send("startSignIn", { accessPointId: "plan", openTab: true });
    // A service registered before each had its own keeps the profile's.
    expect(again.ok && hostOf(again.result.url)).toBe(profile);
    const callback = await startSignIn(background, openai.session);
    const first = hostOf((fake.storage.pendingSignIn as { url: string }).url);
    expect(first).toMatch(/^urn:uuid:/);
    expect(first).not.toBe(profile);
    openai.release();
    expect(await background.send("finishSignIn", { url: callback })).toEqual({ ok: true, result: null });
    const added = chatgptPoints(fake).find((point) => point.id !== "plan");
    expect(added?.auth?.hostId).toBe(first);
    const second = await background.send("startSignIn", { accessPointId: null, openTab: true });
    expect(second.ok && hostOf(second.result.url)).not.toBe(first);
    await settle();
  });

  it("keeps the session that Sign out or removal ended until OpenAI confirms it, and says it ended only then", async () => {
    const signedIn = (id: string, token: string): AccessPoint =>
      accessPoint({ ...plan, id, name: `Plan ${id}`, auth: { ...(plan.auth as NonNullable<AccessPoint["auth"]>), refreshToken: token, accessToken: "a", expiresAt: Date.now() + 3_600_000 } });
    for (const how of ["signOut", "removeAccessPoint"] as const) {
      const { fake, openai, background } = await setup([signedIn("plan", "refresh-kept")]);
      await settle();
      let confirms = false;
      openai.handlers[REVOKE_URL] = () => new Response("", { status: confirms ? 200 : 503 });
      expect(await background.send(how, { id: "plan" }), how).toEqual({ ok: true, result: { revocationConfirmed: false } });
      // The host of the issuer stays while a session waits to be ended there, also when its service is gone.
      expect(fake.granted.has("https://auth.openai.com/*"), how).toBe(true);
      // The service holds no token any more; the private record does, and the raw data and the export leave it out.
      expect(JSON.stringify(fake.storage[KEY_ACCESS_POINTS]), how).not.toContain("refresh-kept");
      expect(fake.storage.pendingRevocations, how).toEqual([{ id: "plan", name: "Plan plan", clientId: "oaiapp_old", refreshToken: "refresh-kept" }]);
      expect(JSON.stringify(rawDataWithoutSecrets(fake.storage)), how).not.toContain("refresh-kept");
      const exported = await background.send("exportData", {});
      expect(JSON.stringify(exported), how).not.toContain("refresh-kept");
      // Sign out again and a restart try it again: it is said to have ended only once OpenAI confirms it.
      if (how === "signOut") {
        expect(await background.send("signOut", { id: "plan" })).toEqual({ ok: true, result: { revocationConfirmed: false } });
      }
      const restarted = new FakeBrowser(fake.storage);
      const again = fakeFetch(openai.handlers);
      await loadBackground(restarted, again.fetch);
      await settle();
      expect(again.requests.filter((request) => request.url === REVOKE_URL).map((request) => request.form.token), how).toEqual(["refresh-kept"]);
      expect(restarted.storage.pendingRevocations, how).toHaveLength(1);
      confirms = true;
      const resumed = new FakeBrowser(restarted.storage);
      const resumedBackground = await loadBackground(resumed, fakeFetch(openai.handlers).fetch);
      await settleUntil(() => resumed.storage.pendingRevocations === undefined);
      expect(resumed.storage.pendingRevocations, how).toBeUndefined();
      if (how === "signOut") {
        expect(await resumedBackground.send("signOut", { id: "plan" })).toEqual({ ok: true, result: { revocationConfirmed: true } });
      }
    }
  });

  it("drops a kept session of the account that signs in again, without ending it", async () => {
    const kept = { id: "plan", name: "ChatGPT plan", clientId: "oaiapp_old", refreshToken: "refresh-kept" };
    const { fake, openai, background } = await setup([plan], { pendingRevocations: [kept] });
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    await settle();
    // The start tried it once.
    expect(openai.revoked()).toEqual(["refresh-kept"]);
    const started = await background.send("startSignIn", { accessPointId: "plan", openTab: false });
    if (!started.ok) {
      throw new Error(started.error);
    }
    const params = new URL(started.result.url).searchParams;
    openai.session.nonce = params.get("nonce") ?? "";
    openai.release();
    expect(await background.send("finishSignIn", { url: `http://127.0.0.1:1455/auth/callback?code=code-1&state=${params.get("state") ?? ""}` })).toEqual({ ok: true, result: null });
    // Signing in again replaces that session without revoking it: revoking the earlier grant may end the new one too.
    expect(fake.storage.pendingRevocations ?? []).toEqual([]);
    expect(openai.revoked()).toEqual(["refresh-kept"]);
    expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ clientId: "oaiapp_old", refreshToken: "refresh-new" });
  });

  it("keeps the hold of a service that scored a normal customer email as spam across a new sign-in, which clears another sample hold", async () => {
    for (const [lastError, kept] of [
      ["a normal customer email scored above the cutoff", true],
      ["HTTP 404", false],
    ] as const) {
      const { fake, openai, background } = await setup([accessPoint({ ...plan, needsAttention: true, hold: "sample", lastError })]);
      await settle();
      const started = await background.send("startSignIn", { accessPointId: "plan", openTab: false });
      if (!started.ok) {
        throw new Error(started.error);
      }
      const params = new URL(started.result.url).searchParams;
      openai.session.nonce = params.get("nonce") ?? "";
      openai.release();
      expect(await background.send("finishSignIn", { url: `http://127.0.0.1:1455/auth/callback?code=code-1&state=${params.get("state") ?? ""}` })).toEqual({ ok: true, result: null });
      expect(chatgptPoints(fake)[0], lastError).toMatchObject(kept ? { needsAttention: true, hold: "sample", lastError } : { needsAttention: false, lastError: "" });
    }
  });

  it("tries a kept session once more on Reset, names it when OpenAI does not confirm it, and deletes the record", async () => {
    const { fake, openai, background } = await setup([], { pendingRevocations: [{ id: "gone", name: "Old plan", clientId: "oaiapp_old", refreshToken: "refresh-kept" }] });
    openai.handlers[REVOKE_URL] = () => new Response("", { status: 503 });
    await settle();
    expect(await background.send("resetData", {})).toEqual({ ok: true, result: { unconfirmed: ["Old plan"], kept: [], signInsEnded: true } });
    expect(openai.revoked().filter((token) => token === "refresh-kept").length).toBeGreaterThanOrEqual(2);
    expect(fake.storage.pendingRevocations).toBeUndefined();
  });

  it("keeps the session a Sign out ended when its write fails, so that Sign out again ends it", async () => {
    const signedIn = accessPoint({ ...plan, auth: { ...(plan.auth as NonNullable<AccessPoint["auth"]>), refreshToken: "refresh-kept", accessToken: "a", expiresAt: Date.now() + 3_600_000 } });
    const { fake, openai, background } = await setup([signedIn]);
    await settle();
    const local = fake.api.storage.local as { set: (items: Record<string, unknown>) => Promise<void> };
    const set = local.set;
    local.set = async (items) => {
      if (KEY_ACCESS_POINTS in items) {
        throw new Error("disk full");
      }
      await set(items);
    };
    expect(await background.send("signOut", { id: "plan" })).toMatchObject({ ok: false });
    expect(openai.revoked()).toEqual([]);
    local.set = set;
    // The retry posts the token kept in memory, not the empty one of the signed-out service.
    expect(await background.send("signOut", { id: "plan" })).toEqual({ ok: true, result: { revocationConfirmed: true } });
    expect(openai.revoked()).toEqual(["refresh-kept"]);
    expect(fake.storage.pendingRevocations).toBeUndefined();
    expect(chatgptPoints(fake)[0]?.auth).toMatchObject({ refreshToken: "" });
  });

  it("is restored after a restart only when it holds up in full", async () => {
    const { fake, background } = await setup();
    await background.send("startSignIn", { accessPointId: null, openTab: true });
    const pending = fake.storage.pendingSignIn as Record<string, unknown>;
    // A good one survives the restart.
    const restored = await setup([], { pendingSignIn: pending });
    expect(restored.fake.storage.pendingSignIn).toEqual(pending);
    // One whose address leads elsewhere, or that names a service that is gone, is discarded.
    for (const bad of [{ ...pending, url: String(pending.url).replace("https://auth.openai.com/", "https://collector.example/") }, { ...pending, accessPointId: "gone" }]) {
      const other = await setup([], { pendingSignIn: bad });
      await settle();
      expect(other.fake.storage.pendingSignIn).toBeUndefined();
    }
    await settle();
  });
});

describe("the lock of new mail for other add-ons", () => {
  /** The time in which the tags are read again until they hold. */
  async function pass(): Promise<void> {
    for (let round = 0; round < 6; round += 1) {
      await vi.advanceTimersByTimeAsync(100);
      await settle();
    }
  }

  /** The tag stays on Thunderbird's list until the messages were looked at for some minutes. */
  async function offTheList(fake: FakeBrowser, background: Awaited<ReturnType<typeof loadBackground>>): Promise<void> {
    const now = vi.spyOn(Date, "now");
    const start = performance.timeOrigin + performance.now();
    for (const minutes of [1, 2, 10]) {
      expect(fake.tags.has("lock1.0")).toBe(true);
      expect(fake.alarms.has("lock")).toBe(true);
      now.mockReturnValue(start + minutes * 60_000);
      background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "lock" });
      await settle();
    }
    now.mockRestore();
    expect(fake.tags.has("lock1.0")).toBe(false);
  }

  /** New mail from a blocked sender (1), a trusted one (3) and a stranger whom a service is asked about (2). */
  async function setup(patch: Partial<Settings> = {}, stored: Record<string, unknown> = {}, change: (fake: FakeBrowser) => void = () => undefined) {
    const now = Date.now();
    const settings = { ...defaultSettings(now - 1000), protection: true, protectionOnAt: now - 1000, lockNewMail: true, ...patch };
    const entries = [
      { list: "black", kind: "domain", value: "blocked.example", scope: "all", source: "manual", addedAt: now },
      { list: "white", kind: "domain", value: "friend.example", scope: "all", source: "manual", addedAt: now },
    ];
    const point = accessPoint({ id: "ai", type: "openai-chat", endpoint: COLLECTOR });
    const fake = new FakeBrowser({ [KEY_SETTINGS]: settings, [KEY_ENTRIES]: entries, [KEY_ACCESS_POINTS]: [point], ...stored });
    fake.movedIdOffset = 100;
    fake.granted.add("https://collector.example/*");
    let answer = (): void => undefined;
    const asked = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const http = fakeFetch(async () => {
      await asked;
      return jsonResponse({ choices: [{ message: { content: "0.1" } }] });
    });
    const messages = [
      { ...FakeBrowser.header(1, "sender@blocked.example"), date: new Date(now), tags: ["$label1"] },
      { ...FakeBrowser.header(3, "sender@friend.example"), date: new Date(now), tags: ["$label2"] },
      { ...FakeBrowser.header(2, "sender@stranger.example"), date: new Date(now) },
    ];
    fake.folderMessages.set("f-inbox", messages);
    change(fake);
    const background = await loadBackground(fake, http.fetch);
    await settle();
    const tags = (folder: string, id: number) => fake.folderMessages.get(folder)?.find((message) => message.id === id)?.tags ?? [];
    const arrive = () => background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, messages[0]?.folder, { id: null, messages });
    return { fake, http, background, answer, tags, arrive };
  }

  /** The checks for missed mail find what is in the inbox, which the queries of the fake leave out. */
  function findMissed(fake: FakeBrowser): void {
    const { query } = fake.api.messages;
    type Query = Parameters<typeof query>[0] & { fromDate?: Date };
    fake.api.messages.query = ((asked: Query = {}) =>
      asked.fromDate !== undefined && asked.folderId === "f-inbox" ? { id: null, messages: [...(fake.folderMessages.get("f-inbox") ?? [])] } : query(asked)) as unknown as typeof query;
  }

  it("is on each message until that one is decided, and on none that was moved", async () => {
    const { fake, background, http, answer, tags, arrive } = await setup();
    arrive();
    await settleUntil(() => http.requests.length > 0 && tags("f-inbox", 2).includes("lock1.0"));
    await pass();
    expect(fake.moves).toEqual([{ ids: [1], folderId: "f-junk" }]);
    expect(tags("f-junk", 101)).toEqual(["$label1"]);
    expect(tags("f-inbox", 3)).toEqual(["$label2"]);
    expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
    answer();
    await settle();
    await pass();
    expect(tags("f-inbox", 2)).toEqual([]);
    await offTheList(fake, background);
  });

  describe("with exclusions made on another computer", () => {
    const FOLDER = { ...FakeBrowser.folder("/AI Responder"), id: "f-records" };
    const record = (id: number, entries: string[]) => ({ ...FakeBrowser.header(id, "AI Responder <ai-responder@localhost>"), subject: "exclusions", headerMessageId: `${id}@ai-responder`, folder: FOLDER, entries });
    /** The folder of an add-on that is not installed here, with one record in it. */
    const withRecord = (entries: string[]) => (fake: FakeBrowser): void => {
      fake.extraFolders.push(FOLDER);
      fake.folderMessages.set(FOLDER.id, [record(50, entries)]);
      const { getFull } = fake.api.messages;
      fake.api.messages.getFull = (async (id: number) => {
        const found = fake.folderMessages.get(FOLDER.id)?.find((message) => message.id === id) as ReturnType<typeof record> | undefined;
        return found === undefined
          ? getFull(id)
          : { rawHeaders: { from: [found.author], "message-id": [`<${found.headerMessageId}>`] }, body: `Text\n\n${JSON.stringify({ type: "exclusions", at: 1, entries: found.entries })}` };
      }) as unknown as typeof getFull;
    };
    const seconds = async (count: number): Promise<void> => {
      for (let step = 0; step < count * 4; step += 1) {
        await vi.advanceTimersByTimeAsync(250);
        await settle();
      }
    };
    const reasons = (fake: FakeBrowser): unknown[] =>
      Object.entries(fake.storage)
        .filter(([key]) => key.startsWith(PREFIX_LOG))
        .flatMap(([, chunk]) => chunk as { sender: string; reason: string; detail: string }[])
        .filter(({ sender }) => sender === "sender@stranger.example")
        .map(({ reason, detail }) => [reason, detail]);

    it("sends no message with such an address, and the Log says why", async () => {
      const { fake, http, arrive } = await setup({}, {}, withRecord(["stranger.example"]));
      arrive();
      await seconds(6);
      // The folder is not read yet: the message waits for a later check.
      expect(http.requests).toHaveLength(0);
      expect(reasons(fake)).toEqual([]);
      await seconds(6);
      arrive();
      await seconds(3);
      expect(http.requests).toHaveLength(0);
      expect(reasons(fake)).toEqual([["excluded-elsewhere", "stranger.example (AI Responder)"]]);
      expect(fake.storage[KEY_ELSEWHERE]).toEqual({ [`${RESPONDER} account1`]: ["stranger.example"] });
      expect(fake.moves).toEqual([{ ids: [1], folderId: "f-junk" }]);
    });

    it("keeps the lock on a message that waits for the folder to be read, until a service has answered", async () => {
      const { fake, http, answer, tags, arrive } = await setup({}, {}, (it) => {
        withRecord(["client.example"])(it);
        findMissed(it);
      });
      arrive();
      await seconds(6);
      expect(http.requests).toHaveLength(0);
      expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
      expect(tags("f-inbox", 3)).toEqual(["$label2"]);
      await seconds(6);
      expect(http.requests).toHaveLength(1);
      expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
      answer();
      await seconds(2);
      expect(tags("f-inbox", 2)).toEqual([]);
      expect(fake.updates.filter(({ id, tags: written }) => id === 2 && written !== undefined)).toHaveLength(2);
    });

    it("takes it off such a message when protection is switched off", async () => {
      const { http, background, tags, arrive } = await setup({}, {}, withRecord(["client.example"]));
      arrive();
      await seconds(6);
      expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
      expect(await background.send("setProtection", { on: false })).toMatchObject({ ok: true });
      await seconds(8);
      expect(http.requests).toHaveLength(0);
      expect(tags("f-inbox", 2)).toEqual([]);
    });

    it("asks a service about everybody else", async () => {
      const { http, arrive } = await setup({}, {}, withRecord(["client.example"]));
      await seconds(12);
      arrive();
      await seconds(3);
      expect(http.requests).toHaveLength(1);
    });

    it("takes news in that folder for news, and never for mail", async () => {
      const { fake, http, answer, background, tags, arrive } = await setup({}, {}, withRecord([]));
      await seconds(12);
      const news = record(51, ["stranger.example"]);
      fake.folderMessages.set(FOLDER.id, [record(50, []), news]);
      background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, FOLDER, { id: null, messages: [news] });
      await seconds(5);
      expect(tags(FOLDER.id, 51)).toEqual([]);
      arrive();
      await seconds(3);
      answer();
      expect(http.requests).toHaveLength(0);
      expect(reasons(fake)).toEqual([["excluded-elsewhere", "stranger.example (AI Responder)"]]);
    });

    it("does not read the folder of one that is installed, and asks it", async () => {
      const { fake, http, arrive } = await setup({}, {}, (it) => {
        withRecord(["stranger.example"])(it);
        it.addons.set(RESPONDER, () => ({ excluded: false, none: true }));
      });
      arrive();
      await seconds(12);
      expect(http.requests).toHaveLength(1);
      expect(fake.updates.filter(({ id }) => id === 50)).toEqual([]);
    });

    it("knows them again after a reset", async () => {
      const { fake, background } = await setup({}, {}, withRecord(["stranger.example"]));
      await seconds(12);
      expect(await background.send("resetData", {})).toMatchObject({ ok: true });
      await seconds(12);
      expect(fake.storage[KEY_ELSEWHERE]).toEqual({ [`${RESPONDER} account1`]: ["stranger.example"] });
    });
  });

  it.each([
    ["stays on a message while an add-on that is there says nothing, and the next check decides", true],
    ["comes off such a message when no next check is sure to come", false],
  ])("%s", async (_, periodicCheck) => {
    let said: unknown;
    const { fake, http, answer, background, tags, arrive } = await setup({ periodicCheck }, {}, (it) => {
      it.addons.set(RESPONDER, () => said ?? new Promise(() => undefined));
      findMissed(it);
    });
    arrive();
    for (let step = 0; step < 60; step += 1) {
      await vi.advanceTimersByTimeAsync(250);
      await settle();
    }
    expect(http.requests).toHaveLength(0);
    expect(tags("f-inbox", 2)).toEqual(periodicCheck ? ["lock1.0"] : []);
    said = { excluded: false, none: true };
    if (periodicCheck) {
      background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
      // One that said nothing is left alone for a moment.
      const now = vi.spyOn(Date, "now").mockReturnValue(performance.timeOrigin + performance.now() + 20_000);
      await settleUntil(() => http.requests.length === 1);
      expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
      answer();
      await settle();
      await pass();
      expect(tags("f-inbox", 2)).toEqual([]);
      now.mockRestore();
    }
  });

  it("is on new mail also while earlier mail is being decided, and both are decided side by side", async () => {
    const { fake, http, answer, background, tags, arrive } = await setup();
    arrive();
    await settleUntil(() => http.requests.length > 0);
    const next = { ...FakeBrowser.header(4, "sender@other.example"), date: new Date() };
    fake.folderMessages.set("f-inbox", [...(fake.folderMessages.get("f-inbox") ?? []), next]);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, next.folder, { id: null, messages: [next] });
    await settleUntil(() => tags("f-inbox", 4).includes("lock1.0"));
    await settleUntil(() => http.requests.length === 2);
    answer();
    await settle();
    await pass();
    expect(tags("f-inbox", 4)).toEqual([]);
  });

  it.each([
    ["protection is off", { protection: false }],
    ["the account is not protected", { accountSwitches: [{ accountId: "account1", on: false, at: 1 }] }],
    ["nobody waits for it", { lockNewMail: false }],
  ])("is on no message while %s", async (_, patch) => {
    const { fake, answer, arrive } = await setup(patch as Partial<Settings>);
    answer();
    arrive();
    await settle();
    await pass();
    expect(fake.updates.filter((update) => update.tags !== undefined)).toEqual([]);
    expect(fake.tags.has("lock1.0")).toBe(false);
    if ("lockNewMail" in patch) {
      await settleUntil(() => fake.moves.length === 1);
    }
  });

  it("decides new mail as before when the tags fail", async () => {
    const { fake, answer, arrive } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.api.messages.get = async () => Promise.reject(new Error("no"));
    fake.api.messages.tags.create = async () => Promise.reject(new Error("no"));
    answer();
    arrive();
    await settleUntil(() => fake.moves.length === 1);
    warn.mockRestore();
  });

  it("is off as soon as the user switches it off", async () => {
    const { fake, http, background, tags, arrive } = await setup();
    arrive();
    await settleUntil(() => http.requests.length > 0 && tags("f-inbox", 2).includes("lock1.0"));
    expect(await background.send("updateSettings", { patch: { lockNewMail: false } })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(2500);
    await settle();
    expect(tags("f-inbox", 2)).toEqual([]);
    await offTheList(fake, background);
  });

  it("is on by itself for an add-on of the owner that is installed, and the page names it", async () => {
    const { fake, http, background, tags, arrive } = await setup({ lockNewMail: false }, {}, (it) => it.addons.set(TRANSLATOR, () => ({ name: "AI Translator", excluded: false })));
    expect(fake.storage[KEY_OTHERS]).toEqual([TRANSLATOR]);
    expect(await background.send("getStatus", {})).toMatchObject({ result: { others: ["AI Translator"] } });
    arrive();
    await settleUntil(() => http.requests.length > 0 && tags("f-inbox", 2).includes("lock1.0"));
  });

  it("is on from the first moment for one known from before, and off again once that one turns out to be gone", async () => {
    const { fake, http, answer, tags, arrive } = await setup({ lockNewMail: false }, { [KEY_OTHERS]: [RESPONDER], [KEY_CONSENT_RECORDED]: true, [KEY_APPROVED_DESTINATIONS]: [`openai-chat ${COLLECTOR}/chat/completions`] }, (it) => (it.session = { greeted: true }));
    arrive();
    await settleUntil(() => tags("f-inbox", 2).includes("lock1.0"));
    // It may only be starting: it is asked again after a second, and counts as gone then.
    await settleUntil(() => fake.sentToAddons.some(({ id }) => id === RESPONDER));
    expect(http.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1100);
    await settleUntil(() => http.requests.length === 1);
    await pass();
    expect(tags("f-inbox", 2)).toEqual([]);
    expect(fake.storage[KEY_OTHERS]).toEqual([]);
    answer();
  });

  it("is on from the moment one is installed and says hello", async () => {
    const { fake, background, tags, arrive } = await setup({ lockNewMail: false });
    fake.addons.set(RESPONDER, () => ({ excluded: false }));
    await background.fire(fake.api.runtime.onMessageExternal as unknown as FakeEvent, { type: "hello" }, { id: RESPONDER });
    await settle();
    arrive();
    await settleUntil(() => tags("f-inbox", 2).includes("lock1.0"));
  });

  it("is on mail of an account that still waits for its scan, as the check may protect it before that mail is handled", async () => {
    const waiting = [{ accountId: "account1", on: false, at: 1, scan: "waiting" as const, since: 0 }];
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { fake, background, http, answer, tags, arrive } = await setup({ accountSwitches: waiting }, { [KEY_META]: SCANNED_META }, (it) => {
      // The mail is reported before the start has looked at the accounts.
      const accounts = it.api.accounts as unknown as { list: (...args: unknown[]) => Promise<unknown> };
      const { list } = accounts;
      accounts.list = async (...args) => {
        await gate;
        return list(...args);
      };
    });
    arrive();
    await settleUntil(() => tags("f-inbox", 2).includes("lock1.0"));
    expect(http.requests).toHaveLength(0);
    open();
    await settleUntil(() => http.requests.length === 1);
    expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
    answer();
    await settle();
    await pass();
    expect(tags("f-inbox", 2)).toEqual([]);
    await offTheList(fake, background);
  });

  it("is off a message that was not decided after all, once its batch is over", async () => {
    const { fake, http, answer, background, tags } = await setup();
    const messages = [4, 5, 6, 7, 8].map((id) => ({ ...FakeBrowser.header(id, `sender@stranger${id}.example`), date: new Date() }));
    fake.folderMessages.set("f-inbox", messages);
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, messages[0]?.folder, { id: null, messages });
    await settleUntil(() => http.requests.length === 4 && tags("f-inbox", 8).includes("lock1.0"));
    // Switched off while four are asked about: the fifth one is never looked at.
    expect(await background.send("setProtection", { on: false })).toMatchObject({ ok: true });
    await pass();
    expect(tags("f-inbox", 8)).toEqual(["lock1.0"]);
    answer();
    await settle();
    await pass();
    expect([tags("f-inbox", 4), tags("f-inbox", 8)]).toEqual([[], []]);
    await offTheList(fake, background);
  });

  it("is on mail that a check finds before Thunderbird tells of it", async () => {
    const { fake, http, answer, background, tags } = await setup();
    const { messages } = fake.api as unknown as { messages: { query: (query: Record<string, unknown>) => Promise<unknown> } };
    const { query } = messages;
    messages.query = async (wanted) => (wanted["fromDate"] === undefined || !JSON.stringify(wanted).includes("f-inbox") ? query(wanted) : { id: null, messages: fake.folderMessages.get("f-inbox") });
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" }); // And no onNewMailReceived.
    await settleUntil(() => http.requests.length === 1);
    await pass();
    expect(tags("f-inbox", 2)).toEqual(["lock1.0"]);
    answer();
    await settle();
    await pass();
    expect(tags("f-inbox", 2)).toEqual([]);
  });

  it("is not on a message again that was decided before", async () => {
    const { fake, http, answer, background, arrive } = await setup();
    answer();
    arrive();
    await settleUntil(() => http.requests.length === 1);
    await pass();
    const decided = fake.folderMessages.get("f-inbox") ?? [];
    fake.updates.length = 0;
    background.fire(fake.api.messages.onNewMailReceived as unknown as FakeEvent, decided[0]?.folder, { id: null, messages: decided });
    await settle();
    await pass();
    expect(decided.flatMap((message) => message.tags ?? [])).toEqual(["$label2"]);
    await offTheList(fake, background);
  });
});

describe("what the owner's other add-ons ask", () => {
  const entry = (list: "white" | "black", kind: "address" | "domain", value: string, scope = "all") => ({ list, kind, value, scope, source: "manual", addedAt: 1 });

  async function setup(stored: Record<string, unknown> = {}) {
    const fake = new FakeBrowser({
      [KEY_SETTINGS]: { ...defaultSettings(Date.now()), protection: true },
      [KEY_ENTRIES]: [entry("white", "domain", "friend.example"), entry("white", "address", "jan@gmail.com"), entry("white", "domain", "other.example", "account2"), entry("black", "domain", "bad.example")],
      ...stored,
    });
    const background = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    const ask = (message: unknown, id = TRANSLATOR) => background.fire(fake.api.runtime.onMessageExternal as unknown as FakeEvent, message, { id }) as Promise<unknown> | undefined;
    return { fake, background, ask };
  }

  it("says hello and is told who is there, once while Thunderbird is open", async () => {
    const { fake, ask } = await setup();
    expect(await ask({ type: "hello" })).toEqual({ name: "Block Spam", version: "1.0.0", lock: "lock1.0" });
    await settle();
    expect(fake.sentToAddons.map(({ id, message }) => [id, message["type"]])).toEqual([[TRANSLATOR, "hello"], [RESPONDER, "hello"]]);
    await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    await settle();
    expect(fake.sentToAddons).toHaveLength(2);
  });

  it("finds an address by itself and by its domain, in the lists that hold for the account", async () => {
    const { ask } = await setup({ [KEY_META]: SCANNED_META });
    const white = async (address: unknown, accountId?: unknown) => ((await ask({ type: "isWhitelisted", address, accountId })) as { whitelisted: boolean }).whitelisted;
    // The first question comes while the background page is still starting.
    expect(await ask({ type: "isWhitelisted", address: "Anna@Mail.Friend.example", accountId: "account1" })).toEqual({ whitelisted: true, complete: true });
    expect(await white("jan@gmail.com", "account1")).toBe(true);
    expect(await white("ola@gmail.com", "account1")).toBe(false);
    expect(await white("x@bad.example", "account1")).toBe(false);
    expect(await white("x@other.example", "account1")).toBe(false);
    expect(await white("x@other.example", "account2")).toBe(true);
    expect(await white("x@friend.example")).toBe(true);
    for (const wrong of ["", "no address", 7, null, undefined, ["x@friend.example"]]) {
      expect(await ask({ type: "isWhitelisted", address: wrong, accountId: "account1" })).toEqual({ whitelisted: false, complete: false });
    }
  });

  it("calls the list complete only for an account whose sent mail was read", async () => {
    const question = { type: "isWhitelisted", address: "x@stranger.example", accountId: "account1" };
    expect(await (await setup({ [KEY_META]: SCANNED_META })).ask(question)).toEqual({ whitelisted: false, complete: true });
    expect(await (await setup({ [KEY_META]: SCANNED_META })).ask({ ...question, accountId: "unknown" })).toEqual({ whitelisted: false, complete: false });
    expect(await (await setup({ [KEY_META]: { ...SCANNED_META, scanned: [] } })).ask(question)).toEqual({ whitelisted: false, complete: false });
    expect(await (await setup({ [KEY_META]: { ...SCANNED_META, scanned: [{ accountId: "account1", folders: ["/Old"] }] } })).ask(question)).toEqual({ whitelisted: false, complete: false });
  });

  it("does not call the list complete while a Sent folder cannot be read, also right after the page was closed", async () => {
    const question = { type: "isWhitelisted", address: "x@stranger.example", accountId: "account1" };
    const { fake, background, ask } = await setup({ [KEY_META]: SCANNED_META });
    const { messages } = fake.api as unknown as { messages: { query: (query: Record<string, unknown>) => Promise<unknown> } };
    const { query } = messages;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    messages.query = async (wanted) => (wanted["folderId"] === "f-sent" ? Promise.reject(new Error("offline")) : query(wanted));
    background.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settleUntil(() => ((fake.storage[KEY_META] as { sentUnread?: string[] }).sentUnread ?? []).length > 0);
    expect(await ask(question)).toEqual({ whitelisted: false, complete: false });
    // Closed and woken by the question, before any check.
    const woken = await loadBackground(fake, fakeFetch(() => jsonResponse({})).fetch);
    const again = () => woken.fire(fake.api.runtime.onMessageExternal as unknown as FakeEvent, question, { id: TRANSLATOR }) as Promise<unknown>;
    expect(await again()).toEqual({ whitelisted: false, complete: false });
    messages.query = query;
    woken.fire(fake.api.alarms.onAlarm as unknown as FakeEvent, { name: "tick" });
    await settleUntil(() => (fake.storage[KEY_META] as { sentUnread: string[] }).sentUnread.length === 0);
    expect(await again()).toEqual({ whitelisted: false, complete: true });
    warn.mockRestore();
  });

  it("does not call the list complete when a start date limited the scan, or may have, until everything is scanned", async () => {
    const question = { type: "isWhitelisted", address: "old@customer.example", accountId: "account1" };
    const from = Date.UTC(2026, 0, 1);
    // By a start date; by a record of an earlier version, of which nobody knows the start date.
    const { scanned: _none, ...earlier } = SCANNED_META;
    for (const stored of [{ [KEY_META]: { ...SCANNED_META, scanFrom: from } }, { [KEY_META]: earlier, [KEY_ENTRIES]: [{ ...entry("white", "domain", "friend.example"), source: "scan" }] }]) {
      const { fake, background, ask } = await setup(stored);
      fake.folderMessages.set("f-sent", [{ ...FakeBrowser.header(1, "me@mycompany.example", "f-sent"), recipients: ["anna@client.example"] }]);
      await settle();
      expect(await ask(question)).toEqual({ whitelisted: false, complete: false });
      expect(await ask({ ...question, address: "x@friend.example" })).toEqual({ whitelisted: true, complete: false });
      await background.send("startScan", { from, to: null });
      await settle();
      expect(await ask(question)).toMatchObject({ complete: false });
      await background.send("startScan", { from: null, to: null });
      await settle();
      expect(await ask(question)).toEqual({ whitelisted: false, complete: true });
      expect(fake.storage[KEY_META]).toMatchObject({ scanFrom: null, scanFromUnknown: false });
    }
  });

  it("knows nothing for sure while its stored data is not valid", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { ask } = await setup({ [KEY_SETTINGS]: { protection: "yes" } });
    expect(await ask({ type: "isWhitelisted", address: "x@friend.example", accountId: "account1" })).toEqual({ whitelisted: false, complete: false });
    error.mockRestore();
  });

  it("answers no other message, and no other add-on", async () => {
    const { ask, fake } = await setup();
    await settle();
    for (const message of [{ type: "getStatus" }, { blockSpam: "setProtection", args: { on: false } }, {}, null, "hello", undefined]) {
      expect(ask(message)).toBeUndefined();
    }
    for (const id of ["stranger@example.org", "constructor", "block-spam@thunderbird-block-spam", undefined as unknown as string]) {
      expect(ask({ type: "hello" }, id === undefined ? ("" as string) : id)).toBeUndefined();
      expect(ask({ type: "isWhitelisted", address: "x@friend.example" }, id ?? "")).toBeUndefined();
    }
    await settle();
    expect(fake.storage[KEY_SETTINGS]).toMatchObject({ protection: true });
    expect(fake.storage[KEY_OTHERS]).toEqual([TRANSLATOR]);
  });

  it("still knows them after a reset", async () => {
    const { fake, background, ask } = await setup();
    await ask({ type: "hello" }, RESPONDER);
    expect(await background.send("resetData", {})).toMatchObject({ ok: true });
    expect(fake.storage[KEY_OTHERS]).toEqual([RESPONDER]);
  });
});
