// The background page: a non-persistent event page. Every listener is registered at
// the top level, nothing depends on in-memory state surviving, and every job can
// restart from stored state. It is the only writer of storage.

import { createAi } from "./ai";
import type { Ai } from "./ai";
import { CHATGPT_RESPONSES_URL, settleRefreshes, settleRefreshOf } from "./ai/chatgpt";
import { AccessPointError, clearFailure, isAvailable, onAllSpamHold, onHold, onToolHold, requestOf, sameRequest } from "./core/chain";
import type { RequestFields } from "./core/chain";
import { DIAGNOSTICS } from "./core/diagnostics";
import {
  beginSignIn,
  CALLBACK_PATTERNS,
  CHATGPT_ORIGINS,
  completeSignIn,
  isCallbackUrl,
  ISSUER,
  newHostId,
  restoredSignIn,
  revokeSession,
  SIGN_IN_TIMEOUT_MS,
  signedOut,
  SignInError,
} from "./ai/chatgptAuth";
import type { PendingSignIn } from "./ai/chatgptAuth";
import { BRIDGE_ID } from "./ai/claudeCode";
import { isLoopbackHost, isServicePattern, privateInit, validateEndpoint } from "./ai/http";
import { familyChoice, newestIn, newestKnown, recommendedOf, wantsNewest } from "./ai/newest";
import {
  checkImportedDefinition,
  destinationOf,
  KEY_REQUIRED_TYPES,
  keyFor,
  newAccessPoint,
  normalizeDefinition,
  requiredOrigins,
  routeOf,
  saveProblems,
} from "./ai/presets";
import type { AccessPointDefinition } from "./ai/presets";
import { buildPublicDomains, normalizeAddress, ownDomains, parseSender } from "./core/address";
import { COMMAND_LABELS, COMMANDS, isCommandName } from "./core/commandNames";
import type { CommandName } from "./core/commandNames";
import { errorText } from "./core/decision";
import { applySettingsPatch, manualEntry } from "./core/edit";
import { accountAsksAi, accountProtected, accountProtectedSince, accountWaitsForScan, chosenFolders, coverageOf, folderFactsOf, mayJoin, newScreeningFolders, physicalFolder, recordFolder, refusedFolders, resolveSentFolders, scanResult, screeningFolderPaths, unscannedAccounts, withAccountAi, withAccountSwitch, withoutSentFolder } from "./core/folders";
import type { FolderFacts } from "./core/folders";
import { Engine, stopsBeforeNow } from "./core/engine";
import type { CommandUndo, LogActionUndo, ScanProgress } from "./core/engine";
import { applyImport, buildExport, firstSkipped } from "./core/exportImport";
import { approvedDestinations, KEY_ACCESS_POINTS, KEY_APPROVED_DESTINATIONS, KEY_ATTENTION_NOTIFIED, KEY_CONSENT_BEFORE_PROMPT, KEY_CONSENT_RECORDED, KEY_ENTRIES, KEY_LAST_COMMAND, KEY_LAST_IMPORT, KEY_LOG_META, KEY_META, KEY_OTHERS, KEY_ELSEWHERE, KEY_PENDING_REVOCATIONS, KEY_PENDING_SIGN_IN, KEY_PROTECTION_WISH, KEY_SETTINGS, PREFIX_LOG, PREFIX_PROCESSED_IN, PREFIX_PROCESSED_SENT } from "./core/keys";
import { keyOf, matchSender, sameEntry, writtenAt } from "./core/lists";
import { validateLogEntry } from "./core/log";
import { senderReport } from "./core/senderReport";
import { isLogAction, offersAction } from "./core/logAction";
import { folderKey } from "./core/ports";
import { findProblems, protectionState, remedyFor, scanIsComplete } from "./core/problems";
import type { Remedy, UnreadExclusions } from "./core/problems";
import { isNoWish, NO_WISH, outcomeOfScan, readWish, withoutService } from "./core/protectionWish";
import type { MovingAction, ProtectionWish, ScanRange } from "./core/protectionWish";
import { SerialQueue } from "./core/queue";
import {
  ACCESS_POINT_TYPES,
  asArray,
  asBoolean,
  asFolderRef,
  asNumber,
  asOneOf,
  asRecord,
  asString,
  invalidSettings,
  isSettingName,
  validateEntry,
  ValidationError,
  withDefaults,
} from "./core/settings";
import { AppState, ServicesReplaced } from "./core/state";
import { EFFORTS } from "./core/types";
import type { AccessPoint, AccountSwitch, ChatGptAuth, Entry, FolderRef, MessageInfo, Settings } from "./core/types";
import { BUNDLED_PUBLIC_DOMAINS } from "./data/publicDomains";
import { DATA_COLLECTION } from "./tb/dataCollection";
import { t, tCode, tn, useLanguage } from "./tb/i18n";
import { formatZonedTime } from "./options/format";
import { hold, withKeepAlive } from "./tb/keepAlive";
import { LOCK, LOCK_ALARM, MailLock } from "./tb/lock";
import { collect, messagePages, messagesOfTab, ThunderbirdMail } from "./tb/mail";
import { Elsewhere, readKnown } from "./tb/elsewhere";
import { isOther, nameOf, Others, readOthers } from "./tb/others";
import { commandLines, undoneLines } from "./tb/commandText";
import { noVerdictOutcomeText, problemNames, servicesOutcomeText, wishOutcomeText } from "./tb/stateText";
import type {
  CommandRecord,
  Envelope,
  PageEvent,
  Reply,
  RequestName,
  Requests,
  SettingsTarget,
  Status,
  StoredCommand,
} from "./tb/protocol";
import { BrowserStore } from "./tb/store";

const TICK_ALARM = "tick";
/** Set in the storage of this session: see Engine.another. Its numbers of messages hold as long as Thunderbird runs. */
const COMPARED = "compared";
const TICK_MINUTES = 5;
/** "Score selected messages" sends at most this many messages in one run, also from listed senders. */
const SCORE_SELECTED_LIMIT = 50;

interface App {
  state: AppState;
  engine: Engine;
  ai: Ai;
}

/** `afterScan`: the answer to "scan first" for a new service. True waits for the scan, false uses the service anyway, null was not asked. */
type StoredSignIn = PendingSignIn & { url: string; afterScan?: boolean | null };

const store = new BrowserStore();
const mail = new ThunderbirdMail();
const queue = new SerialQueue();
/** Lets other add-ons wait until Block Spam has decided about a new message. */
const lock = new MailLock();
/** What was excluded with AI Translator or AI Responder on another computer, for the one that is not installed here. */
const elsewhere = new Elsewhere(
  async (known) => {
    await ready; // As below: only after the start.
    if (!resetting) {
      await store.set({ [KEY_ELSEWHERE]: known });
    }
  },
  () => requestTick(),
);
/** AI Translator and AI Responder, of the same owner: new mail is locked for them while one is installed. */
const others = new Others(() => {
  // After the start: it tells the data of version 1.0.5 by the keys there are (see loadConsent).
  void ready.then(() => store.set({ [KEY_OTHERS]: others.ids() })).catch((error: unknown) => console.warn("Block Spam: the other add-ons could not be noted", error));
  void unlockUnwanted();
}, elsewhere);
void lock.takeLeftOver(async () => {
  requestTick();
  await queue.idle();
});
/** Every request goes to an AI service or the ChatGPT sign-in: without Thunderbird's cookies, and asking for English. */
const httpFetch = (url: string, init?: RequestInit): Promise<Response> => fetch(url, privateInit(init));

/** Work of the engine on mail: the folders are looked up anew, and the background is kept awake while it runs. */
function engineJob<T>(run: () => Promise<T>): Promise<T> {
  mail.resetCache();
  return withKeepAlive(run);
}

let app: App | null = null;
/** Set when stored data failed validation: protection stays off and nothing is written. */
let fatal: string | null = null;
/** With invalid stored data: the settings that are all that is wrong, see Status.repair. */
let repair: string[] | null = null;
/** The scan of this session, started by the user or by coverAccounts: its progress, its dates, and whether Cancel was pressed. */
interface RunningScan {
  progress: ScanProgress;
  cancelled: boolean;
  range: { from: number | null; to: number | null };
  /**
   * The accounts with a Sent folder that gave no message to a scan that ran to its end and that no earlier scan read
   * either: Thunderbird may not have loaded it yet, so the account does not count as scanned. Empty until then.
   */
  empty: string[];
  /** Those Sent folders, of the accounts in `empty`. */
  emptyFolders: FolderRef[];
}
let scan: RunningScan | null = null;
/** The job of the scan that runs, so that a reset can wait for its end. */
let scanJob: Promise<void> | null = null;
/** The run of "Test AI on selected messages" while it runs, so that a reset can wait for its end. */
let scoringJob: Promise<unknown> | null = null;
/** Set while a reset runs: no new work starts, and the state that is being deleted writes nothing any more. */
let resetting = false;
/** How many resets began in this session, so that work which began before one keeps nothing of it. */
let resets = 0;

/** How long the confirmation of "Test AI on selected messages" stays valid. */
const SCORE_TOKEN_MS = 2 * 60 * 1000;
/**
 * A service the question before the test names: its id, the fields of its request then (type, address, key, model and effort,
 * see requestOf) and the route that request takes (routeOf).
 */
interface TestDestination {
  id: string;
  name: string;
  request: RequestFields;
  route: string;
}

/**
 * The selections the popup asked the user to confirm for the test: one use each, for exactly these messages. Only the
 * eligible ones (of accounts that asked AI services when the question was asked) may be sent, and only to the services
 * the question named, as they were then: a change since only takes messages and services away.
 */
const scoreTokens = new Map<string, { tabId: number; messages: MessageInfo[]; eligible: number[]; destinations: TestDestination[]; at: number }>();

/**
 * The services a test of selected messages would send the mail to, in the order they are tried: those switched on
 * whose address is valid. A service at a loopback address is on this computer.
 */
function testDestinations(points: readonly AccessPoint[]): TestDestination[] {
  return points.flatMap((point) => {
    const route = point.enabled ? routeOf(point) : null;
    return route === null ? [] : [{ id: point.id, name: point.name, request: requestOf(point), route }];
  });
}

/**
 * Of these services, those the question named that still make the same request (type, address, key, model and effort) along
 * the same route, in the order the question named them, whatever their order is now.
 */
function confirmedDestinations(destinations: readonly TestDestination[], points: readonly AccessPoint[]): AccessPoint[] {
  return destinations.flatMap((item) => {
    const point = points.find((candidate) => candidate.id === item.id);
    return point !== undefined && sameRequest(point, item.request) && routeOf(point) === item.route ? [point] : [];
  });
}

/** A tab id as the pages send it: a whole number. */
function asTabId(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ValidationError("tabId: expected the id of a tab");
  }
  return value;
}

/** A date of the scan: a finite number of milliseconds, or null for no limit. */
function asScanDate(value: unknown, path: string): number | null {
  return value === null ? null : asNumber(value, path);
}

/** The same messages, in any order. */
function sameMessages(a: readonly MessageInfo[], b: readonly MessageInfo[]): boolean {
  const ids = new Set(a.map((message) => message.id));
  return a.length === b.length && ids.size === new Set(b.map((message) => message.id)).size && b.every((message) => ids.has(message.id));
}
/** What waits for the scan, as stored: "switch protection on", AI services to be switched on, and the choice to move mail without a verdict. See core/protectionWish. */
let wish: ProtectionWish = NO_WISH;
let signIn: StoredSignIn | null = null;
let signInError = "";
let releaseSignInHold: (() => void) | null = null;
let signInTimer: ReturnType<typeof setTimeout> | null = null;
/** The destinations the user agreed to in the consent dialog, as stored under KEY_APPROVED_DESTINATIONS. */
let approved = new Set<string>();
/** See KEY_CONSENT_BEFORE_PROMPT and maySendMail. */
let consentBeforePrompt = false;

/** Keeps the marker of consent given before Thunderbird asked, in memory and in storage, when it changes. */
async function setConsentBeforePrompt(value: boolean): Promise<void> {
  if (consentBeforePrompt !== value) {
    consentBeforePrompt = value;
    await store.set({ [KEY_CONSENT_BEFORE_PROMPT]: value });
  }
}

/** Resolves once the settings are known, or cannot be: new mail is locked from then on, before the rest of the start. */
let markLoaded: () => void = () => undefined;
const loaded = new Promise<void>((resolve) => {
  markLoaded = resolve;
});
let ready = start();

/**
 * The settings whose stored value is not valid, when everything else in storage is
 * valid: with those settings at their defaults the data loads. Nothing is written.
 */
async function repairableSettings(raw: Record<string, unknown>): Promise<string[] | null> {
  const names = invalidSettings(raw[KEY_SETTINGS]);
  if (names === null || names.length === 0) {
    return null;
  }
  try {
    const nowhere = { set: async () => undefined, remove: async () => undefined };
    await AppState.load({ ...raw, [KEY_SETTINGS]: withDefaults(raw[KEY_SETTINGS], names, Date.now()) }, nowhere, BUNDLED_PUBLIC_DOMAINS, Date.now());
    return names;
  } catch {
    return null;
  }
}

async function start(): Promise<void> {
  let raw: Record<string, unknown> | null = null;
  try {
    raw = await store.all();
    others.remember(readOthers(raw[KEY_OTHERS]));
    elsewhere.remember(readKnown(raw[KEY_ELSEWHERE]));
    revocations = readRevocations(raw[KEY_PENDING_REVOCATIONS]);
    const state = await AppState.load(raw, store, BUNDLED_PUBLIC_DOMAINS, Date.now());
    // Everything the background writes from here on (the menu, the button, notifications) is in the chosen language.
    await useLanguage(state.settings.language);
    const ai = createAi({
      fetch: httpFetch,
      askClaude: (question) => browser.runtime.sendMessage(BRIDGE_ID, question),
      now: Date.now,
      answerSeconds: () => state.settings.answerSeconds,
      persist: () => state.saveAccessPoints(),
      hasHostPermission: (pattern) => browser.permissions.contains({ origins: [pattern] }),
      maySendMail: () => maySendMail(state),
      destinationApproved: (destination) => approved.has(destination),
      endSession: endRenewedSession,
      signInsKnown: () => signInsHeld,
    });
    const engine = new Engine({
      state,
      mail,
      ai,
      // Asked last before a request goes, as the AI layer asks it before: the route is one the user agreed to.
      routeApproved: (point) => {
        const destination = destinationOf(point);
        return destination === null || approved.has(destination);
      },
      now: Date.now,
      exclusion: (mentioned, accountId) => others.exclusion(mentioned, accountId),
      deciding: (messageIds) => {
        if (locksNewMail()) {
          lock.put(messageIds, true);
        }
      },
      decided: (messageId, moved) => lock.release(messageId, moved),
      postponed: (messageId) => {
        // Without the check every 5 minutes the next one comes only when a record that was waited for is read.
        if (state.settings.periodicCheck || elsewhere.awaited()) {
          lock.postpone(messageId);
        } else {
          lock.release(messageId);
        }
      },
      // The page stays awake for it: an alarm comes after half a minute at the earliest.
      soon: (ms) =>
        void withKeepAlive(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          requestTick();
        }),
      left: (messageId) => lock.leave(messageId),
      compared: {
        load: async () => {
          const { [COMPARED]: stored } = await browser.storage.session.get(COMPARED);
          return Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : [];
        },
        save: (keys) => browser.storage.session.set({ [COMPARED]: keys }),
      },
      warn: (message, error) => console.warn(`Block Spam: ${message}`, error ?? ""),
    });
    app = { state, engine, ai };
    fatal = null;
    repair = null;
    markLoaded();
    await loadConsent(raw, state);
    if (revocations.length > 0) {
      // Sessions that signing out or removing a service ended before Thunderbird stopped, without OpenAI confirming it.
      void withKeepAlive(() => endKeptSessions(() => true)).catch((error: unknown) => console.warn("Block Spam: the sessions to end could not be ended", errorText(error)));
    }
    unscannedProtected = [];
    await loadAutoScanned();
    wish = readWish(raw[KEY_PROTECTION_WISH]);
    if (wish.waiting !== null && state.settings.protection) {
      // Protection was switched on some other way since: there is nothing left to wait for.
      await saveWish({ ...wish, waiting: null });
    }
    if (wish.services !== null) {
      // A service that is gone or was switched on some other way since has nothing left to wait for.
      const ids = wish.services.ids.filter((id) => state.accessPoints.some((point) => point.id === id && !point.enabled));
      if (ids.length !== wish.services.ids.length) {
        await saveWish({ ...wish, services: ids.length === 0 ? null : { ...wish.services, ids } });
      }
    }
    if (wish.noVerdict !== null && state.settings.noVerdictAction === wish.noVerdict.action) {
      // The choice was made some other way since: there is nothing left to wait for.
      await saveWish({ ...wish, noVerdict: null });
    }
    // Before anything else reads it: which accounts complete scans read, and an automatic scan for those that came after.
    await coverAccounts().catch((error: unknown) => console.warn("Block Spam: the scanned accounts could not be checked", error));
    const waitingFor = wish.waiting ?? wish.services ?? wish.noVerdict;
    if (waitingFor !== null && scan?.progress.running !== true) {
      // Thunderbird was closed while the scan ran. The wish is kept, so the scan starts again and what waits follows it.
      beginScan(engine, waitingFor.from, waitingFor.to);
    }
    const pending = raw[KEY_PENDING_SIGN_IN];
    signIn = restoredAttempt(pending, state);
    if (signIn !== null) {
      watchSignIn(signIn);
    } else if (pending !== undefined) {
      // Thunderbird was closed during the sign-in and it timed out since, or what is stored is not a sign-in this add-on started.
      await store.remove([KEY_PENDING_SIGN_IN]);
      await releaseSignInAccess();
    }
  } catch (error) {
    app = null;
    wish = NO_WISH;
    fatal = errorText(error);
    markLoaded();
    repair = raw === null ? null : await repairableSettings(raw);
    console.error("Block Spam: stored data is not valid. Protection is off.", error);
  }
  await setupMenus().catch((error: unknown) => console.error("Block Spam: the context menu could not be created", error));
  requestAttention("badge");
}

function need(): App {
  if (app === null) {
    throw new Error(fatal ?? t("errorNotReady"));
  }
  return app;
}

// ---------------------------------------------------------------------------
// Triggers: startup and the 5 minute alarm run the tick, new mail the fast path; both decide with the same handler.

/** Set by Thunderbird's startup and by an installation or update: the next tick also sweeps the screening folders. */
let sweepOnTick = false;

/**
 * A job on mail: once the background is ready, while no reset runs and `wanted` says so, and
 * only once the coverage of the scan was checked, because an account that came after the scan is not protected before
 * its own scan. The badge and the notification follow it.
 */
function mailJob(run: (engine: Engine) => Promise<void>, wanted: (state: AppState) => boolean = () => true): () => Promise<void> {
  return () =>
    withKeepAlive(async () => {
      await ready;
      if (app === null || resetting || !wanted(app.state)) {
        return;
      }
      mail.resetCache();
      if (!(await coverageChecked())) {
        return;
      }
      await run(app.engine);
      requestAttention("loud");
    });
}

function requestTick(startup = false, periodic = false): void {
  if (startup) {
    sweepOnTick = true;
  }
  // An alarm that was still set when the check every 5 minutes was switched off runs nothing.
  queue.add(
    mailJob(
      async (engine) => {
        // Read when the tick runs, so a tick that was already waiting picks it up too.
        const sweep = sweepOnTick;
        sweepOnTick = false;
        await engine.tick({ sweep });
      },
      (state) => !periodic || state.settings.periodicCheck,
    ),
    "tick",
  );
}

/**
 * The alarm is set exactly while the check every 5 minutes is wanted. While the stored data cannot be read,
 * it is set, as the default says.
 */
async function syncAlarm(): Promise<void> {
  const wanted = app === null || app.state.settings.periodicCheck;
  const existing = await browser.alarms.get(TICK_ALARM);
  if (wanted && existing === undefined) {
    await browser.alarms.create(TICK_ALARM, { periodInMinutes: TICK_MINUTES });
  } else if (!wanted && existing !== undefined) {
    await browser.alarms.clear(TICK_ALARM);
  }
}

browser.runtime.onStartup.addListener(() => requestTick(true));

browser.runtime.onInstalled.addListener((details) => {
  requestTick(true);
  if (details.reason === "install") {
    void browser.runtime.openOptionsPage().catch(() => undefined);
  }
  if (details.reason === "update") {
    // Versions before 2026-11-28 never gave a permission back: what nothing needs goes back once.
    void (async () => {
      await ready;
      if (app !== null) {
        const granted = await browser.permissions.getAll().catch(() => null);
        await releaseHosts(granted?.origins ?? [], app.state.accessPoints);
        await releaseSignInAccess();
      }
    })().catch((error: unknown) => console.warn("Block Spam: permissions could not be given back", error));
  }
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOCK_ALARM) {
    void withKeepAlive(() => lock.look()).catch((error: unknown) => console.warn("Block Spam: the lock of new mail for other add-ons", error));
  }
  if (alarm.name === TICK_ALARM) {
    requestTick(false, true);
    lookElsewhere();
  }
});

browser.messages.onNewMailReceived.addListener((folder, list) => {
  const accountId = folder.accountId;
  if (accountId === undefined) {
    return;
  }
  const owner = recordFolder(folder.path);
  if (owner !== null) {
    // News in the records of another add-on, and no mail.
    void loaded.then(() => Promise.all(others.missing().filter((id) => nameOf(id) === owner).map((id) => elsewhere.look(id, accountId))));
    return;
  }
  const ref: FolderRef = { accountId, path: folder.path };
  // Read now, and not when the mail before them is done: other add-ons wait only a second for the locks.
  const pages: MessageInfo[][] = [];
  const locks: Promise<number[]>[] = [];
  let arrived: () => void = () => undefined;
  let more = new Promise<void>((resolve) => (arrived = resolve));
  const read = (async () => {
    for await (const page of messagePages(list)) {
      pages.push(page);
      locks.push(lockNewMail(ref, page));
      arrived();
    }
  })();
  read.catch(() => undefined); // The job below meets the error, after the pages before it.
  const handled = queue.addBeside(
    mailJob((engine) =>
      engine.handleNewMail(
        ref,
        // Each page as soon as Thunderbird gives it.
        (async function* () {
          const ended = read.then(() => true);
          ended.catch(() => undefined);
          for (let next = 0, last = false; ; ) {
            while (next < pages.length) {
              more = new Promise<void>((resolve) => (arrived = resolve));
              yield pages[next++] ?? [];
            }
            if (last) {
              return;
            }
            last = await Promise.race([ended, more.then(() => false)]);
          }
        })(),
      ),
    ),
  );
  // A message that was left alone after all (protection was switched off, it arrived long ago) loses its lock here.
  void handled
    .then(() => read)
    .catch(() => undefined)
    .then(() => Promise.all(locks))
    .then((ids) => ids.flat().forEach((id) => app?.engine.decides(id) !== true && lock.leave(id)));
});

/** Whether new mail is locked until it is decided: for an add-on of the owner that is installed, or because the user wants it for others. */
function locksNewMail(): boolean {
  return app !== null && !resetting && (app.state.settings.lockNewMail || others.ids().length > 0);
}

/** Takes every lock off when nobody is left to wait for it. */
async function unlockUnwanted(): Promise<void> {
  await loaded;
  if (!locksNewMail()) {
    await lock.stop();
  }
}

/**
 * Locks a page of new mail at once, and takes the lock off the messages again that Block Spam does not decide about:
 * whether one was decided before takes longer to tell. Returns the ids of those that keep it.
 */
async function lockNewMail(folder: FolderRef, page: readonly MessageInfo[]): Promise<number[]> {
  try {
    await loaded;
    if (app === null || !locksNewMail() || !(await app.engine.mayHandle(folder))) {
      return [];
    }
    lock.put(page.map((message) => message.id));
    const ids = new Set(await app.engine.willDecide(page));
    page.filter((message) => !ids.has(message.id)).forEach((message) => lock.release(message.id));
    return [...ids];
  } catch (error) {
    console.warn("Block Spam: new mail could not be locked for other add-ons", error);
    return page.map((message) => message.id);
  }
}

// ---------------------------------------------------------------------------
// AI Translator and AI Responder: what the three add-ons tell each other stands in docs/together.md.

/** Set in the storage of this session once the others were greeted: the background page starts many times in it. */
const GREETED = "greeted";
void (async () => {
  await loaded;
  if ((await browser.storage.session.get(GREETED))[GREETED] !== true) {
    await browser.storage.session.set({ [GREETED]: true });
    await withKeepAlive(() => others.greet());
    lookElsewhere();
  }
})().catch((error: unknown) => console.warn("Block Spam: the other add-ons could not be greeted", error));

/** The exclusions of an add-on that is not installed here that cannot be read, see Elsewhere. */
async function exclusionsUnread(): Promise<UnreadExclusions[]> {
  const missing = others.missing();
  return (await elsewhere.notRead()).filter(({ id }) => missing.includes(id)).map(({ by, accountId }) => ({ by, accountId }));
}

/** Looks for exclusions that were made on another computer meanwhile. No mail waits for it. */
function lookElsewhere(): void {
  void loaded.then(() => elsewhere.lookAll(others.missing())).catch((error: unknown) => console.warn("Block Spam: exclusions made on another computer could not be read", error));
}

browser.runtime.onMessageExternal.addListener((message, sender) => {
  if (!isOther(sender.id)) {
    return undefined;
  }
  others.heard(sender.id);
  const { type, address, accountId } = typeof message === "object" && message !== null ? (message as Record<string, unknown>) : {};
  switch (type) {
    case "hello":
      return Promise.resolve({ name: "Block Spam", version: browser.runtime.getManifest().version, lock: LOCK });
    case "isWhitelisted":
      return withKeepAlive(() => isWhitelisted(address, accountId));
    default:
      return undefined;
  }
});

/**
 * Whether an address is on the white list, by itself or by its domain, in the lists that hold for this account, or for
 * any account when none is named. `complete`: every Sent folder of the account was read by a scan without a start date
 * and is still read, so that somebody who is not on the list is a stranger. Mail that is sent is always learned from.
 */
async function isWhitelisted(address: unknown, accountId: unknown): Promise<{ whitelisted: boolean; complete: boolean }> {
  await ready;
  const sender = typeof address === "string" ? parseSender(address) : null;
  if (app === null || resetting || sender === null) {
    return { whitelisted: false, complete: false };
  }
  const { state, engine } = app;
  const { accountIds, sent, noSent } = await sentFacts(state);
  const asked = typeof accountId === "string" ? [accountId] : accountIds;
  const unread = [...unscannedAccounts(accountIds, sent, state.scanned ?? []), ...noSent];
  // Whoever was written to only before the start date is not on the list, and no stranger either.
  const whole = state.scanFrom === null && !state.scanFromUnknown;
  return {
    whitelisted: asked.some((id) => matchSender(state.entries, sender, id)?.list === "white"),
    complete: whole && asked.length > 0 && asked.every((id) => accountIds.includes(id) && !unread.includes(id) && engine.readsSent(id)),
  };
}

// After the start: the setting is known only then. A start that follows a repair of stored data sets it again.
void ready.then(syncAlarm).catch((error) => console.error("Block Spam: the alarm could not be set", error));

// ---------------------------------------------------------------------------
// Problems that change what happens to mail are visible without opening anything: a
// badge on the toolbar button while protection is on and something is wrong, and one
// desktop notification when an AI service first needs the user.

const BADGE_COLOR = "#f5c542";
const BADGE_TEXT_COLOR = "#15141a";
const ATTENTION_NOTIFICATION = "attention:";

/**
 * - badge: only the badge is brought in line, when the background page starts.
 * - silent: after a request of a page. A service that needs attention now is one the
 *   user is looking at already: it is remembered as announced without a notification.
 * - loud: after background work (a tick, new mail). A service that needs attention for
 *   the first time is announced.
 */
type AttentionMode = "badge" | "silent" | "loud";
const ATTENTION_ORDER: readonly AttentionMode[] = ["badge", "silent", "loud"];

let attentionWanted: AttentionMode | null = null;
let attentionRunning = false;

/** Brings the badge in line with the problems, after anything that can change them. */
function requestAttention(mode: AttentionMode): void {
  if (attentionWanted === null || ATTENTION_ORDER.indexOf(mode) > ATTENTION_ORDER.indexOf(attentionWanted)) {
    attentionWanted = mode;
  }
  if (attentionRunning) {
    return;
  }
  attentionRunning = true;
  void (async () => {
    try {
      while (attentionWanted !== null) {
        const wanted = attentionWanted;
        attentionWanted = null;
        await updateAttention(wanted);
      }
    } catch (error) {
      console.warn("Block Spam: the toolbar button could not be updated", error);
    } finally {
      attentionRunning = false;
    }
  })();
}

/** The toolbar button: a badge while something is wrong, and the state of protection as its tooltip. */
async function showButton(badge: boolean, title: string): Promise<void> {
  await browser.action.setBadgeText({ text: badge ? "!" : "" });
  if (badge) {
    await browser.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
    await browser.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR });
  }
  await browser.action.setTitle({ title });
}

async function hostGranted(point: AccessPoint): Promise<boolean> {
  const origins = requiredOrigins(point) ?? [];
  const destination = destinationOf(point);
  if (destination !== null && !approved.has(destination)) {
    // Not agreed to for this port or path: the remedy is the same as for a host that is not allowed.
    return false;
  }
  try {
    return origins.length === 0 || (await browser.permissions.contains({ origins }));
  } catch {
    return true;
  }
}

/** The real folders of the accounts of which a setting names a folder, to tell one that is gone. An account whose folders cannot be read is left out. */
async function foldersNamed(settings: AppState["settings"]): Promise<Map<string, { path: string }[]>> {
  const named = new Set([...settings.monitoredFoldersAdded, ...settings.screeningFolders, ...settings.sentFoldersAdded].map((folder) => folder.accountId));
  const found = new Map<string, { path: string }[]>();
  for (const accountId of named) {
    const folders = await browser.folders.query({ accountId }).catch(() => null);
    if (folders !== null) {
      found.set(accountId, folders.filter(physicalFolder).map(({ path }) => ({ path })));
    }
  }
  return found;
}

async function updateAttention(mode: AttentionMode): Promise<void> {
  if (app === null) {
    await showButton(fatal !== null, tCode("tooltip", fatal === null ? "off" : "invalid"));
    return;
  }
  const { state } = app;
  const settings = state.settings;
  // The folders matter only for the problems, which count only while protection is on.
  const [accounts, inboxes, junk] = await Promise.all([mail.accounts(), settings.protection ? mail.specialFolders("inbox") : [], settings.protection ? mail.specialFolders("junk") : []]);
  const needing = state.accessPoints.filter((point) => point.enabled && point.needsAttention);
  const refused = new Set<string>();
  for (const point of needing) {
    if (!(await hostGranted(point))) {
      refused.add(point.id);
    }
  }
  const folders = settings.protection ? await foldersNamed(settings) : new Map<string, { path: string }[]>();
  // Problems change what happens to mail only while protection is on. Until then the settings page shows them, and the button stays quiet.
  const problems = settings.protection
    ? findProblems({
        settings,
        accessPoints: state.accessPoints,
        accounts: accounts.map((account) => ({
          id: account.id,
          inboxes: inboxes.filter((folder) => folder.accountId === account.id),
          hasJunk: junk.some((folder) => folder.accountId === account.id),
          folders: folders.get(account.id) ?? null,
        })),
        scanNeeded: !scanCovers(state),
        hostGranted: (point) => !refused.has(point.id),
        now: Date.now(),
        scoringPausedUntil: state.ceiling.pausedUntil(Date.now()),
        scoringLimit: state.ceiling.pause(Date.now())?.limit ?? null,
        unresolvedForwards: state.unresolvedForwards(Date.now()),
        consentCarried: await consentCarried(state),
        unreadFolders: state.unreadFolders,
        exclusionsUnread: await exclusionsUnread(),
      })
    : [];
  const shown = protectionState({
    invalid: false,
    accounts: accounts.length,
    protection: settings.protection,
    observation: settings.observation,
    problems: problems.length,
    waiting: wish.waiting !== null,
  });
  await showButton(
    shown === "problems",
    shown === "problems" ? tn(settings.observation ? "badgeProblemsObserving" : "badgeProblems", problems.length, problemNames(problems, state.accessPoints)) : tCode("tooltip", shown),
  );
  if (mode === "badge") {
    return;
  }
  const loud = mode === "loud";

  // One notification per cause, not repeated until the service has worked again.
  const stored = (await browser.storage.local.get(KEY_ATTENTION_NOTIFIED))[KEY_ATTENTION_NOTIFIED];
  const notified = new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  let changed = false;
  for (const id of [...notified]) {
    if (!needing.some((point) => point.id === id)) {
      notified.delete(id);
      changed = true;
    }
  }
  /** The services that need attention for the first time, by what to do about them: one remedy is one notification. */
  const fresh = new Map<Remedy, AccessPoint[]>();
  for (const point of needing) {
    if (notified.has(point.id) || (loud && !settings.protection)) {
      continue;
    }
    notified.add(point.id);
    changed = true;
    const remedy = remedyFor(point, !refused.has(point.id));
    fresh.set(remedy, [...(fresh.get(remedy) ?? []), point]);
  }
  if (loud) {
    for (const [remedy, points] of fresh) {
      const [only] = points;
      const message =
        points.length === 1 && only !== undefined
          ? `${t("warnNeedsAttention", only.name)} ${tCode("remedy", remedy)}`
          : `${t("warnNeedsAttentionMany", points.map((point) => point.name).join(", "))} ${tCode("remedyMany", remedy)}`;
      await notify(`${ATTENTION_NOTIFICATION}${points.map((point) => point.id).join(",")}`, message);
    }
  }
  if (changed) {
    await store.set({ [KEY_ATTENTION_NOTIFIED]: [...notified] });
  }
}

/** A settings page that is already open shows the target at once. One that is about to open asks with takeSettingsTarget. */
function handToSettings(target: SettingsTarget): void {
  settingsTarget = { target, at: Date.now() };
  const event: PageEvent = { blockSpamEvent: "show", target };
  void browser.runtime.sendMessage(event).catch(() => undefined);
}

/** Brings the settings page to the front, or opens it, showing what the target names. */
async function openSettingsAt(target: SettingsTarget): Promise<void> {
  handToSettings(target);
  const address = browser.runtime.getURL("options/options.html");
  const open = (await browser.tabs.query({})).find((tab) => tab.url?.startsWith(address) === true);
  if (open?.id === undefined) {
    await browser.runtime.openOptionsPage();
    return;
  }
  // Opening the page again would load it anew, and text typed into it would be lost.
  await browser.tabs.update(open.id, { active: true });
  if (open.windowId !== undefined) {
    await browser.windows.update(open.windowId, { focused: true });
  }
}

// A click on the notification about a service leads to the warning with its fix, one about protection to its switch,
// and one about accounts that joined the AI services to the notice with the way to their setting.
browser.notifications.onClicked.addListener((id) => {
  if (id.startsWith(ATTENTION_NOTIFICATION) || id === WISH_NOTIFICATION || id === JOINED_NOTIFICATION) {
    void openSettingsAt({ pane: "overview", logKey: null }).catch((error: unknown) => console.warn("Block Spam: the settings could not be opened", error));
  }
});

// ---------------------------------------------------------------------------
// The scan of the sent mail, and what waits for it: protection, services and the choice for mail without a verdict.

const WISH_NOTIFICATION = "protection-after-scan";
const JOINED_NOTIFICATION = "joined-ai";

/**
 * Accounts that waited for the scan of their own sent mail and are protected now, after that scan or by "Protect
 * without the scan". While protection is on, an AI service is switched on and the account asks AI services, its mail
 * from unknown senders goes to them from now on: that is said once per account, with a desktop notification (unless
 * the settings page is in front) and a notice on the Overview until it is dismissed. The caller names only accounts
 * whose mail did not go to the services before: not one protected again after an update, nor one whose new Sent
 * folder was read. Those of `listsOnly`, which joined with AI services off because the user does not ask them about
 * accounts added later (see joinedSwitches), are announced as protected with the lists only, with the way to ask them.
 */
async function announceJoined(state: AppState, accountIds: readonly string[], listsOnly: readonly string[] = []): Promise<void> {
  if (accountIds.length === 0 || !state.settings.protection || !state.accessPoints.some((point) => point.enabled)) {
    return;
  }
  const asking = accountIds.filter((accountId) => accountProtected(state.settings, accountId) && accountAsksAi(state.settings, accountId));
  const local = accountIds.filter((accountId) => listsOnly.includes(accountId) && accountProtected(state.settings, accountId) && !accountAsksAi(state.settings, accountId));
  const fresh = asking.length + local.length === 0 ? [] : await state.announceJoined([...asking, ...local]);
  if (fresh.length === 0 || (await settingsInFront())) {
    return;
  }
  const accounts = await mail.accounts();
  const names = (ids: readonly string[]): string[] => ids.map((accountId) => accounts.find((account) => account.id === accountId)?.name ?? accountId);
  const sending = names(fresh.filter((accountId) => asking.includes(accountId)));
  const kept = names(fresh.filter((accountId) => local.includes(accountId)));
  const lines = [
    ...(sending.length === 0 ? [] : [tn("joinedAi", sending.length, sending.join(", "), t("accountAskAi"), t("catIncoming"))]),
    ...(kept.length === 0 ? [] : [tn("joinedListsOnly", kept.length, kept.join(", "), t("accountAskAi"), t("catIncoming"))]),
  ];
  await notify(JOINED_NOTIFICATION, lines.join(" "));
}

/**
 * The switches with AI services off for the accounts that join now (see announceJoined), while the user does not ask
 * AI services about the mail of accounts added later (Settings.newAccountsAi): they are protected with the lists only.
 * `listsOnly` names those that asked AI services until now and were switched so.
 */
function joinedSwitches(state: AppState, switches: AccountSwitch[], joined: readonly string[]): { switches: AccountSwitch[]; listsOnly: string[] } {
  if (state.settings.newAccountsAi) {
    return { switches, listsOnly: [] };
  }
  let next = switches;
  const listsOnly: string[] = [];
  for (const accountId of joined) {
    if (accountAsksAi({ accountSwitches: next }, accountId)) {
      next = withAccountAi(next, accountId, false);
      listsOnly.push(accountId);
    }
  }
  return { switches: next, listsOnly };
}

/**
 * True for an account whose mail could never go to AI services before (see AppState.couldSend): one that waited for
 * its scan since it came, also after a scan that read only some of its Sent folders. One protected again after an
 * update waits with its earlier moment (`since`), and the caller leaves it out.
 */
function neverSent(state: AppState, accountId: string): boolean {
  return !state.couldSend.includes(accountId);
}

async function switchProtection(state: AppState, on: boolean): Promise<void> {
  state.settings.protection = on;
  if (on) {
    // The moment protection really goes on is the one that counts: mail that arrived before it is never touched.
    state.settings.protectionOnAt = Date.now();
  }
  await state.saveSettings();
  if (on) {
    requestTick();
  } else {
    lock.stopWaiting();
  }
}

/** The service waits no more, and is no part of what the wait came to. Stored only when the wish named it. */
async function settleServiceWish(id: string): Promise<void> {
  if (wish.services?.ids.includes(id) === true || wish.servicesOutcome?.ids.includes(id) === true) {
    await saveWish({ ...wish, services: withoutService(wish.services, id), servicesOutcome: withoutService(wish.servicesOutcome, id) });
  }
}

async function saveWish(next: ProtectionWish): Promise<void> {
  wish = next;
  if (isNoWish(next)) {
    await store.remove([KEY_PROTECTION_WISH]);
  } else {
    await store.set({ [KEY_PROTECTION_WISH]: next });
  }
}

/** True while the settings page is the tab in front: what it shows needs no notification. */
async function settingsInFront(): Promise<boolean> {
  const address = browser.runtime.getURL("options/options.html");
  const tabs = await browser.tabs.query({ active: true }).catch(() => []);
  return tabs.some((tab) => tab.active === true && tab.url?.startsWith(address) === true);
}

/**
 * True while people the user writes to still count as unknown senders: no scan of the sent mail has run to its end,
 * or a scan is still running. Contacts learned in other ways (a message sent, the Sent folders watched, a trust by
 * hand) never stand in for the scan.
 */
function scanStillNeeded(state: AppState): boolean {
  return scan?.progress.running === true || !scanCovers(state);
}

/**
 * True when complete scans read the sent mail of every protected account: no scan ever ran to its end, or an account
 * is protected whose sent mail no scan read (the user chose so), is false. An account that waits for its scan is not
 * protected, so it does not count.
 */
function scanCovers(state: AppState): boolean {
  // Null: an installation from before the record, which counts as scanned until a complete scan replaces it.
  return (state.scanned === null || state.scanned.length > 0) && unscannedProtected.length === 0;
}

/** The protected accounts whose sent mail no complete scan read, as found by coverAccounts. */
let unscannedProtected: string[] = [];
/**
 * What an automatic scan was started for, or gave nothing, since Thunderbird started, by scanKeys: a scan that failed or
 * was cancelled is not repeated by itself. In the storage of the session, because the background page starts many times
 * in it; the next start of Thunderbird tries once more.
 */
const autoScanned = new Set<string>();
const AUTO_SCANNED = "autoScanned";
/**
 * Those of them that gave nothing. Thunderbird may load such a Sent folder only later, so one that holds a message by
 * the next check is scanned then (see retryLoaded).
 */
const gaveNothing = new Set<string>();
const GAVE_NOTHING = "gaveNothing";

async function loadAutoScanned(): Promise<void> {
  for (const [name, keys] of [[AUTO_SCANNED, autoScanned], [GAVE_NOTHING, gaveNothing]] as const) {
    keys.clear();
    const { [name]: stored } = await browser.storage.session.get(name).catch((): Record<string, unknown> => ({}));
    (Array.isArray(stored) ? stored : []).forEach((key) => typeof key === "string" && keys.add(key));
  }
}

async function noteAutoScanned(keys: readonly string[]): Promise<void> {
  keys.forEach((key) => autoScanned.add(key));
  await browser.storage.session.set({ [AUTO_SCANNED]: [...autoScanned], [GAVE_NOTHING]: [...gaveNothing] }).catch((error: unknown) => console.warn("Block Spam: the automatic scans could not be noted", error));
}

/** The Sent folders of an account that complete scans read. */
const foldersRead = (state: AppState, accountId: string): readonly string[] => (state.scanned ?? []).find((item) => item.accountId === accountId)?.folders ?? [];

/** What a scan of a waiting account is for: each Sent folder of it that no scan read, so that one that comes later is scanned too, or the account while Thunderbird knows no Sent folder of it. */
function scanKeys(state: AppState, accountId: string, sent: readonly FolderRef[]): string[] {
  const read = foldersRead(state, accountId);
  const unread = sent.filter((folder) => folder.accountId === accountId && !read.includes(folder.path));
  return unread.length === 0 ? [accountId] : unread.map(folderKey);
}

/** Account types that can have no Inbox of their own: local folders, POP accounts that share one, feeds and newsgroups. */
const TYPES_WITHOUT_INBOX = ["none", "pop3", "rss", "nntp"];

/**
 * The accounts there are, the Sent folders a scan reads now, and the accounts with an Inbox and no Sent folder, of
 * which a scan reads nothing (see withoutSentFolder). An Inbox that Thunderbird does not give now (an account just
 * added, or a moment without its folders) is no sign that there is none: an account of a mail server counts with them,
 * and so does one that waits already because it has no Sent folder.
 */
async function sentFacts(state: AppState): Promise<{ accountIds: string[]; sent: FolderRef[]; noSent: string[] }> {
  const [accounts, sentDefaults, inboxes] = await Promise.all([browser.accounts.list(false), mail.specialFolders("sent"), mail.specialFolders("inbox")]);
  const accountIds = accounts.map((account) => account.id);
  const sent = resolveSentFolders(sentDefaults, state.settings);
  const waitsWithoutSent = (accountId: string): boolean =>
    accountWaitsForScan(state.settings, accountId) && (state.scanned ?? []).some((item) => item.accountId === accountId && item.folders.length === 0);
  const inboxHidden = accounts.filter(({ id, type }) => !inboxes.some((folder) => folder.accountId === id) && (!TYPES_WITHOUT_INBOX.includes(type) || waitsWithoutSent(id)));
  // Only which accounts have an Inbox is read from the last list.
  return { accountIds, sent, noSent: withoutSentFolder(accountIds, sent, [...inboxes, ...inboxHidden.map(({ id }) => ({ accountId: id, path: "" }))]) };
}

/**
 * Brings the protection of every account in line with what complete scans read. Runs before mail is handled.
 * - An installation from before the record took a scan as complete from the entries it wrote, and so does this
 *   version: the accounts and Sent folders there are at its first start count as read, so that an update neither stops
 *   protecting an account nor scans again by itself. An account that an earlier start of this version left waiting for
 *   such a scan is protected again from the moment it was before.
 * - After a complete scan, an account, or a Sent folder of it, that no scan read is not protected yet: it waits for a
 *   scan, which starts by itself, so that none of its mail goes to an AI service before. A failed or cancelled one
 *   leaves it waiting, with the warning; the user can still protect it without the scan.
 * Before the first complete scan nothing changes here: setup step 1 and the "scan first" questions ask.
 */
async function coverAccounts(): Promise<void> {
  if (app === null) {
    return;
  }
  const { state, engine } = app;
  const { accountIds, sent, noSent } = await sentFacts(state);
  if (app?.state !== state) {
    return;
  }
  if (state.scanned === null) {
    // Taken over from an earlier version, which took its scan as complete: it reads what there is now. Without an
    // account, as before, such an installation counts as not scanned.
    await state.setScanned(coverageOf(accountIds, sent));
  }
  await noteAccounts(state, accountIds);
  // An account with an Inbox and no Sent folder waits like one whose Sent folder gave nothing, until a Sent folder of it
  // is chosen and read, or the user protects it without the scan. A complete scan of the others recorded it without a
  // folder, which ends no wait, and neither does an Inbox that Thunderbird does not give for a moment (see sentFacts).
  const unread = unscannedAccounts(accountIds, sent, state.scanned ?? []);
  const unscanned = [...unread, ...noSent.filter((accountId) => !unread.includes(accountId) && accountWaitsForScan(state.settings, accountId) && foldersRead(state, accountId).length === 0)];
  /** One without a Sent folder that the user protects, without the scan or by switching it on: nothing a scan could read is missing. */
  const chosenWithoutSent = (accountId: string): boolean =>
    noSent.includes(accountId) && accountProtected(state.settings, accountId) && (accountProtectedSince(state.settings, accountId) > 0 || state.settings.accountSwitches.some((item) => item.accountId === accountId && item.scan === "skipped"));
  if ((state.scanned ?? []).length > 0) {
    const now = Date.now();
    let switches = state.settings.accountSwitches;
    for (const accountId of unscanned) {
      const item = switches.find((candidate) => candidate.accountId === accountId);
      if (accountProtected(state.settings, accountId) && item?.scan !== "skipped" && !chosenWithoutSent(accountId)) {
        switches = withAccountSwitch(switches, accountId, false, now, "waiting");
      }
    }
    // An account that waited and is covered now (the Sent folder that was not read is gone) is protected from now on,
    // and announced when its mail could not go to AI services before (see announceJoined).
    const joined: string[] = [];
    for (const item of switches) {
      if (item.scan === "waiting" && !item.on && !unscanned.includes(item.accountId)) {
        if (item.since === undefined && neverSent(state, item.accountId)) {
          joined.push(item.accountId);
        }
        switches = withAccountSwitch(switches, item.accountId, true, item.since ?? now);
        state.whiteAdded = true; // The sweep left its screening folder out while it waited.
      }
    }
    const kept = joinedSwitches(state, switches, joined);
    switches = kept.switches;
    if (switches !== state.settings.accountSwitches) {
      state.settings = { ...state.settings, accountSwitches: switches };
      await state.saveSettings();
      await announceJoined(state, joined, kept.listsOnly).catch((error: unknown) => console.warn("Block Spam: the accounts that joined could not be announced", error));
    }
    // Every account protected now can send from now on: covered by a scan, or protected by the user without it.
    await state.recordCouldSend(accountIds.filter((accountId) => accountProtected(state.settings, accountId)));
  }
  unscannedProtected = unscanned.filter((accountId) => accountProtected(state.settings, accountId) && !chosenWithoutSent(accountId));
  await retryLoaded(sent.filter((folder) => accountWaitsForScan(state.settings, folder.accountId)));
  // A scan reads nothing of an account without a Sent folder: none is started for it. Of the others it reads only what no
  // scan read and none was started for yet.
  const untried = accountIds
    .filter((accountId) => accountWaitsForScan(state.settings, accountId) && !noSent.includes(accountId))
    .map((accountId) => ({ accountId, keys: scanKeys(state, accountId, sent).filter((key) => !autoScanned.has(key)) }))
    .filter(({ keys }) => keys.length > 0);
  if (untried.length > 0 && scan?.progress.running !== true) {
    const keys = untried.flatMap((item) => item.keys);
    const noted = noteAutoScanned(keys);
    // From the start date of the last complete scan: the user's choice of how far back the contacts go. Without a
    // complete scan everything is read: nothing is known of the other accounts either.
    const only = (state.scanned ?? []).length === 0 ? null : { accountIds: untried.map((item) => item.accountId), folders: sent.filter((folder) => keys.includes(folderKey(folder))) };
    beginScan(engine, state.scanFrom, null, only);
    await noted;
  }
}

/** Lets the automatic scan take up a Sent folder again that gave it nothing and that Thunderbird has loaded since. */
async function retryLoaded(folders: readonly FolderRef[]): Promise<void> {
  for (const folder of folders) {
    const key = folderKey(folder);
    if (gaveNothing.has(key) && (await holdsAnyMessage(folder))) {
      gaveNothing.delete(key);
      autoScanned.delete(key);
    }
  }
}

/**
 * Before the first complete scan an account is protected as soon as it comes, without a wait that ends with
 * joinedSwitches: while the user does not ask AI services about accounts added later, they are switched off for it here.
 */
async function noteAccounts(state: AppState, accountIds: readonly string[]): Promise<void> {
  const known = state.knownAccounts ?? accountIds;
  const added = accountIds.filter((accountId) => !known.includes(accountId));
  if (added.length > 0 && (state.scanned ?? []).length === 0) {
    const { switches, listsOnly } = joinedSwitches(state, state.settings.accountSwitches, added);
    if (listsOnly.length > 0) {
      state.settings = { ...state.settings, accountSwitches: switches };
      await state.saveSettings();
      await announceJoined(state, listsOnly, listsOnly).catch((error: unknown) => console.warn("Block Spam: the accounts that joined could not be announced", error));
    }
  }
  await state.noteAccounts(accountIds);
}

let covering: Promise<unknown> | null = null;

/**
 * Runs coverAccounts before mail is handled. False when it failed: then no account can be shown to be covered (an
 * account or a Sent folder may have come since), so the job handles no mail and leaves it for the next check, which
 * checks again first. The failure is in the console.
 */
async function coverageChecked(): Promise<boolean> {
  try {
    // One look for all the accounts whose mail comes at the same time.
    covering ??= coverAccounts().finally(() => (covering = null));
    await covering;
    return true;
  } catch (error) {
    console.warn("Block Spam: the scanned accounts could not be checked, so mail waits for the next check", error);
    return false;
  }
}

/**
 * After a scan that read `read` to its end: the record takes it, and the accounts that waited for it are protected
 * from now on (mail that arrived before is never touched, as when protection goes on), when every Sent folder of them
 * is read (`whole`). One of `noSent`, of which it read nothing, waits from now on, until a Sent folder of it is chosen
 * and read or the user protects it. What is protected already stays so: an account an earlier scan recorded, one the
 * user switched on, and, at the first complete scan, all of them while protection is on.
 */
async function afterCompleteScan(state: AppState, read: ReturnType<typeof coverageOf>, from: number | null, whole: readonly string[], anew: boolean, noSent: readonly string[]): Promise<void> {
  const now = Date.now();
  let switches = state.settings.accountSwitches;
  const before = state.scanned ?? [];
  for (const { accountId } of read) {
    const untouched = accountProtected(state.settings, accountId) && accountProtectedSince(state.settings, accountId) === 0;
    if (noSent.includes(accountId) && untouched && !before.some((item) => item.accountId === accountId) && (before.length > 0 || !state.settings.protection)) {
      switches = withAccountSwitch(switches, accountId, false, now, "waiting");
    }
  }
  if (switches !== state.settings.accountSwitches) {
    // Before the record: with it alone the account would count as read.
    state.settings = { ...state.settings, accountSwitches: switches };
    await state.saveSettings();
  }
  if (read.length > 0) {
    await state.recordScan(read, from, anew);
  }
  switches = state.settings.accountSwitches;
  const joined: string[] = [];
  for (const item of read.filter((candidate) => whole.includes(candidate.accountId))) {
    const current = switches.find((candidate) => candidate.accountId === item.accountId);
    if (current?.scan === "waiting" && !current.on) {
      // An account whose mail could not go to AI services before joins them, and is announced (see announceJoined),
      // also when an earlier scan read some of its Sent folders.
      if (current.since === undefined && neverSent(state, item.accountId)) {
        joined.push(item.accountId);
      }
      // After an update it is protected again from the moment it was before: mail that arrived meanwhile is handled now.
      switches = withAccountSwitch(switches, item.accountId, true, current.since ?? now);
    } else if (current?.scan === "skipped") {
      // Read now: it is protected like any other account.
      switches = withAccountSwitch(switches, item.accountId, current.on, current.at);
    }
  }
  const kept = joinedSwitches(state, switches, joined);
  switches = kept.switches;
  if (switches !== state.settings.accountSwitches) {
    state.settings = { ...state.settings, accountSwitches: switches };
    await state.saveSettings();
    // Mail that arrived while an account waited is handled now, not only at the next check, also the newest messages
    // of its folders that a start of Thunderbird during the scan would have looked at.
    requestTick(true);
    await announceJoined(state, joined, kept.listsOnly).catch((error: unknown) => console.warn("Block Spam: the accounts that joined could not be announced", error));
  }
  await coverAccounts();
}

/** The dates of the running scan, for a wish that joins it. */
function runningRange(): { from: number | null; to: number | null } | null {
  return scan?.progress.running === true ? scan.range : null;
}

/**
 * An AI service is to be switched on when the scan has finished. The scan that is running is waited for, or else a
 * scan of everything is started. When nothing is left to wait for, the service is switched on at once.
 */
async function serviceAfterScan(state: AppState, engine: Engine, point: AccessPoint): Promise<void> {
  if (point.enabled) {
    return;
  }
  if (!scanStillNeeded(state)) {
    point.enabled = true;
    await state.saveAccessPoints();
    return;
  }
  const ids = [...new Set([...(wish.services?.ids ?? []), point.id])];
  await waitForScan(engine, (running) => ({
    ...wish,
    services: { from: running?.from ?? wish.services?.from ?? null, to: running?.to ?? wish.services?.to ?? null, ids },
    servicesOutcome: withoutService(wish.servicesOutcome, point.id),
  }));
}

/**
 * Stores what is to wait for the scan, with the dates of the scan that runs (null for none), and starts a scan of
 * everything when none runs. Stored before the scan starts: a scan of an empty mailbox can end at once.
 */
async function waitForScan(engine: Engine, next: (running: { from: number | null; to: number | null } | null) => ProtectionWish): Promise<void> {
  const running = runningRange();
  await saveWish(next(running));
  if (running === null) {
    beginScan(engine, null, null);
  }
}

/**
 * A scan has ended while something waited for it: protection, AI services, the choice to move mail without a
 * verdict, or several of them. A scan that ran to its end lets what waited take effect, also when it read no message,
 * unless the Sent folders of an account gave it nothing and so no scan covers every protected account (`empty`). A
 * cancelled scan and one that could not read a folder drop the wish. Either way the outcome is kept for the page to say,
 * and one notification covers everything.
 */
async function settleWish(ended: RunningScan): Promise<void> {
  if ((wish.waiting === null && wish.services === null && wish.noVerdict === null) || app === null) {
    return;
  }
  const { state } = app;
  const scanned = outcomeOfScan(ended.progress, Date.now());
  // A scan that found no sent mail in an account it was to read, where it is not covered otherwise, switches nothing on:
  // the people the user writes to from there would count as unknown senders.
  const outcome = scanned.kind === "on" && ended.empty.length > 0 && !scanCovers(state) ? { ...scanned, kind: "empty" as const } : scanned;
  const protectionWaited = wish.waiting !== null;
  const waited = (wish.services?.ids ?? []).map((id) => state.accessPoints.find((point) => point.id === id)).filter((point): point is AccessPoint => point !== undefined && !point.enabled);
  const choice = wish.noVerdict?.action ?? null;
  if (outcome.kind === "on") {
    if (choice !== null) {
      // Before protection: it goes on with the choice in place.
      state.settings.noVerdictAction = choice;
      await state.saveSettings();
    }
    if (waited.length > 0) {
      for (const point of waited) {
        point.enabled = true;
      }
      await state.saveAccessPoints();
    }
    if (protectionWaited) {
      await switchProtection(state, true);
    }
  }
  await saveWish({
    waiting: null,
    outcome: protectionWaited ? outcome : wish.outcome,
    services: null,
    servicesOutcome: waited.length > 0 ? { ...outcome, ids: waited.map((point) => point.id) } : wish.servicesOutcome,
    noVerdict: null,
    noVerdictOutcome: choice !== null ? { ...outcome, action: choice } : wish.noVerdictOutcome,
  });
  // Cancel was pressed on the page, which says what follows. The other two ends can come while nobody looks.
  if (outcome.kind !== "cancelled" && (protectionWaited || waited.length > 0 || choice !== null) && !(await settingsInFront())) {
    const lines = [
      ...(protectionWaited ? [wishOutcomeText(outcome)] : []),
      ...(waited.length > 0
        ? [
            servicesOutcomeText(
              outcome,
              waited.map((point) => point.name),
              // After the sentence about protection the scan is not announced a second time.
              protectionWaited,
            ),
          ]
        : []),
      // After another sentence the scan is not announced again either.
      ...(choice !== null ? [noVerdictOutcomeText(outcome, choice, protectionWaited || waited.length > 0, state.settings.observation)] : []),
    ];
    await notify(WISH_NOTIFICATION, lines.join(" "));
  }
}

/** True when a folder holds a message as Thunderbird has loaded it, whatever its date. */
async function holdsAnyMessage(folder: FolderRef): Promise<boolean> {
  try {
    for await (const page of mail.allMessages(folder)) {
      return page.length > 0;
    }
  } catch {
    // A folder that cannot be read proves nothing.
  }
  return false;
}

/** Account types whose folders are stored on this computer: what Thunderbird lists of them is all they hold. */
const LOCAL_ACCOUNT_TYPES = ["none", "pop3"];

/**
 * The Sent folders that gave a complete scan their contents (`counted` by folder): messages, or, for a folder that gave
 * none, older mail than a start date, or a folder of this computer in which Thunderbird counts no message, which is
 * confirmed empty. A folder of a server that gave none may not be loaded yet, and does not count.
 */
async function foldersThatGave(read: ReturnType<typeof coverageOf>, counted: ReadonlyMap<string, number>, dated: boolean): Promise<Set<string>> {
  const local = new Set((await browser.accounts.list(false)).filter((account) => LOCAL_ACCOUNT_TYPES.includes(account.type)).map((account) => account.id));
  const gave = new Set<string>();
  for (const item of read) {
    for (const path of item.folders) {
      const folder = { accountId: item.accountId, path };
      if (
        (counted.get(folderKey(folder)) ?? 0) > 0 ||
        (dated && (await holdsAnyMessage(folder))) ||
        (local.has(item.accountId) && (await mail.messageCount(folder).catch(() => null)) === 0)
      ) {
        gave.add(folderKey(folder));
      }
    }
  }
  return gave;
}

/**
 * Starts a scan: of every Sent folder, or, for one that starts by itself, of the folders in `only`, which no scan read,
 * for the accounts that wait for them. Such a scan protects each account whose folders it read, whatever became of the
 * folders of another one, and says nothing about the accounts and folders it left out.
 */
function beginScan(engine: Engine, from: number | null, to: number | null, only: { accountIds: readonly string[]; folders: readonly FolderRef[] } | null = null): void {
  // An end date that has not passed yet reads everything up to now, like no end date.
  const untilEndDate = stopsBeforeNow({ from, to }, Date.now());
  const current: RunningScan = {
    cancelled: false,
    range: { from, to },
    progress: { running: true, cancelled: false, folderIndex: 0, folderCount: 0, folder: null, scanned: 0, added: 0, skipped: 0, errors: [], failed: [], total: null, untilEndDate },
    empty: [],
    emptyFolders: [],
  };
  scan = current;
  scanJob = engineJob(async () => {
    // What the scan reads, taken as it starts: only that counts as scanned when it has run to its end.
    let reads: ReturnType<typeof coverageOf> | null = null;
    /** The accounts with an Inbox and no Sent folder as the scan starts: it reads nothing of them. */
    let noSent: string[] = [];
    // How many messages each Sent folder gave (by folderKey): the progress names the folder that is being read.
    const counted = new Map<string, number>();
    let seen = 0;
    /** The scan itself ended, whatever single folders gave it. */
    let ended = false;
    try {
      if (app?.engine === engine) {
        // An account that came since the last check waits for this scan like any other added later, and joins after it.
        await coverAccounts();
        const facts = await sentFacts(app.state);
        reads = coverageOf(only === null ? facts.accountIds : facts.accountIds.filter((accountId) => only.accountIds.includes(accountId)), facts.sent);
        noSent = facts.noSent;
      }
      current.progress = await engine.scan(
        { from, to, ...(only === null ? {} : { folders: only.folders }) },
        (progress) => {
          if (progress.folder !== null && progress.scanned > seen) {
            const key = folderKey(progress.folder);
            counted.set(key, (counted.get(key) ?? 0) + progress.scanned - seen);
          }
          seen = progress.scanned;
          current.progress = progress;
        },
        () => current.cancelled,
      );
      ended = !current.progress.cancelled;
    } catch (error) {
      current.progress = { ...current.progress, running: false, errors: [...current.progress.errors, errorText(error)] };
    }
    // Remembered only for a scan that read everything up to now: one with an end date that has passed leaves the
    // newest sent mail unread. A start date alone is the user's choice of how far back the contacts go.
    // One that started by itself also counts for the folders it read when another one failed.
    if (scan === current && app?.engine === engine && !untilEndDate && (only === null ? scanIsComplete(current.progress) : ended) && reads !== null) {
      const { state } = app;
      const failed = new Set(current.progress.failed.map(folderKey));
      const readNow = new Set((only?.folders ?? reads.flatMap(({ accountId, folders }) => folders.map((path) => ({ accountId, path })))).map(folderKey).filter((key) => !failed.has(key)));
      // Each Sent folder counts by itself: one that gave nothing is not taken as read, because Thunderbird may not have
      // loaded it yet, also when another folder of its account gave mail. Its account waits like one that came after the
      // scan, and the automatic scan is not started for it again now.
      const gaveOf = reads.map((item) => ({ ...item, folders: item.folders.filter((path) => readNow.has(folderKey({ accountId: item.accountId, path }))) }));
      const gave = await foldersThatGave(gaveOf, counted, from !== null || to !== null).catch(() => new Set<string>());
      const result = scanResult(reads, (folder) => gave.has(folderKey(folder)), state.scanned ?? [], noSent);
      // A folder that was not read, or failed, is not one that gave nothing.
      const missing = result.missing.filter((folder) => readNow.has(folderKey(folder)));
      const nothing = [...new Set(missing.map((folder) => folder.accountId))];
      missing.forEach((folder) => gaveNothing.add(folderKey(folder)));
      await noteAutoScanned(missing.map(folderKey));
      // The start date of the record is about every account: a scan of a few folders leaves it as it is.
      const anew = only === null && result.read.every((item) => item.folders.every((path) => gave.has(folderKey({ accountId: item.accountId, path }))));
      await afterCompleteScan(state, result.read, only === null ? from : null, result.whole, anew, noSent).catch((error: unknown) => console.error("Block Spam: the end of the scan could not be stored", error));
      // Named only while no scan read it, earlier or now.
      const facts = await sentFacts(state).catch(() => null);
      const unscanned = facts === null ? null : unscannedAccounts(facts.accountIds, facts.sent, state.scanned ?? []);
      current.empty = unscanned === null ? nothing : nothing.filter((accountId) => unscanned.includes(accountId));
      current.emptyFolders = missing.filter((folder) => current.empty.includes(folder.accountId));
    }
    const waits = wish.waiting !== null || wish.services !== null || wish.noVerdict !== null;
    if (scan === current && waits && (untilEndDate || only !== null) && scanIsComplete(current.progress) && app?.engine === engine && !scanCovers(app.state)) {
      // What waits needs the sent mail of every protected account read up to now: the scan goes on from the same start
      // date, without the end date, and with every Sent folder.
      const open = <Range extends ScanRange>(range: Range | null): Range | null => (range === null ? null : { ...range, to: null });
      await saveWish({ ...wish, waiting: open(wish.waiting), services: open(wish.services), noVerdict: open(wish.noVerdict) }).catch((error: unknown) =>
        console.error("Block Spam: the wish could not be stored", error),
      );
      beginScan(engine, from, null);
      return;
    }
    if (scan === current) {
      await settleWish(current).catch((error: unknown) => console.error("Block Spam: protection could not be switched on after the scan", error));
    }
    // A scan that ran to its end ends the warning about AI before the first scan. Only the badge follows: a scan that
    // started by itself (an update, a new account) ends while nobody looks, and a service that needs attention is
    // still announced by the next check.
    requestAttention("badge");
  }).catch((error: unknown) => console.error("Block Spam: the scan failed", error));
}

// ---------------------------------------------------------------------------
// Live send: teaches the recipients immediately.

function recipientStrings(value: tb.ComposeRecipient | tb.ComposeRecipient[] | undefined): string[] {
  const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return list.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

browser.compose.onAfterSend.addListener((_tab, sendInfo) => {
  void (async () => {
    if (sendInfo.error !== undefined && sendInfo.error !== "") {
      return;
    }
    await ready;
    const details = sendInfo.details;
    if (app === null || details === undefined || resetting) {
      return;
    }
    const recipients = [...recipientStrings(details.to), ...recipientStrings(details.cc), ...recipientStrings(details.bcc)];
    if (recipients.length === 0) {
      return;
    }
    let accountId: string | null = null;
    if (details.identityId !== undefined) {
      accountId = (await browser.identities.get(details.identityId))?.accountId ?? null;
    }
    accountId ??= sendInfo.messages?.[0]?.folder?.accountId ?? null;
    if (accountId === null) {
      return; // the Sent folder watch learns this message on the next tick
    }
    const engine = app.engine;
    const account = accountId;
    await engineJob(() => engine.learnFromSend(account, recipients));
  })().catch((error) => console.warn("Block Spam: learning from a sent message failed", error));
});

// ---------------------------------------------------------------------------
// The four commands: shortcuts, the context menu of the message list and the buttons
// of the toolbar popup all run the same code.

/** A desktop notification of Block Spam, under `id` when a click on it leads somewhere. One that cannot be shown is logged. */
async function notify(id: string | null, message: string): Promise<void> {
  const options = { type: "basic" as const, title: t("extensionName"), message, iconUrl: browser.runtime.getURL("icons/icon.svg") };
  await (id === null ? browser.notifications.create(options) : browser.notifications.create(id, options)).catch((error: unknown) =>
    console.warn("Block Spam: the notification could not be shown", error),
  );
}

/** Commands being taken back, so that a second click on Undo cannot take one back twice. */
const undoing = new Set<string>();

/** What takes a change of the lists back, as an undo record stores it. One stored before `written` was kept has none: Undo then compares less exactly. */
function asListsUndo(record: Record<string, unknown>): Pick<CommandUndo, "remove" | "restore" | "written"> {
  return {
    remove: asArray(record.remove, "undo.remove", asString),
    restore: asArray(record.restore, "undo.restore", validateEntry),
    ...(record.written === undefined ? {} : { written: asArray(record.written, "undo.written", validateEntry) }),
  };
}

function asCommandUndo(value: unknown): CommandUndo {
  const record = asRecord(value, "undo");
  return {
    ...asListsUndo(record),
    moves: asArray(record.moves, "undo.moves", (item, path) => {
      const move = asRecord(item, path);
      return {
        accountId: asString(move.accountId, `${path}.accountId`),
        messageId: asString(move.messageId, `${path}.messageId`),
        ...(move.copy === undefined ? {} : { copy: asString(move.copy, `${path}.copy`) }),
        ...(move.also === undefined ? {} : { also: asString(move.also, `${path}.also`) }),
        from: asFolderRef(move.from, `${path}.from`),
        to: asFolderRef(move.to, `${path}.to`),
        // Missing when the command did not change the read state, and in commands stored before it was kept: Undo leaves it as it is.
        ...(move.readBefore === undefined ? {} : { readBefore: asBoolean(move.readBefore, `${path}.readBefore`) }),
      };
    }),
  };
}

/** The last command as stored. Null when there is none, or when what is stored is not one. */
async function storedCommand(): Promise<StoredCommand | null> {
  const raw = (await browser.storage.local.get(KEY_LAST_COMMAND))[KEY_LAST_COMMAND];
  if (raw === undefined) {
    return null;
  }
  try {
    const record = asRecord(raw, "lastCommand");
    return {
      id: asString(record.id, "lastCommand.id"),
      time: asNumber(record.time, "lastCommand.time"),
      lines: asArray(record.lines, "lastCommand.lines", asString),
      failed: asBoolean(record.failed, "lastCommand.failed"),
      undoable: true,
      undo: asCommandUndo(record.undo),
    };
  } catch {
    return null;
  }
}

/**
 * Runs a command and keeps what is needed to take it back: the popup offers Undo for
 * the last command that changed something, until it is undone, dismissed or replaced.
 * A command that changed nothing leaves the one before it in place.
 */
async function recordCommand(command: CommandName, messages: MessageInfo[], anyway = false): Promise<CommandRecord | null> {
  const era = resets;
  await ready;
  // Nothing to act on, and nothing while a reset deletes everything.
  if (app === null || resetting || messages.length === 0) {
    return null;
  }
  const engine = app.engine;
  const outcome = await engineJob(() => engine.runCommand(command, messages, anyway));
  // A reset that began meanwhile deletes the command too: nothing of it is kept or announced.
  if (resetting || resets !== era) {
    return null;
  }
  const { undo } = outcome;
  const record: CommandRecord = {
    id: crypto.randomUUID(),
    time: Date.now(),
    lines: commandLines(outcome),
    failed: outcome.failures.length > 0,
    undoable: undo.remove.length > 0 || undo.restore.length > 0 || undo.moves.length > 0,
  };
  if (record.undoable) {
    const stored: StoredCommand = { ...record, undo };
    await store.set({ [KEY_LAST_COMMAND]: stored });
  }
  requestAttention("silent");
  return record;
}

/** A command from a shortcut or the context menu: a desktop notification confirms it. */
async function runCommand(command: CommandName, messages: MessageInfo[]): Promise<void> {
  const record = await recordCommand(command, messages);
  if (record !== null) {
    // The notification cannot carry a button on every platform: it says where Undo is.
    await notify(null, (record.undoable ? [...record.lines, t("notifyUndoHint")] : record.lines).join("\n"));
  }
}

browser.commands.onCommand.addListener((command, tab) => {
  if (isCommandName(command)) {
    void (async () => runCommand(command, await messagesOfTab(tab)))().catch((error) =>
      console.error("Block Spam: the shortcut failed", error),
    );
  }
});

// The context menu of the message list: a "Block Spam" submenu with the four commands.

const MENU_ROOT = "block-spam-menu";
const MENU_SEPARATOR = "block-spam-separator";

/**
 * Builds the menu each time the background page starts, so that it exists after an
 * installation, an update and a restart alike, and again when the language is changed.
 */
async function setupMenus(): Promise<void> {
  // Reading lastError marks a failed call as handled. An item that failed is simply missing.
  const handled = (): void => void browser.runtime.lastError;
  await browser.menus.removeAll();
  browser.menus.create({ id: MENU_ROOT, title: t("extensionName"), contexts: ["message_list"] }, handled);
  for (const command of COMMANDS) {
    if (command === "trust-address") {
      browser.menus.create({ id: MENU_SEPARATOR, parentId: MENU_ROOT, type: "separator", contexts: ["message_list"] }, handled);
    }
    browser.menus.create(
      { id: command, parentId: MENU_ROOT, title: t(COMMAND_LABELS[command]), contexts: ["message_list"] },
      handled,
    );
  }
}

browser.menus.onClicked.addListener((info) => {
  const command = info.menuItemId;
  const selected = info.selectedMessages;
  if (!isCommandName(command) || selected === undefined) {
    return;
  }
  void (async () => runCommand(command, await collect(selected)))().catch((error) =>
    console.error("Block Spam: the menu command failed", error),
  );
});

// ---------------------------------------------------------------------------
// ChatGPT plan sign-in: the add-on cannot listen on a port, so it reads the address
// of the navigation to the loopback callback. Pasting the address is the fallback.

/**
 * An attempt that is being opened (its verifier made, its tab opened) and is not the sign-in in progress yet: it is
 * registered before anything is awaited, so that cancelling, a new attempt, removing its service and Reset end it too.
 * `turn` is the value of signInTurn it was opened at.
 */
let opening: { turn: number; accessPointId: string | null } | null = null;
/** Counts the starts and ends of sign-in attempts: an attempt that is being opened is over once it changed. */
let signInTurn = 0;

/**
 * Ends the sign-in attempt, also one that is still being opened: that one closes the tab it opens and stores nothing.
 * Unless a new attempt replaces it at once, what it needed is given back: the redirect is no longer read, and
 * webRequest and the hosts it asked for go back when nothing else needs them.
 */
async function clearSignIn(closeTab: boolean, release = true): Promise<void> {
  const tabId = signIn?.tabId ?? null;
  signIn = null;
  opening = null;
  signInTurn += 1;
  if (signInTimer !== null) {
    clearTimeout(signInTimer);
    signInTimer = null;
  }
  releaseSignInHold?.();
  releaseSignInHold = null;
  await store.remove([KEY_PENDING_SIGN_IN]);
  if (closeTab && tabId !== null) {
    await browser.tabs.remove(tabId).catch(() => undefined);
  }
  if (release) {
    await releaseSignInAccess();
    // A first sign-in that did not complete leaves no service: the permission to send mail it obtained goes back too.
    if (app !== null) {
      await releaseMailConsent(app.state);
    }
  }
}

/** A sign-in restored after a restart, checked in full; a re-sign-in also needs its ChatGPT service to be there. */
function restoredAttempt(value: unknown, state: AppState): StoredSignIn | null {
  const checked = restoredSignIn(value, Date.now());
  if (checked === null) {
    return null;
  }
  if (checked.accessPointId !== null && !state.accessPoints.some((point) => point.id === checked.accessPointId && point.type === "chatgpt")) {
    return null;
  }
  const afterScan = (value as { afterScan?: unknown }).afterScan;
  return { ...checked, afterScan: afterScan === true ? true : afterScan === false ? false : null };
}

/** Removing, replacing or signing out a service ends the sign-in that was started for it, also one still being opened. */
async function cancelSignInOf(ids: readonly string[]): Promise<void> {
  const accessPointId = signIn === null ? (opening?.accessPointId ?? null) : signIn.accessPointId;
  if (accessPointId !== null && ids.includes(accessPointId)) {
    signInError = "";
    await clearSignIn(true);
  }
}

/** Keeps the page awake while a sign-in is pending and drops the attempt when it times out. */
function watchSignIn(pending: StoredSignIn): void {
  releaseSignInHold?.();
  releaseSignInHold = hold();
  if (signInTimer !== null) {
    clearTimeout(signInTimer);
  }
  signInTimer = setTimeout(
    () => {
      if (signIn?.state === pending.state) {
        signInError = t("signInTimedOut");
        void clearSignIn(false);
      }
    },
    Math.max(0, pending.startedAt + SIGN_IN_TIMEOUT_MS - Date.now()),
  );
}

/** The attempt whose code is being exchanged, and for which service. A second callback for it waits for the first. */
let completing: { state: string; accessPointId: string | null; done: Promise<void> } | null = null;

/** A sign-in that did not complete. `sessionOpen`: OpenAI did not confirm the end of the session it had issued. */
class SignInFailed extends Error {
  readonly sessionOpen: boolean;

  constructor(message: string, sessionOpen: boolean) {
    super(message);
    this.sessionOpen = sessionOpen;
  }
}

/**
 * The name of a new ChatGPT plan service: what it is ("ChatGPT plan"), numbered from 2 on when a service has that name,
 * never the address it signs in with, which the editor shows apart: the name goes into the Log and into backups.
 */
function newChatGptName(points: readonly AccessPoint[]): string {
  const taken = new Set(points.map((point) => point.name));
  const plain = t("chatgptDefaultName");
  if (!taken.has(plain)) {
    return plain;
  }
  let number = 2;
  while (taken.has(t("chatgptNumberedName", String(number)))) {
    number += 1;
  }
  return t("chatgptNumberedName", String(number));
}

/** What the console gets of a failure of a service: its kind and its diagnostic, which hold no secret, or the message. */
function failureText(error: unknown): string {
  return error instanceof AccessPointError ? `${error.kind}: ${error.message}` : errorText(error);
}

async function finishSignIn(callbackUrl: string): Promise<void> {
  need();
  const pending = signIn;
  if (pending === null) {
    throw new Error(t("signInNoneInProgress"));
  }
  // The capture and a pasted address can both arrive: a code is exchanged only once.
  if (completing?.state === pending.state) {
    return completing.done;
  }
  const done = completeAttempt(pending, callbackUrl);
  completing = { state: pending.state, accessPointId: pending.accessPointId, done };
  try {
    await done;
  } finally {
    if (completing?.done === done) {
      completing = null;
    }
  }
}

async function completeAttempt(pending: StoredSignIn, callbackUrl: string): Promise<void> {
  const { state, ai } = need();
  /** False once the attempt was cancelled, timed out or replaced by a new one. */
  const current = (): boolean => signIn?.state === pending.state;
  /**
   * Ends a session OpenAI issued for this attempt that is not used (refused, or the attempt was called off): one that
   * OpenAI does not confirm stays in the private record of sessions to end, under the service signed in again or as a
   * new ChatGPT plan, and is tried again; the page only hears that it was not confirmed.
   */
  const endUnused = (session: Pick<ChatGptAuth, "clientId" | "refreshToken">): Promise<boolean> => {
    const again = pending.accessPointId === null ? undefined : state.accessPoints.find((item) => item.id === pending.accessPointId);
    return endSessionKept(pending.accessPointId ?? "", again?.name ?? t("chatgptDefaultName"), session);
  };
  try {
    const auth = await withKeepAlive(() => completeSignIn(httpFetch, callbackUrl, pending, Date.now(), endUnused));
    /** The reason the new session is not used, and, when OpenAI did not confirm that it ended, that too. */
    const refused = async (reason: string): Promise<Error> => {
      const ended = await endUnused(auth).catch(() => false);
      return new SignInFailed(ended ? reason : `${reason} ${t("signInSessionOpen")}`, !ended);
    };
    if (!current()) {
      // The user cancelled or started again while the code was exchanged: end the new
      // session, and report that this attempt is over rather than a success.
      throw await refused(t("signInNoneInProgress"));
    }
    let point = pending.accessPointId === null ? undefined : state.accessPoints.find((item) => item.id === pending.accessPointId);
    if (pending.accessPointId !== null && point?.type !== "chatgpt") {
      // A sign-in again completes only for the service it was started for. That one is gone: nothing is created.
      throw await refused(t("errorAccessPointGone"));
    }
    /** A new service that has to wait for the scan of the sent mail before it is switched on. */
    let waits = false;
    if (point === undefined) {
      // Protection is on and nobody was learned yet: unless the user said "use it anyway", the service waits for the scan.
      waits = state.settings.protection && scanStillNeeded(state) && pending.afterScan !== false && !state.accessPoints.some((item) => item.enabled);
      point = newAccessPoint(
        crypto.randomUUID(),
        {
          type: "chatgpt",
          name: newChatGptName(state.accessPoints),
          enabled: !waits,
          endpoint: CHATGPT_RESPONSES_URL,
          model: "",
        },
        "",
      );
      state.accessPoints.push(point);
    }
    // The attempt is complete. Ending it now (signIn is cleared at once, before anything is awaited) means that a
    // sign-in started from here on is never touched by this one. The service is in the list already, so nothing it
    // needs is given back.
    signInError = "";
    const ended = clearSignIn(true);
    ended.catch(() => undefined); // awaited below; this only keeps an early failure from going unhandled
    point.auth = auth;
    // What was known of the newest model belongs to the sign-in before: this account can offer another one.
    delete point.newest;
    // A service without a model never works. It starts with the recommended one in the same write, so that mail that comes
    // before the list below is read is not asked about without a model.
    const starts = point.model === "";
    if (starts) {
      Object.assign(point, recommendedOf(point) ?? {});
    }
    // A session of this account that an earlier Sign out kept to end is not ended any more (stored with the service
    // below): signing in again replaces it without revoking it, because revoking the earlier grant may end the new
    // session too.
    const replacedKept = revocations.some((item) => item.clientId === auth.clientId);
    revocations = revocations.filter((item) => item.clientId !== auth.clientId);
    // A new sign-in clears what a missing or refused sign-in left, a hold after a failure that the sample got too
    // included, but not the hold after an answer that asked to use a tool: only Save in the editor clears that. Nor
    // the hold of a service that scored a normal customer email as spam, whose model or prompt is the remedy.
    clearFailure(point, onToolHold(point) || onAllSpamHold(point));
    point.cooldownUntil = 0;
    await state.saveAccessPoints(replacedKept ? { [KEY_PENDING_REVOCATIONS]: revocations } : {});
    if (waits) {
      await serviceAfterScan(state, need().engine, point);
    }
    await ended;
    const before = point.model;
    if (wantsNewest(point)) {
      let ids: string[] = [];
      try {
        ids = (await ai.listModels(point)).map((item) => item.id);
      } catch (error) {
        // The kind of the failure and its diagnostic, never the error itself: an error of a renewal could carry a token.
        console.warn("Block Spam: the model list could not be loaded", failureText(error));
      }
      // Edited by the user meanwhile: that stays.
      if (point.model === before) {
        const [first] = ids;
        if (starts && first !== undefined && newestIn(point, before, ids) === null) {
          // This account does not have the recommended model: start with the first one it offers.
          point.model = familyChoice(point, first);
          if (!wantsNewest(point)) {
            // An exact model may take no effort.
            delete point.effort;
          }
        }
        const found = newestIn(point, point.model, ids);
        if (found !== null) {
          point.newest = newestKnown(point.model, found, Date.now());
        }
        await state.saveAccessPoints();
      }
    }
  } catch (error) {
    // A sign-in refused after OpenAI issued its session ended that session; when OpenAI did not confirm it, the page
    // says so, as it does when a service is removed.
    const message =
      error instanceof SignInError
        ? `${tCode("signInError", error.code, error.detail)}${error.sessionOpen ? ` ${t("signInSessionOpen")}` : ""}`
        : errorText(error);
    if (current()) {
      signInError = message;
      // A wrong pasted address can be corrected. Any other failure ends the attempt.
      const retryable = error instanceof SignInError && ["wrong-address", "state-mismatch", "no-code"].includes(error.code);
      if (!retryable) {
        await clearSignIn(true);
      }
    }
    // Reset names the service of a session that may still be open, see resetData.
    throw new SignInFailed(message, error instanceof SignInFailed ? error.sessionOpen : error instanceof SignInError && error.sessionOpen);
  }
}

function onLoopbackRequest(details: { url: string }): void {
  void (async () => {
    await ready;
    if (signIn !== null && isCallbackUrl(details.url, signIn)) {
      await finishSignIn(details.url);
    }
  })().catch((error) => console.warn("Block Spam: sign-in failed", error));
}

/**
 * Registers the redirect listener once the optional webRequest permission is present. It is given only the path of the
 * callback (CALLBACK_PATTERNS), never another address on this computer, and checks its origin and state.
 */
function ensureRedirectListener(): void {
  const api = browser.webRequest;
  if (api !== undefined && !api.onBeforeRequest.hasListener(onLoopbackRequest)) {
    api.onBeforeRequest.addListener(onLoopbackRequest, { urls: [...CALLBACK_PATTERNS], types: ["main_frame"] });
  }
}

ensureRedirectListener();
browser.permissions.onAdded.addListener(() => ensureRedirectListener());

// ---------------------------------------------------------------------------
// Where Thunderbird has data collection permissions, mail goes to an AI service only while both permissions to send
// mail are granted; the user can withdraw them in the Add-ons Manager. They are asked before every request to an AI
// service. Where Thunderbird has none, nothing changes, and neither does consent given in the add-on before Thunderbird
// asked for them, until Thunderbird is seen to grant them.

/** The keys version 1.0.5 (and every version before it) wrote, and the prefixes of the keys it made by the day or chunk. */
const KEYS_OF_105: readonly string[] = [
  KEY_SETTINGS,
  KEY_ENTRIES,
  KEY_ACCESS_POINTS,
  KEY_META,
  KEY_LOG_META,
  KEY_LAST_COMMAND,
  KEY_ATTENTION_NOTIFIED,
  KEY_PROTECTION_WISH,
  KEY_LAST_IMPORT,
  KEY_PENDING_SIGN_IN,
];
const PREFIXES_OF_105: readonly string[] = [PREFIX_PROCESSED_IN, PREFIX_PROCESSED_SENT, PREFIX_LOG];

/**
 * True for stored data that version 1.0.5 left, as read before this start wrote anything: it holds no key that 1.0.5
 * did not write, so none that a later version writes. A new installation holds nothing at all, and has no service to
 * approve.
 */
function storedBy105(raw: Record<string, unknown>): boolean {
  return Object.keys(raw).every((key) => KEYS_OF_105.includes(key) || PREFIXES_OF_105.some((prefix) => key.startsWith(prefix)));
}

/**
 * Reads the records of consent: the destinations the user agreed to, and the marker of consent given before
 * Thunderbird asked for the permissions to send mail (true when the services were agreed to in the add-on's own consent
 * dialog before Thunderbird could ask). A profile that version 1.0.5 stored has neither: there every service was saved
 * through its consent dialog, so its destinations count as approved and, when there are services, as agreed to before
 * Thunderbird asked. That is done once, in one write with a marker of its own, and only on such a profile. On any other
 * one a missing record approves nothing until the user saves the service through its consent dialog, and carries no
 * consent over: a request needs both permissions there, as on a new installation.
 */
async function loadConsent(raw: Record<string, unknown>, state: AppState): Promise<void> {
  if (storedBy105(raw)) {
    approved = new Set(state.accessPoints.map((point) => destinationOf(point)).filter((destination): destination is string => destination !== null));
    consentBeforePrompt = state.accessPoints.length > 0;
    await store.set({ [KEY_APPROVED_DESTINATIONS]: [...approved], [KEY_CONSENT_BEFORE_PROMPT]: consentBeforePrompt, [KEY_CONSENT_RECORDED]: true });
    return;
  }
  approved = approvedDestinations(raw[KEY_APPROVED_DESTINATIONS]);
  consentBeforePrompt = raw[KEY_CONSENT_BEFORE_PROMPT] === true;
}

/**
 * Notes that Thunderbird grants the permissions to send mail, and says whether mail may be sent now: only while both
 * personal communications and personally identifying information are granted, except for consent given before
 * Thunderbird asked (see loadConsent) while Thunderbird was never seen to grant them. A lookup that fails
 * rejects, so that nothing is sent until Thunderbird can say again.
 */
async function maySendMail(state: AppState): Promise<boolean> {
  const granted = await browser.permissions.getAll();
  if (typeof granted !== "object" || granted === null) {
    throw new Error("the permissions could not be read");
  }
  const collection = granted.data_collection;
  if (!Array.isArray(collection)) {
    // This Thunderbird has no data collection permissions: the services were agreed to in the add-on alone. Should it
    // ask for them later, that consent was given before it asked.
    if (state.accessPoints.length > 0) {
      await setConsentBeforePrompt(true);
    }
    return true;
  }
  if (DATA_COLLECTION.some((name) => collection.includes(name))) {
    await state.setMailConsentSeen(true);
  }
  return DATA_COLLECTION.every((name) => collection.includes(name)) || (consentBeforePrompt && !state.mailConsentSeen);
}

/**
 * True while mail goes to AI services on consent given in the add-on before Thunderbird asked for the permissions to
 * send it, on a Thunderbird that has those permissions now without both granted: the Overview offers to grant them
 * there, so that Thunderbird shows the consent and it can be withdrawn there. Sending goes on meanwhile.
 */
async function consentCarried(state: AppState): Promise<boolean> {
  if (!consentBeforePrompt || state.mailConsentSeen || !state.accessPoints.some((point) => point.enabled)) {
    return false;
  }
  const collection = (await browser.permissions.getAll().catch(() => null))?.data_collection;
  return Array.isArray(collection) && !DATA_COLLECTION.every((name) => collection.includes(name));
}

browser.permissions.onAdded.addListener((added) => {
  if (added.data_collection?.some((name) => DATA_COLLECTION.includes(name)) === true) {
    void (async () => {
      await ready;
      await app?.state.setMailConsentSeen(true);
    })().catch((error: unknown) => console.warn("Block Spam: the permission could not be noted", error));
  }
});

/** No service is left: the permission to send mail goes back too, and a new service asks for it again. */
async function releaseMailConsent(state: AppState): Promise<void> {
  if (state.accessPoints.length > 0 || signIn !== null || opening !== null) {
    return;
  }
  const granted = await browser.permissions.getAll().catch(() => null);
  const collection = (granted?.data_collection ?? []).filter((name) => DATA_COLLECTION.includes(name));
  await state.setMailConsentSeen(false);
  // The services agreed to before Thunderbird asked are gone: a new one needs both permissions.
  await setConsentBeforePrompt(false);
  if (collection.length > 0) {
    await giveBack({ data_collection: collection });
  }
}

// ---------------------------------------------------------------------------
// Optional permissions are given back once nothing needs them: the host of a service that is gone or moved, what
// the ChatGPT sign-in needed once the attempt has ended, and the right to create folders once the folder is made.
// The host permission is the record of the user's consent, so a service added later on such a host asks again.

/** Read with webRequest to capture the ChatGPT sign-in redirect; also the host of local services on 127.0.0.1. */
const LOOPBACK_ORIGIN = "http://127.0.0.1/*";
/** The host of the issuer, where a session is renewed and ended. */
const ISSUER_ORIGIN = `${ISSUER}/*`;
/** Everything a sign-in asks for besides webRequest. */
const SIGN_IN_ORIGINS: readonly string[] = [...CHATGPT_ORIGINS, LOOPBACK_ORIGIN];

/**
 * The hosts each open editor agreed to in its consent dialog and has not saved yet, by a random id of the editor (see
 * holdHosts). In memory only: a background that starts again knows none, and gives back only what a page names.
 */
const editorHolds = new Map<string, Set<string>>();
/** No page has more editors open than this: the oldest hold goes first. */
const EDITOR_HOLDS_LIMIT = 20;

/** The hosts that the services and the open editors need, and while a sign-in is being completed, the hosts it needs. */
function neededOrigins(points: readonly AccessPoint[]): Set<string> {
  const needed = new Set<string>();
  for (const point of points) {
    for (const origin of requiredOrigins(point) ?? []) {
      needed.add(origin);
    }
  }
  for (const held of editorHolds.values()) {
    for (const origin of held) {
      needed.add(origin);
    }
  }
  if (signIn !== null || opening !== null) {
    for (const origin of SIGN_IN_ORIGINS) {
      needed.add(origin);
    }
  }
  if (revocations.length > 0) {
    // A session kept to end is ended at the issuer, also after its service is gone.
    needed.add(ISSUER_ORIGIN);
  }
  return needed;
}

async function giveBack(set: tb.PermissionSet): Promise<void> {
  try {
    await browser.permissions.remove(set);
  } catch (error) {
    console.warn("Block Spam: a permission could not be given back", error);
  }
}

/** Gives back the hosts among `origins` that no remaining service needs. A loopback address stays while a local service uses it. */
async function releaseHosts(origins: Iterable<string>, points: readonly AccessPoint[]): Promise<void> {
  const needed = neededOrigins(points);
  const unneeded = [...new Set(origins)].filter((origin) => !needed.has(origin));
  if (unneeded.length > 0) {
    await giveBack({ origins: unneeded });
  }
}

/**
 * Gives back every granted host of one site that no service and no running sign-in needs, also one that a closed
 * editor obtained for "Load models". A pattern for all sites, which only the user can grant in the Add-ons Manager,
 * stays.
 */
async function releaseUnneededHosts(points: readonly AccessPoint[], keep: readonly string[]): Promise<void> {
  const granted = await browser.permissions.getAll().catch(() => null);
  await releaseHosts((granted?.origins ?? []).filter((origin) => isServicePattern(origin) && !keep.includes(origin)), points);
}

/** The hosts an open editor obtained and still holds, as a page sends them. */
function asKept(value: unknown): string[] {
  return value === undefined ? [] : asArray(value, "keep", asString);
}

/**
 * The approved destinations with the one the user agreed to with Save, without those no service has any more. Null
 * when that is what is approved now.
 */
function approvalsWith(points: readonly AccessPoint[], agreed: string | null): Set<string> | null {
  const used = new Set(points.map((point) => destinationOf(point)));
  const next = new Set([...approved].filter((destination) => used.has(destination)));
  if (agreed !== null) {
    next.add(agreed);
  }
  return next.size !== approved.size || [...next].some((destination) => !approved.has(destination)) ? next : null;
}

/** Forgets the approved destinations that no service has any more. */
async function syncApprovals(points: readonly AccessPoint[]): Promise<void> {
  const next = approvalsWith(points, null);
  if (next !== null) {
    approved = next;
    await store.set({ [KEY_APPROVED_DESTINATIONS]: [...approved] });
  }
}

/**
 * The checkbox of a service. Only the switch changes: what the service is and where it sends its mail stay as stored.
 * Switching clears "needs attention" and the cool-down, as saving does, but not a hold: after an answer that asked to
 * use a tool only Save in the editor clears it, and after a failure that the built-in sample got too, Save or a Test
 * that passes, which shows that the service works again. True when the switch changed.
 */
async function switchService(state: AppState, point: AccessPoint, enabled: boolean): Promise<boolean> {
  if (enabled) {
    // Checked as Save checks the service as it is stored: one that lacks what it needs (a key, a model) stays off.
    const problems = saveProblems({ type: point.type, name: point.name, enabled, endpoint: point.endpoint, model: point.model }, point, null);
    if (problems.length > 0) {
      throw new Error(problems.map((problem) => tCode("problem", problem)).join(" "));
    }
  }
  const switched = point.enabled !== enabled;
  // Staged like a Save: the service in use is switched only once the write succeeded, with a hold it has by then.
  const apply = (target: AccessPoint): void => {
    clearFailure(target, onHold(target));
    Object.assign(target, { enabled, cooldownUntil: 0 });
  };
  const staged: AccessPoint = { ...point };
  apply(staged);
  await saveStaged(state, state.accessPoints.map((item) => (item === point ? staged : item)), null, () => apply(point));
  return switched;
}

/** The edits of the services from the pages, one at a time: an edit never stages on what another one is storing. */
let serviceEdits: Promise<unknown> = Promise.resolve();

function editServices<T>(edit: () => Promise<T>): Promise<T> {
  const run = serviceEdits.then(edit, edit);
  serviceEdits = run.catch(() => undefined);
  return run;
}

/**
 * Saves the services as `next` holds them, staged: the services, the destination the consent dialog named and the
 * cleared holds go to storage in one write, and only once it succeeded does `commit` make them the live ones, which
 * mail goes by, together with the approval. A write that fails leaves the previous configuration in use, and its
 * approvals. The approval is never read back from a service that another request may have changed in the meantime.
 * What was stored meanwhile from the live services (a renewed sign-in, the state of another service) is stored again
 * after the commit, so that storage holds what is live.
 */
async function saveStaged(state: AppState, next: readonly AccessPoint[], agreed: string | null, commit: () => void): Promise<void> {
  const nextApproved = approvalsWith(next, agreed);
  await state.saveStagedAccessPoints(next, nextApproved === null ? {} : { [KEY_APPROVED_DESTINATIONS]: [...nextApproved] }).catch((error: unknown) => {
    throw error instanceof ServicesReplaced ? new Error(t("errorServiceChanged")) : error;
  });
  if (resetting || app?.state !== state) {
    // A reset began while it was stored: nothing of the old state, its approvals included, comes back after it.
    throw new Error(t("errorNotReady"));
  }
  commit();
  if (nextApproved !== null) {
    approved = nextApproved;
  }
  await state.saveAccessPoints().catch((error: unknown) => console.warn("Block Spam: the services could not be stored again", errorText(error)));
}

/** No sign-in is being completed: the redirect is not read any more, and webRequest and the sign-in's hosts go back unless still needed. */
async function releaseSignInAccess(): Promise<void> {
  if (signIn !== null || opening !== null) {
    return;
  }
  browser.webRequest?.onBeforeRequest.removeListener(onLoopbackRequest);
  const granted = await browser.permissions.getAll().catch(() => null);
  if (granted?.permissions?.includes("webRequest") === true) {
    await giveBack({ permissions: ["webRequest"] });
  }
  await releaseHosts(SIGN_IN_ORIGINS, app?.state.accessPoints ?? []);
}

/**
 * The optional permissions Thunderbird grants now: the hosts (https, or http on this computer, the only ones the
 * manifest lets the add-on ask for), webRequest, creating folders and data collection.
 */
async function optionalGrants(): Promise<{ origins: string[]; permissions: string[]; data_collection: string[] }> {
  const granted = await browser.permissions.getAll();
  const optional = new Set(browser.runtime.getManifest().optional_permissions ?? []);
  return {
    origins: (granted.origins ?? []).filter((origin) => /^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)\/)/.test(origin)),
    permissions: (granted.permissions ?? []).filter((name) => optional.has(name)),
    data_collection: (Array.isArray(granted.data_collection) ? granted.data_collection : []).filter((name) => DATA_COLLECTION.includes(name)),
  };
}

/**
 * Reset: every optional permission goes back, the hosts, webRequest, creating folders and data collection. Then what
 * is granted is read again: the result names each grant that is still there, or is null when that could not be read.
 */
async function releaseEverything(): Promise<string[] | null> {
  browser.webRequest?.onBeforeRequest.removeListener(onLoopbackRequest);
  try {
    const set = await optionalGrants();
    if (set.origins.length > 0 || set.permissions.length > 0 || set.data_collection.length > 0) {
      // A Thunderbird without data collection permissions is not handed the key at all.
      await giveBack(set.data_collection.length > 0 ? set : { origins: set.origins, permissions: set.permissions });
    }
    const left = await optionalGrants();
    return [...left.origins, ...left.permissions, ...left.data_collection];
  } catch (error) {
    console.warn("Block Spam: the permissions could not be read", error);
    return null;
  }
}

async function revoke(auth: Pick<ChatGptAuth, "clientId" | "refreshToken"> | null): Promise<boolean> {
  return auth === null ? true : withKeepAlive(() => revokeSession(httpFetch, auth));
}

/** A session that signing out or removing a service ended here, kept until OpenAI confirms its end. */
interface Revocation {
  /** The id and the name of its service, which may be gone. */
  id: string;
  name: string;
  clientId: string;
  refreshToken: string;
}

/** See KEY_PENDING_REVOCATIONS. Only ever replaced, never changed in place: a write holds the record as it was then. */
let revocations: Revocation[] = [];

/** The stored record, read leniently: an item that is not a session to end is left out. */
function readRevocations(value: unknown): Revocation[] {
  return (Array.isArray(value) ? value : []).flatMap((item: unknown) => {
    const { id, name, clientId, refreshToken } = typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
    return typeof id === "string" && typeof name === "string" && typeof clientId === "string" && typeof refreshToken === "string" && refreshToken !== ""
      ? [{ id, name, clientId, refreshToken }]
      : [];
  });
}

/** The record with the session of a sign-in added, each token once. */
function keptWith(id: string, name: string, auth: Pick<ChatGptAuth, "clientId" | "refreshToken"> | null): Revocation[] {
  if (auth === null || auth.refreshToken === "" || revocations.some((item) => item.refreshToken === auth.refreshToken)) {
    return revocations;
  }
  return [...revocations, { id, name, clientId: auth.clientId, refreshToken: auth.refreshToken }];
}

/** Stores the record; an empty one is removed. Nothing is written while Reset runs, which deletes it. */
async function storeRevocations(): Promise<void> {
  if (!resetting) {
    await (revocations.length === 0 ? store.remove([KEY_PENDING_REVOCATIONS]) : store.set({ [KEY_PENDING_REVOCATIONS]: revocations }));
  }
}

/**
 * Asks OpenAI to end the kept sessions that `which` names. Each one it confirms leaves the record, which is stored then;
 * the others stay for the next try: signing out again, the next start, or Reset.
 */
async function endKeptSessions(which: (item: Revocation) => boolean): Promise<void> {
  const due = revocations.filter(which);
  if (due.length === 0) {
    return;
  }
  const confirmed = await Promise.all(due.map((item) => revoke(item).catch(() => false)));
  const ended = new Set(due.filter((_item, index) => confirmed[index] === true).map((item) => item.refreshToken));
  if (ended.size > 0) {
    revocations = revocations.filter((item) => !ended.has(item.refreshToken));
    await storeRevocations();
  }
}

/**
 * Ends a session that no service uses, kept in the record like the one signing out ended until OpenAI confirms its end,
 * so that the next start, Reset and a Sign out or removal of the service `id` try it again. True when OpenAI confirmed
 * it now. While Reset runs it is only ended, and Reset names it.
 */
async function endSessionKept(id: string, name: string, session: Pick<ChatGptAuth, "clientId" | "refreshToken">): Promise<boolean> {
  if (resetting) {
    return revoke(session);
  }
  revocations = keptWith(id, name, session);
  await storeRevocations().catch((error: unknown) => console.warn("Block Spam: the session to end could not be stored", errorText(error)));
  await endKeptSessions((item) => item.refreshToken === session.refreshToken);
  return !revocations.some((item) => item.refreshToken === session.refreshToken);
}

/** Ends a session that a renewal got after its sign-in had ended (signed out, removed or replaced meanwhile). */
async function endRenewedSession(point: AccessPoint, session: Pick<ChatGptAuth, "clientId" | "refreshToken">): Promise<boolean> {
  return endSessionKept(point.id, point.name, session);
}

/** A sign-in to end, with the id and the name of its service. */
interface Session {
  id: string;
  name: string;
  auth: ChatGptAuth;
}

/** The sign-ins in stored data with the names of their services, read leniently: Reset runs when the data may be invalid. */
function storedSessions(raw: Record<string, unknown>): Session[] {
  const points = raw[KEY_ACCESS_POINTS];
  const sessions: Session[] = [];
  for (const point of Array.isArray(points) ? points : []) {
    const { auth, name, id } = typeof point === "object" && point !== null ? (point as { auth?: unknown; name?: unknown; id?: unknown }) : { auth: null, name: null, id: null };
    if (typeof auth !== "object" || auth === null) {
      continue;
    }
    const { refreshToken, clientId } = auth as { refreshToken?: unknown; clientId?: unknown };
    if (typeof refreshToken === "string" && refreshToken !== "" && typeof clientId === "string") {
      sessions.push({ id: typeof id === "string" ? id : "", name: typeof name === "string" && name !== "" ? name : t("type_chatgpt"), auth: auth as ChatGptAuth });
    }
  }
  return sessions;
}

/**
 * Takes every sign-in out of the services in memory, before anything else of a reset or of a replacing import is
 * awaited: a renewal that is running then finds its sign-in gone and ends the session it gets (see settleRefreshes),
 * and nothing can use them.
 */
function takeSignIns(state: AppState): Session[] {
  const taken: Session[] = [];
  for (const point of state.accessPoints) {
    if (point.auth !== null && point.auth.refreshToken !== "") {
      taken.push({ id: point.id, name: point.name, auth: point.auth });
    }
    point.auth = null;
  }
  return taken;
}

/** Resolves once no replacing import holds the sign-ins it took out: they are back in their services, or gone for good. */
let signInsHeld: Promise<void> = Promise.resolve();

/**
 * The sign-ins a reset ends: those taken from memory, which are the newest, and those in storage of a service whose
 * sign-in memory did not hold (a state that did not load, a sign-out whose write failed). A stored token that memory
 * has renewed since was replaced by the renewal and is not posted again.
 */
function sessionsToEnd(live: readonly Session[], stored: readonly Session[]): Session[] {
  const liveIds = new Set(live.map((session) => session.id));
  const liveTokens = new Set(live.map((session) => session.auth.refreshToken));
  return [...live, ...stored.filter((session) => !liveIds.has(session.id) && !liveTokens.has(session.auth.refreshToken))];
}

/** Ends the sessions and names the services whose end OpenAI did not confirm. */
async function revokeAll(sessions: readonly { name: string; auth: Pick<ChatGptAuth, "clientId" | "refreshToken"> | null }[]): Promise<string[]> {
  const confirmed = await Promise.all(sessions.map((session) => revoke(session.auth).catch(() => false)));
  return sessions.filter((_session, index) => confirmed[index] !== true).map((session) => session.name);
}

// ---------------------------------------------------------------------------
// Requests from the settings page and the popup.

/** What a change of the settings starts outside them, once they are stored: the language, the lock of new mail and the check every 5 minutes. */
async function settingsTookEffect(before: Settings, settings: Settings): Promise<void> {
  if (settings.language !== before.language) {
    // The menu and the button speak the new language at once. Open pages draw themselves anew.
    await useLanguage(settings.language);
    await setupMenus().catch((error: unknown) => console.error("Block Spam: the context menu could not be created", error));
    requestAttention("badge");
  }
  if (!settings.lockNewMail && before.lockNewMail) {
    void unlockUnwanted();
  }
  if (settings.periodicCheck !== before.periodicCheck) {
    await syncAlarm();
    if (settings.periodicCheck) {
      // Switched on again: what the time without it left unchecked is checked now, not in 5 minutes.
      requestTick();
    }
  }
}

/** The definition of a service as a page sends it, checked field by field before anything happens. */
function asDefinition(value: unknown): AccessPointDefinition {
  const record = asRecord(value, "definition");
  return {
    type: asOneOf(record.type, ACCESS_POINT_TYPES, "definition.type"),
    name: asString(record.name, "definition.name"),
    enabled: asBoolean(record.enabled, "definition.enabled"),
    endpoint: asString(record.endpoint, "definition.endpoint"),
    model: asString(record.model, "definition.model"),
    ...(record.effort === undefined ? {} : { effort: asOneOf(record.effort, EFFORTS, "definition.effort") }),
  };
}

/** The stored service an edit started from, as a page sends it: what it is, its name, its address, its model and its effort. */
function asBase(value: unknown): Pick<AccessPointDefinition, "type" | "name" | "endpoint" | "model" | "effort"> {
  const record = asRecord(value, "base");
  return {
    type: asOneOf(record.type, ACCESS_POINT_TYPES, "base.type"),
    name: asString(record.name, "base.name"),
    endpoint: asString(record.endpoint, "base.endpoint"),
    model: asString(record.model, "base.model"),
    ...(record.effort === undefined ? {} : { effort: asOneOf(record.effort, EFFORTS, "base.effort") }),
  };
}

/** True while a service still holds what an edit started from. */
function sameBase(point: AccessPoint, base: Pick<AccessPointDefinition, "type" | "name" | "endpoint" | "model" | "effort">): boolean {
  return point.type === base.type && point.name === base.name && point.endpoint === base.endpoint && point.model === base.model && point.effort === base.effort;
}

function asId(value: unknown, path: string): string {
  const id = asString(value, path);
  if (id === "") {
    throw new ValidationError(`${path}: expected an id`);
  }
  return id;
}

function asIdOrNull(value: unknown, path: string): string | null {
  return value === null ? null : asId(value, path);
}

/** A key typed in the editor, or null when none was typed. */
function asKey(value: unknown): string | null {
  return value === null || value === undefined ? null : asString(value, "apiKey");
}

function findPoint(state: AppState, id: string): AccessPoint {
  const point = state.accessPoints.find((item) => item.id === id);
  if (point === undefined) {
    throw new Error(t("errorAccessPointGone"));
  }
  return point;
}

/** The stored service an editor edits, null for a new one. The type of a service never changes. */
function editedPoint(state: AppState, id: string | null, definition: AccessPointDefinition): AccessPoint | null {
  const existing = id === null ? null : findPoint(state, id);
  if (existing !== null && existing.type !== definition.type) {
    throw new Error(t("errorTypeChange"));
  }
  return existing;
}

/**
 * The folders of the given accounts with the roles Thunderbird gives them, and whether each is a real folder: a saved
 * search, a unified folder or a tag joins no list. An account that is gone has none.
 */
async function folderFacts(accountIds: ReadonlySet<string>): Promise<FolderFacts[]> {
  const facts: FolderFacts[] = [];
  for (const accountId of accountIds) {
    const folders = await browser.folders.query({ accountId }).catch(() => []);
    facts.push(...folders.map((folder) => folderFactsOf(accountId, folder)));
  }
  return facts;
}

/** What the settings page was asked to show. Kept until the page takes it, for a short while. */
let settingsTarget: { target: SettingsTarget; at: number } | null = null;
const SETTINGS_TARGET_MS = 30 * 1000;

/**
 * Takes a change of the lists back, key by key, but only where the key still holds what the change left there
 * (`wrote`; a key it does not name must be empty). A key changed since is left alone and counted. Without `wrote`
 * (a plain removal in the Lists pane, or a record of an earlier version) every key is taken back.
 */
function undoChanges(state: AppState, remove: readonly string[], restore: readonly Entry[], wrote: readonly Entry[] | undefined): { removed: number; restored: number; changedSince: number } {
  // The first entry of a key counts, as a search from the start would find it.
  const written = wrote === undefined ? undefined : new Map(wrote.toReversed().map((entry) => [keyOf(entry), entry]));
  const unchanged = (key: string): boolean => written === undefined || sameEntry(state.entries.get(key), written.get(key));
  let removed = 0;
  let restored = 0;
  let changedSince = 0;
  for (const key of new Set(remove)) {
    if (!unchanged(key)) {
      changedSince += 1;
    } else if (state.removeEntry(key)) {
      removed += 1;
    }
  }
  const seen = new Set<string>();
  for (const entry of restore) {
    const key = keyOf(entry);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (unchanged(key)) {
      state.restoreEntry(entry);
      restored += 1;
    } else {
      changedSince += 1;
    }
  }
  return { removed, restored, changedSince };
}

function asLogActionUndo(value: unknown): LogActionUndo {
  const record = asRecord(value, "undo");
  const move = record.move === null ? null : asRecord(record.move, "undo.move");
  return {
    accountId: asString(record.accountId, "undo.accountId"),
    messageId: asString(record.messageId, "undo.messageId"),
    ...(record.copy === undefined ? {} : { copy: asString(record.copy, "undo.copy") }),
    ...(record.also === undefined ? {} : { also: asString(record.also, "undo.also") }),
    ...asListsUndo(record),
    move:
      move === null
        ? null
        : {
            from: asFolderRef(move.from, "undo.move.from"),
            to: asFolderRef(move.to, "undo.move.to"),
            ...(move.readBefore === undefined ? {} : { readBefore: asBoolean(move.readBefore, "undo.move.readBefore") }),
          },
  };
}

type Handlers = {
  [Name in RequestName]: (
    args: Requests[Name]["request"],
    sender: tb.MessageSender,
  ) => Promise<Requests[Name]["result"]>;
};

/** How many screening folders are being made: the right to create folders goes back when none is. */
let creatingFolders = 0;

/** Makes the screening folder of an account, or takes the one of that name that exists already. */
async function createScreeningFolder(accountId: string): Promise<{ path: string }> {
  const { state } = need();
  const folderName = t("screeningFolderName");
  const folders = await browser.folders.query({ accountId });
  const inboxes = await mail.specialFolders("inbox");
  // The folder may exist already: at the top of the account, or inside the Inbox where the server allows nothing else.
  const places = screeningFolderPaths(folderName, inboxes, accountId);
  let folder = places.map((path) => folders.find((item) => item.path === path)).find((item) => item !== undefined);
  if (folder !== undefined && !state.settings.screeningFolders.some((item) => item.accountId === accountId && item.path === folder?.path)) {
    // A folder of that name that has another job already is not made the screening folder behind the user's back.
    const chosen = chosenFolders(await mail.specialFolders("sent"), inboxes, state.settings);
    if (!mayJoin("screening", folderFactsOf(accountId, folder), chosen)) {
      throw new ValidationError(`screening: ${folder.path} has another role`, "folder-role");
    }
  }
  if (folder === undefined) {
    const create = browser.folders.create;
    if (typeof create !== "function") {
      throw new Error(t("errorFolderPermission"));
    }
    const account = await browser.accounts.get(accountId);
    if (account === null) {
      throw new Error(t("errorAccountGone"));
    }
    try {
      folder = await create(account.rootFolder.id, folderName);
    } catch (error) {
      // Some servers only allow folders below the Inbox.
      const inbox = (await browser.folders.query({ accountId, specialUse: ["inbox"] }))[0];
      if (inbox === undefined) {
        throw error;
      }
      folder = await create(inbox.id, folderName);
    }
  }
  const before = state.settings;
  state.settings = {
    ...state.settings,
    screeningFolders: [...state.settings.screeningFolders.filter((item) => item.accountId !== accountId), { accountId, path: folder.path }],
  };
  // The time the folder became the screening folder is kept with it: the sweep releases only mail that arrived since.
  await state.saveSettingsChanged(before, Date.now());
  mail.resetCache();
  return { path: folder.path };
}

const handlers: Handlers = {
  async getStatus(): Promise<Status> {
    void others.look(); // One that came or went changes the storage, and with it the page.
    return {
      fatal,
      repair,
      scan: scan === null ? null : { ...scan.progress, from: scan.range.from, empty: scan.empty, emptyFolders: scan.emptyFolders },
      scanFrom: app?.state.scanFrom ?? null,
      scanComplete: app !== null && scanCovers(app.state),
      signIn: {
        url: signIn?.url ?? null,
        error: signInError,
        capture: browser.webRequest !== undefined,
        accessPointId: signIn?.accessPointId ?? null,
      },
      scoring: scoringJob !== null,
      scoringPausedUntil: app === null ? null : app.state.ceiling.pausedUntil(Date.now()),
      scoringLimit: app?.state.ceiling.pause(Date.now())?.limit ?? null,
      others: others.names(),
      unresolvedForwards: app === null ? [] : app.state.unresolvedForwards(Date.now()),
      unreadFolders: app?.state.unreadFolders ?? [],
      exclusionsUnread: await exclusionsUnread(),
      passedKnown: app !== null && !app.state.passed.isEmpty(),
      consentCarried: app === null ? false : await consentCarried(app.state),
      joinedAi: app?.state.joinedNotice ?? [],
      wish: {
        waiting: wish.waiting !== null,
        outcome: wish.outcome,
        services: wish.services?.ids ?? [],
        servicesOutcome: wish.servicesOutcome,
        noVerdict: wish.noVerdict?.action ?? null,
        noVerdictOutcome: wish.noVerdictOutcome,
      },
    };
  },

  async setProtection({ on }) {
    const { state } = need();
    await switchProtection(state, asBoolean(on, "on"));
    // Switched by hand: a wish that waited for the scan is settled by this, and what the last one came to is history.
    // AI services that wait for the scan go on waiting.
    await saveWish({ ...wish, waiting: null, outcome: null });
    return null;
  },

  async setAccountProtection({ accountId, on }) {
    const { state } = need();
    const id = asId(accountId, "accountId");
    const wanted = asBoolean(on, "on");
    // Switched on while it waits for the scan of its sent mail: the user protects it without that scan.
    const skipped = wanted && accountWaitsForScan(state.settings, id);
    // The moment is taken here: mail that arrived in an account before it was switched on again is never touched.
    // One that waits for the scan after an update is protected again from the moment it was before.
    const waited = skipped ? state.settings.accountSwitches.find((item) => item.accountId === id) : undefined;
    const since = waited?.since;
    // Protected without its scan, an account whose mail could not go to AI services before joins them: with AI services
    // off when the user does not ask them about accounts added later.
    const joins = waited !== undefined && since === undefined && neverSent(state, id);
    const kept = joinedSwitches(state, withAccountSwitch(state.settings.accountSwitches, id, wanted, since ?? Date.now(), skipped ? "skipped" : undefined), joins ? [id] : []);
    state.settings.accountSwitches = kept.switches;
    await state.saveSettings();
    if (joins) {
      // Its mail from unknown senders goes to the AI services from now on, or it is protected with the lists only.
      await announceJoined(state, [id], kept.listsOnly).catch((error: unknown) => console.warn("Block Spam: the account that joined could not be announced", error));
    }
    await coverAccounts().catch((error: unknown) => console.warn("Block Spam: the scanned accounts could not be checked", error));
    if (wanted) {
      // As when protection goes on: the sweep left the screening folder of the account out while it was switched off.
      state.whiteAdded = true;
      requestTick();
    }
    return null;
  },

  async setAccountAi({ accountId, on }) {
    const { state } = need();
    const id = asId(accountId, "accountId");
    state.settings.accountSwitches = withAccountAi(state.settings.accountSwitches, id, asBoolean(on, "on"));
    await state.saveSettings();
    return null;
  },

  async protectAfterScan() {
    const { state, engine } = need();
    if (state.settings.protection) {
      return null;
    }
    await waitForScan(engine, (running) => ({ ...wish, waiting: { from: running?.from ?? null, to: running?.to ?? null }, outcome: null }));
    return null;
  },

  async clearProtectionWish() {
    await saveWish({ ...wish, waiting: null, outcome: null });
    return null;
  },

  async clearJoinedAi() {
    await need().state.clearJoinedNotice();
    return null;
  },

  async enableAfterScan({ id }) {
    const { state, engine } = need();
    await serviceAfterScan(state, engine, findPoint(state, asString(id, "id")));
    return null;
  },

  async clearServiceWish({ id }) {
    // With a service: "Don't switch on", or its outcome was dismissed. Without one: what the last wish came to was seen.
    await saveWish(
      id === null
        ? { ...wish, servicesOutcome: null }
        : { ...wish, services: withoutService(wish.services, asString(id, "id")), servicesOutcome: withoutService(wish.servicesOutcome, asString(id, "id")) },
    );
    return null;
  },

  async noVerdictAfterScan({ action }) {
    const { state, engine } = need();
    const choice = asOneOf<MovingAction>(action, ["junk", "screening"], "action");
    if (!scanStillNeeded(state)) {
      // Nothing is left to wait for: the choice takes effect at once.
      state.settings.noVerdictAction = choice;
      await state.saveSettings();
      await saveWish({ ...wish, noVerdict: null, noVerdictOutcome: null });
      return null;
    }
    await waitForScan(engine, (running) => ({ ...wish, noVerdict: { from: running?.from ?? null, to: running?.to ?? null, action: choice }, noVerdictOutcome: null }));
    return null;
  },

  async clearNoVerdictWish() {
    await saveWish({ ...wish, noVerdict: null, noVerdictOutcome: null });
    return null;
  },

  async updateSettings({ patch }) {
    const { state } = need();
    asRecord(patch, "patch");
    const lists = (settings: typeof state.settings) => [settings.sentFoldersAdded, settings.monitoredFoldersAdded, settings.screeningFolders];
    let next = applySettingsPatch(state.settings, patch);
    if (JSON.stringify(lists(next.settings)) !== JSON.stringify(lists(state.settings))) {
      // The menus of the page offer only folders that can be right in their list. The rule holds here too. A patch
      // replaces whole lists, so the folders it can add are known now, and their accounts are read first; then the
      // patch is applied to the settings as they are now and checked, with no await before the write, so that a change
      // made meanwhile (protection, an account switched) is kept, never put back to what it was.
      const [facts, sentDefaults, inboxes] = await Promise.all([
        folderFacts(new Set(lists(next.settings).flat().map((folder) => folder.accountId))),
        mail.specialFolders("sent"),
        mail.specialFolders("inbox"),
      ]);
      next = applySettingsPatch(state.settings, patch);
      const refused = refusedFolders(state.settings, next.settings, facts, sentDefaults, inboxes);
      if (refused.length > 0) {
        throw new ValidationError(`folders: not possible in this list: ${refused.map(folderKey).join(", ")}`, "folder-role");
      }
    }
    const { settings, invalid } = next;
    const sentChanged = JSON.stringify([settings.sentFoldersAdded, settings.sentFoldersRemoved]) !== JSON.stringify([state.settings.sentFoldersAdded, state.settings.sentFoldersRemoved]);
    const before = state.settings;
    state.settings = settings;
    // A change of the settings of forwarded mail answers the warning about forwards sent without their original sender.
    // A screening folder chosen now counts from now: the sweep leaves the messages it holds already where they are.
    await state.saveSettingsChanged(before, Date.now());
    // How many messages a screening folder chosen now holds already, so that the menu can say that they stay there.
    const screeningHeld: { accountId: string; path: string; count: number }[] = [];
    for (const folder of newScreeningFolders(before, settings)) {
      const count = await mail.messageCount(folder).catch(() => null);
      if (count !== null && count > 0) {
        screeningHeld.push({ ...folder, count });
      }
    }
    if (sentChanged) {
      // A Sent folder that no scan read is scanned before its account is protected again.
      await coverAccounts().catch((error: unknown) => console.warn("Block Spam: the scanned accounts could not be checked", error));
    }
    await settingsTookEffect(before, settings);
    if ("noVerdictAction" in asRecord(patch, "patch") && (wish.noVerdict !== null || wish.noVerdictOutcome !== null)) {
      // Chosen by hand: a choice that waited for the scan is settled by this, and what the last one came to is history.
      await saveWish({ ...wish, noVerdict: null, noVerdictOutcome: null });
    }
    return { invalid, screeningHeld };
  },

  async addEntry(args) {
    const { state, engine } = need();
    const accounts = await mail.accounts();
    const own = (await mail.identities()).map((identity) => identity.email);
    const entry = manualEntry(
      args,
      accounts.map((account) => account.id),
      ownDomains(own, state.publicDomains),
      new Set(own.flatMap((address) => normalizeAddress(address) ?? [])),
    );
    const key = keyOf(entry);
    const previous = state.entries.get(key);
    const held = state.entriesAt([key]);
    const result = state.addEntry(entry, Date.now());
    // How the page takes the add back exactly: a new entry is removed, one that was moved or marked as made by hand is put back as it was.
    // `wrote` is what the add left: Undo changes the key only while it still holds that. Both are copies read in the
    // same turn as the add, so that a change made while it is stored or the screening folders are swept stays.
    const undo = {
      remove: result === "added" ? [key] : [],
      restore: previous !== undefined && (result === "moved" || result === "source-updated") ? [{ ...previous }] : [],
      wrote: writtenAt(state.entries, { remove: [key], restore: [] }),
    };
    await state.saveEntriesOrPutBack(held);
    await engineJob(() => engine.sweepIfNeeded());
    return { value: entry.value, list: entry.list, result, undo };
  },

  async removeEntries({ keys: rawKeys, wrote: rawWrote }) {
    const { state } = need();
    const keys = asArray(rawKeys, "keys", asString);
    // For an Undo: what the change left under these keys. A key that holds something else now is left alone.
    const wrote = rawWrote === undefined ? undefined : asArray(rawWrote, "wrote", validateEntry);
    const held = state.entriesAt(keys);
    const undone = undoChanges(state, keys, [], wrote);
    await state.saveEntriesOrPutBack(held);
    return { removed: undone.removed, changedSince: undone.changedSince };
  },

  async restoreEntries({ entries, wrote: rawWrote }) {
    const { state, engine } = need();
    const restore = asArray(entries, "entries", validateEntry);
    // For an Undo: what the change left under these keys (none for a removal). A key that holds something else now is left alone.
    const wrote = rawWrote === undefined ? undefined : asArray(rawWrote, "wrote", validateEntry);
    const held = state.entriesAt(restore.map(keyOf));
    const undone = undoChanges(state, [], restore, wrote);
    await state.saveEntriesOrPutBack(held);
    await engineJob(() => engine.sweepIfNeeded());
    return { restored: undone.restored, changedSince: undone.changedSince };
  },

  async logAction({ entry: raw, action }) {
    const { engine } = need();
    const entry = validateLogEntry(raw, "entry");
    if (!isLogAction(action)) {
      throw new ValidationError("action: expected trust or block");
    }
    // Only what the row offers: a row whose message only moves (its From failed, or its headers could not be read)
    // never lists anybody, whatever a page sends.
    if (!offersAction(entry, action)) {
      throw new ValidationError("action: not one this decision offers");
    }
    return engineJob(() => engine.runLogAction(entry, action));
  },

  async undoLogAction({ undo: raw }) {
    const { engine } = need();
    const undo = asLogActionUndo(raw);
    return engineJob(() => engine.undoLogAction(undo));
  },

  async startScan({ from: rawFrom, to: rawTo }) {
    const { engine } = need();
    const from = asScanDate(rawFrom, "from");
    const to = asScanDate(rawTo, "to");
    if (from !== null && to !== null && from >= to) {
      throw new ValidationError("to: the end date must come after the start date");
    }
    if (scan?.progress.running === true) {
      throw new Error(t("errorScanRunning"));
    }
    if (wish.outcome !== null || wish.servicesOutcome !== null || wish.noVerdictOutcome !== null) {
      // What the last wish came to is history once the next scan starts.
      await saveWish({ ...wish, outcome: null, servicesOutcome: null, noVerdictOutcome: null });
    }
    beginScan(engine, from, to);
    return null;
  },

  async cancelScan() {
    if (scan !== null) {
      scan.cancelled = true;
    }
    return null;
  },

  async createScreeningFolder({ accountId: rawAccountId }) {
    const accountId = asString(rawAccountId, "accountId");
    // The page asked for the right to create folders for this click: it goes back once no folder is being made.
    creatingFolders += 1;
    try {
      return await createScreeningFolder(accountId);
    } finally {
      creatingFolders -= 1;
      if (creatingFolders === 0) {
        const granted = await browser.permissions.getAll().catch(() => null);
        if (granted?.permissions?.includes("accountsFolders") === true) {
          await giveBack({ permissions: ["accountsFolders"] });
        }
      }
    }
  },

  async saveAccessPoint(args) {
    const { state } = need();
    const id = asIdOrNull(args.id, "id");
    const definition = normalizeDefinition(asDefinition(args.definition));
    const newKey = asKey(args.apiKey);
    // The destination the editor's consent dialog named, or that was agreed to before: only from the editor's Save.
    const agreed = args.approved === undefined || args.approved === null ? null : asString(args.approved, "approved");
    const base = args.base === undefined || args.base === null ? null : asBase(args.base);
    const keep = asKept(args.keep);
    const editor = args.editor === undefined ? null : asString(args.editor, "editor");
    // Checked and staged once the edits before it are stored, on what they left.
    return editServices(async () => {
      const existing = editedPoint(state, id, definition);
      // An edit of a service that was changed since the page read it (in another window, by an import) is stale: none
      // of it is applied. The agreement is the destination of what is saved, never of another one.
      if ((existing !== null && (base === null || !sameBase(existing, base))) || (agreed !== null && agreed !== destinationOf(definition))) {
        throw new Error(t("errorServiceChanged"));
      }
      if (existing === null && definition.type === "chatgpt") {
        throw new Error(t("errorChatgptNeedsSignIn"));
      }
      // A stored key stays with the origin it was entered for, and a new address holds no secret.
      const apiKey = keyFor(existing, definition.endpoint, newKey);
      const problems = saveProblems(definition, existing, newKey);
      if (problems.length > 0) {
        throw new Error(problems.map((problem) => tCode("problem", problem)).join(" "));
      }
      let saved: AccessPoint;
      if (existing === null) {
        const point = newAccessPoint(crypto.randomUUID(), definition, apiKey);
        await saveStaged(state, [...state.accessPoints, point], agreed, () => {
          state.accessPoints.push(point);
        });
        saved = point;
      } else {
        // Editing an access point clears "needs attention", either hold and the cool-down. The editor has no switch: the
        // service stays switched on or off as it is when the Save is stored, also when the scan switched it on while the
        // editor was open. The output cap belongs to the address and the model: a new one of either is tested again,
        // right after this Save. The service in use is changed only once the write succeeded, in place, so that a
        // renewal of its sign-in that runs meanwhile keeps what it renewed.
        const capKept = existing.endpoint === definition.endpoint && existing.model === definition.model;
        const keyKept = existing.apiKey === apiKey;
        const cleared = (point: AccessPoint): void => {
          Object.assign(point, definition, { enabled: existing.enabled, apiKey, needsAttention: false, cooldownUntil: 0, lastError: "" });
          delete point.hold;
          // The answers counted for the check of a service that calls every email spam were of the service before: the
          // test right after this Save scores both samples anyway.
          delete point.spamStreak;
          if (definition.effort === undefined) {
            delete point.effort;
          }
          if (!capKept || !keyKept) {
            // Another key can have other models.
            delete point.newest;
          }
          if (!capKept) {
            delete point.outputCap;
          }
        };
        const staged: AccessPoint = { ...existing };
        cleared(staged);
        await saveStaged(state, state.accessPoints.map((point) => (point === existing ? staged : point)), agreed, () => cleared(existing));
        saved = existing;
      }
      // Saved: what the editor held for the addresses it tried before is not held any more. A service that moved to
      // another host gives the old one back, unless another service still needs it, and so does every other host
      // nothing needs any more.
      if (editor !== null) {
        editorHolds.delete(editor);
      }
      await releaseUnneededHosts(state.accessPoints, keep);
      return { id: saved.id };
    });
  },

  async setAccessPointEnabled(args) {
    const { state } = need();
    const id = asId(args.id, "id");
    const enabled = asBoolean(args.enabled, "enabled");
    const keep = asKept(args.keep);
    const point = findPoint(state, id);
    const switched = await editServices(() => switchService(state, findPoint(state, id), enabled));
    await releaseUnneededHosts(state.accessPoints, keep);
    if (switched) {
      // Switched by hand: a service that waited for the scan is settled by this, and what its wish came to is history.
      await settleServiceWish(point.id);
    }
    return null;
  },

  async removeAccessPoint(args) {
    const { state } = need();
    const id = asId(args.id, "id");
    const keep = asKept(args.keep);
    findPoint(state, id);
    const point = await editServices(async () => {
      const removed = findPoint(state, id);
      // Cleared before revoking, so that a token refresh still running is not installed. The session goes into the
      // private record in the same write as the services without this one, and stays there until OpenAI confirms its end.
      const auth = removed.auth;
      removed.auth = null;
      state.accessPoints = state.accessPoints.filter((item) => item.id !== id);
      revocations = keptWith(id, removed.name, auth);
      await state.saveAccessPoints({ [KEY_PENDING_REVOCATIONS]: revocations });
      return removed;
    });
    await settleServiceWish(id);
    // A sign-in started again for this service ends with it.
    await cancelSignInOf([id]);
    await endKeptSessions((item) => item.id === id);
    // A renewal that ran meanwhile got a session of its own: it is ended and kept the same way (endRenewedSession).
    await settleRefreshOf(id);
    const revocationConfirmed = !revocations.some((item) => item.id === id);
    await syncApprovals(state.accessPoints);
    await releaseHosts((requiredOrigins(point) ?? []).filter((origin) => !keep.includes(origin)), state.accessPoints);
    await releaseUnneededHosts(state.accessPoints, keep);
    await releaseMailConsent(state);
    return { revocationConfirmed };
  },

  async giveBackHosts(args) {
    const { state } = need();
    const origins = asArray(args.origins, "origins", asString).filter(isServicePattern);
    const editor = args.editor === undefined ? null : asString(args.editor, "editor");
    if (editor !== null) {
      editorHolds.delete(editor);
    }
    // An editor closed without saving: every host it agreed to goes back unless a service, another open editor or a
    // running sign-in needs it.
    await releaseHosts(origins, state.accessPoints);
    if (editorHolds.size === 0) {
      // An abandoned first setup also leaves the permission to send mail, and a sign-in that never started its
      // webRequest: they go back when no service, editor or sign-in needs them.
      await releaseSignInAccess();
      await releaseMailConsent(state);
    }
    return null;
  },

  async holdHosts(args) {
    need();
    const editor = asString(args.editor, "editor");
    const origins = asArray(args.origins, "origins", asString).filter(isServicePattern);
    editorHolds.delete(editor);
    editorHolds.set(editor, new Set(origins));
    for (const oldest of [...editorHolds.keys()].slice(0, Math.max(0, editorHolds.size - EDITOR_HOLDS_LIMIT))) {
      editorHolds.delete(oldest);
    }
    return null;
  },

  async declineMailConsent() {
    const { state } = need();
    const granted = await browser.permissions.getAll().catch(() => null);
    const collection = granted?.data_collection;
    if (granted !== null && (!Array.isArray(collection) || DATA_COLLECTION.every((name) => collection.includes(name)))) {
      // Thunderbird asks for no such permissions here, or grants both by now: the answer withdrew nothing.
      return null;
    }
    // Declined in Thunderbird's own prompt: the consent given in Block Spam before Thunderbird asked counts no more.
    // From now on both permissions are needed, as on a new installation, and the services say how to allow them again.
    await setConsentBeforePrompt(false);
    let changed = false;
    for (const point of state.accessPoints) {
      // A hold after an answer that asked to use a tool stays as it is: it gets no mail either, until it is saved.
      if (!onToolHold(point) && (!point.needsAttention || point.lastError !== DIAGNOSTICS.consentWithdrawn)) {
        point.needsAttention = true;
        point.lastError = DIAGNOSTICS.consentWithdrawn;
        changed = true;
      }
    }
    if (changed) {
      await state.saveAccessPoints();
    }
    return null;
  },

  async moveAccessPoint(args) {
    const { state } = need();
    const id = asId(args.id, "id");
    const direction = asNumber(args.direction, "direction");
    if (direction !== -1 && direction !== 1) {
      throw new ValidationError("direction: expected -1 or 1");
    }
    await editServices(async () => {
      /** The services with this one moved by one place, or null when it cannot move that way. */
      const moved = (points: readonly AccessPoint[]): AccessPoint[] | null => {
        const index = points.findIndex((item) => item.id === id);
        const target = index + (direction < 0 ? -1 : 1);
        const moving = points[index];
        const other = points[target];
        if (index < 0 || moving === undefined || other === undefined) {
          return null;
        }
        const next = [...points];
        next[index] = other;
        next[target] = moving;
        return next;
      };
      const next = moved(state.accessPoints);
      if (next !== null) {
        // Staged like a Save: the order mail goes by changes only once the write succeeded.
        await saveStaged(state, next, null, () => {
          state.accessPoints = moved(state.accessPoints) ?? state.accessPoints;
        });
      }
    });
    return null;
  },

  async testAccessPoint(args) {
    const { state, engine } = need();
    const point = findPoint(state, asId(args.id, "id"));
    return withKeepAlive(() => engine.testAccessPoint(point));
  },

  async listModelsFor(args) {
    const { state, ai } = need();
    const id = asIdOrNull(args.id, "id");
    const definition = normalizeDefinition(asDefinition(args.definition));
    const newKey = asKey(args.apiKey);
    const existing = editedPoint(state, id, definition);
    if (definition.type === "chatgpt") {
      // The models of a ChatGPT plan belong to its sign-in, which only a stored service has.
      if (existing === null) {
        throw new Error(t("errorChatgptNeedsSignIn"));
      }
      return withKeepAlive(() => ai.listModels(existing));
    }
    // Never stored: only this request sees the key that is being typed. The stored key goes only to its own origin.
    const point = newAccessPoint(existing?.id ?? "unsaved", definition, keyFor(existing, definition.endpoint, newKey));
    return withKeepAlive(() => ai.listModels(point));
  },

  async startSignIn(args, sender) {
    const { state } = need();
    const accessPointId = asIdOrNull(args.accessPointId, "accessPointId");
    const openTab = asBoolean(args.openTab, "openTab");
    const afterScan = args.afterScan === undefined || args.afterScan === null ? null : asBoolean(args.afterScan, "afterScan");
    const point = accessPointId === null ? null : findPoint(state, accessPointId);
    if (point !== null && point.type !== "chatgpt") {
      throw new Error(t("errorAccessPointGone"));
    }
    // The new attempt needs what the old one had: nothing is given back. The old one ends here, one still being
    // opened included, and this one is registered before anything is awaited: cancelling, another attempt, removing
    // its service and Reset end it while it is opened.
    const replaced = signIn !== null ? clearSignIn(true, false) : null;
    const attempt = { turn: (signInTurn += 1), accessPointId };
    opening = attempt;
    /** True once the attempt was ended while it was opened: it opens nothing more, and stores nothing. */
    const over = (): boolean => signInTurn !== attempt.turn;
    const ended = (): Error => new Error(t("signInNoneInProgress"));
    try {
      await replaced;
      if (over()) {
        throw ended();
      }
      const auth = point?.auth ?? null;
      const { url, shareUrl, pending } = await beginSignIn({
        // Each service has its own host id, made at its first sign-in. One registered before kept the profile's.
        hostId: auth === null ? newHostId() : auth.hostId !== undefined && auth.hostId !== "" ? auth.hostId : state.hostId,
        returning: auth === null ? null : { clientId: auth.clientId, subject: auth.subject, email: auth.email, idToken: auth.idToken },
        accessPointId,
        now: Date.now(),
      });
      if (over()) {
        throw ended();
      }
      if (openTab) {
        const windowId = sender.tab?.windowId;
        // "relaxed" keeps the whole sign-in, including the redirect, inside the tab.
        const tab = await browser.tabs
          .create(windowId === undefined ? { url, linkHandler: "relaxed" } : { url, windowId, linkHandler: "relaxed" })
          .catch((error: unknown) => {
            console.warn("Block Spam: the sign-in tab could not be opened", error);
            return null;
          });
        if (over()) {
          // Ended while the tab opened: the tab of an attempt that is over closes again.
          if (tab?.id !== undefined) {
            await browser.tabs.remove(tab.id).catch(() => undefined);
          }
          throw ended();
        }
        pending.tabId = tab?.id ?? null;
      }
      // Stored and shown for "Copy" and "Open in my browser": the address without the hints that name the account.
      // From here on it is the sign-in in progress, with nothing awaited before: whatever ends it now finds it.
      opening = null;
      signIn = { ...pending, url: shareUrl, afterScan: afterScan === true ? true : afterScan === false ? false : null };
      if (afterScan === true && accessPointId === null && scanStillNeeded(state) && scan?.progress.running !== true) {
        // "Scan first" was the answer: the scan starts now, and the new service follows it when the sign-in is complete.
        beginScan(need().engine, null, null);
      }
      signInError = "";
      ensureRedirectListener();
      watchSignIn(signIn);
      // A clearSignIn from here on removes what this stores after it: the writes are made in order.
      await store.set({ [KEY_PENDING_SIGN_IN]: signIn });
      return { url: shareUrl };
    } finally {
      if (opening === attempt) {
        opening = null;
      }
    }
  },

  async finishSignIn(args) {
    await finishSignIn(asString(args.url, "url"));
    return null;
  },

  async cancelSignIn() {
    signInError = "";
    await clearSignIn(true);
    return null;
  },

  async signOut(args) {
    const { state } = need();
    const point = findPoint(state, asId(args.id, "id"));
    // Taken out of the service before anything is awaited: a request prepared with it never starts (see
    // requestAnswer in ai/chatgpt.ts), and a token refresh still running is not installed but ends its session.
    const auth = point.auth;
    if (auth !== null) {
      point.auth = signedOut(auth);
    }
    // A hold after an answer that asked to use a tool stays until the service is saved, also across a new sign-in, and
    // so does the hold of a service that scored a normal customer email as spam. Any other hold is the sign-in's now:
    // signing in again clears it.
    const needsSignIn = (): void => {
      if (!onToolHold(point) && !onAllSpamHold(point)) {
        point.lastError = "";
        delete point.hold;
      }
      point.needsAttention = true;
    };
    needsSignIn();
    // The session is kept in the private record, in the same write as the service without it, until OpenAI confirms
    // that it ended: Sign out again and the next start try it again, also when this write fails.
    revocations = keptWith(point.id, point.name, auth);
    await cancelSignInOf([point.id]);
    // Stored after the edits of the services before it, with the record as it is then: a Save that was being stored
    // meanwhile cleared what the service needs, which it needs again.
    await editServices(async () => {
      needsSignIn();
      await state.saveAccessPoints({ [KEY_PENDING_REVOCATIONS]: revocations });
    });
    await endKeptSessions((item) => item.id === point.id);
    // A renewal that ran meanwhile got a session of its own: it is ended and kept the same way (endRenewedSession).
    await settleRefreshOf(point.id);
    // Confirmed only when OpenAI confirmed the end of every session of this service, also of one an earlier Sign out kept.
    return { revocationConfirmed: !revocations.some((item) => item.id === point.id) };
  },

  async clearLog({ passed }) {
    const { state } = need();
    // The last command goes with every Clear; the senders whose mail passed only when the user ticked that in the dialog.
    await state.clearLog({ passed: passed === true });
    return null;
  },

  async exportData() {
    const { state } = need();
    return buildExport(state, await mail.accounts(), Date.now());
  },

  async importData({ file, mode }) {
    const { state, engine } = need();
    const how = asOneOf(mode, ["merge", "replace"] as const, "mode");
    const accounts = await mail.accounts();
    const folders = new Set<string>();
    const facts: FolderFacts[] = [];
    for (const account of accounts) {
      for (const folder of await browser.folders.query({ accountId: account.id })) {
        folders.add(folderKey({ accountId: account.id, path: folder.path }));
        // A folder that is no real folder (a saved search, say) is refused, as the settings page does not offer it.
        facts.push(folderFactsOf(account.id, folder));
      }
    }
    const [sentDefaults, inboxes, identities] = await Promise.all([mail.specialFolders("sent"), mail.specialFolders("inbox"), mail.identities()]);
    // Staged on a copy, taken as the live state only once everything is checked and written.
    const staged = { settings: state.settings, entries: new Map(state.entries), accessPoints: [...state.accessPoints] };
    const previous = [...state.accessPoints];
    const settingsBefore = state.settings;
    const movedBefore = state.settings.noVerdictAction !== "leave";
    let report;
    try {
      report = applyImport(staged, file, how, {
        accounts,
        folders,
        folderFacts: facts,
        sentDefaults,
        inboxes,
        publicDomains: state.publicDomains,
        identities: identities.map((identity) => identity.email),
        publicDomainsOf: (settings) => buildPublicDomains(BUNDLED_PUBLIC_DOMAINS, settings.publicDomainsAdded, settings.publicDomainsRemoved),
        now: Date.now(),
        newId: () => crypto.randomUUID(),
        checkAccessPoint: checkImportedDefinition,
        routeOf,
        needsSecret: (definition) => {
          const endpoint = validateEndpoint(definition.endpoint);
          return (
            definition.type === "chatgpt" ||
            KEY_REQUIRED_TYPES.includes(definition.type) ||
            (definition.type !== "claude-code" && !(endpoint.ok && isLoopbackHost(endpoint.url.hostname)))
          );
        },
      });
    } catch (error) {
      // The page says in the user's language that the file is not valid, and adds the detail.
      throw error instanceof ValidationError && error.code === "" ? new ValidationError(error.message, "import-invalid") : error;
    }
    // A replacing file brings what its scans read, for the accounts and Sent folders found here. A merge never marks
    // anything as scanned: lists from someone else say nothing about the sent mail here.
    const scanned = report.scanned ?? undefined;
    let servicesOff = 0;
    let noVerdictKept = false;
    /** The replaced ChatGPT services whose end of session OpenAI did not confirm. */
    let unconfirmed: string[] = [];
    if (report.mode === "replace") {
      // An account that the file's scans did not read waits for its own scan and is not protected before. Without
      // any scan in the file, nobody is learned.
      const covered = (scanned ?? []).length > 0;
      if (state.settings.protection && !covered) {
        // Protection is on and nobody was learned: an imported service that is switched on would get mail from
        // people the user writes to without having been asked. It arrives switched off, and the report says so.
        for (const point of staged.accessPoints.filter((item) => item.enabled)) {
          point.enabled = false;
          servicesOff += 1;
        }
        if (!movedBefore && staged.settings.noVerdictAction !== "leave") {
          // The same for a choice of the file that would start moving mail without a verdict: mail from people the
          // user writes to would be moved without the question having been asked. It stays where it is, and the report says so.
          staged.settings = { ...staged.settings, noVerdictAction: "leave" };
          noVerdictKept = true;
          // Then nothing starts moving: the report says that it stays where it is instead.
          report.movesMail = null;
        }
      }
    }
    // A merge can be taken back: what it added and what it moved is kept until the next import.
    const { undo, ...summary } = report;
    const undoId = undo === null ? null : crypto.randomUUID();
    // Replace takes the sign-ins out of the services it replaces right before the file is stored, with nothing awaited
    // in between, as signing out and removing a service do: a request prepared with one never starts, and a renewal
    // still running ends the session it gets, once the file is stored. A file that is refused has changed nothing by then.
    const replaced = report.mode === "replace" ? state.accessPoints.map((point) => ({ point, auth: point.auth })) : [];
    const sessions = report.mode === "replace" ? takeSignIns(state) : [];
    // A renewal that gets its answer meanwhile waits for what becomes of the file: its token is the only one that works.
    let known: () => void = () => undefined;
    if (sessions.length > 0) {
      signInsHeld = new Promise((resolve) => (known = resolve));
    }
    // Their sessions go into the private record in the same write, as when a service is removed, until OpenAI
    // confirms their end.
    for (const session of sessions) {
      revocations = keptWith(session.id, session.name, session.auth);
    }
    const kept = sessions.length === 0 ? {} : { [KEY_PENDING_REVOCATIONS]: revocations };
    try {
      // One write: a failed one leaves the old configuration whole.
      await state.commit(scanned === undefined ? staged : { ...staged, scanned }, Date.now(), undo === null ? kept : { ...kept, [KEY_LAST_IMPORT]: { id: undoId, ...undo } });
    } catch (error) {
      // Nothing was replaced: each sign-in goes back to its service, unless something changed it meanwhile, and its
      // session is not to be ended.
      for (const { point, auth } of replaced) {
        if (point.auth === null) {
          point.auth = auth;
        }
      }
      const taken = new Set(sessions.map((session) => session.auth.refreshToken));
      revocations = revocations.filter((item) => !taken.has(item.refreshToken));
      known();
      if (sessions.length > 0) {
        // Something else may have stored the services meanwhile, without their sign-ins. When this write fails too, the
        // sign-ins are kept in memory and stored with the next change of a service.
        await state.saveAccessPoints().catch((failure: unknown) => console.warn("Block Spam: the sign-ins could not be stored again", failure));
      }
      throw error;
    }
    known();
    // The import is stored: from here on a step that fails is in the console, and the page still gets the result and
    // its Undo, so that what was changed is said. Each step runs whatever became of the one before.
    const afterImport = async (what: string, step: () => Promise<unknown>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        console.warn(`Block Spam: after the import, ${what} failed`, error);
      }
    };
    if (undo === null) {
      await afterImport("forgetting the earlier import", () => store.remove([KEY_LAST_IMPORT]));
    }
    if (report.mode === "replace") {
      // The services that waited for the scan are gone with the replaced ones, and a choice that waited is settled by the settings of the file.
      if (wish.services !== null || wish.servicesOutcome !== null || wish.noVerdict !== null || wish.noVerdictOutcome !== null) {
        await afterImport("settling what waited for the scan", () => saveWish({ ...wish, services: null, servicesOutcome: null, noVerdict: null, noVerdictOutcome: null }));
      }
      // The replaced ChatGPT sign-ins are gone: end their sessions. A renewal that ran meanwhile got a session of its
      // own: it is ended too. Said after the import, as when one service is removed: the sign-in is gone here, the
      // session may not be.
      await afterImport("ending the replaced sign-ins", async () => {
        const ids = new Set(sessions.map((session) => session.id));
        await endKeptSessions((item) => ids.has(item.id));
        for (const session of sessions) {
          await settleRefreshOf(session.id);
        }
        unconfirmed = [...new Set(revocations.filter((item) => ids.has(item.id)).map((item) => item.name))];
      });
      // A sign-in started again for a replaced service ends with it.
      await afterImport("ending a sign-in of a replaced service", () => cancelSignInOf(previous.map((point) => point.id)));
      // The hosts of the replaced services go back, unless a service of the committed file needs them.
      await afterImport("giving back the hosts", () => releaseHosts(previous.flatMap((point) => requiredOrigins(point) ?? []), state.accessPoints));
      // The agreements to the routes of the replaced services go with them: an imported service at such a route asks again.
      await afterImport("forgetting the agreements", () => syncApprovals(state.accessPoints));
      await afterImport("giving back the permission to send mail", () => releaseMailConsent(state));
      await afterImport("checking the scanned accounts", () => coverAccounts());
      await afterImport("putting the settings into effect", () => settingsTookEffect(settingsBefore, state.settings));
    }
    await afterImport("the sweep of the screening folders", () => engineJob(() => engine.sweepIfNeeded()));
    // Counts, and the first skipped items only: a file can skip many thousands.
    // Once a replaced sign-in ended, the report says that the login on OpenAI's own page stays in Thunderbird, as Reset does.
    const signInsEnded = sessions.length > 0 || unconfirmed.length > 0;
    return { ...summary, ...firstSkipped(summary.skipped), undoId, servicesOff, noVerdictKept, unconfirmed, signInsEnded };
  },

  async undoImport({ id }) {
    const { state, engine } = need();
    const raw = (await browser.storage.local.get(KEY_LAST_IMPORT))[KEY_LAST_IMPORT];
    let stored: { id: string; remove: string[]; restore: Entry[]; wrote: Entry[] | undefined };
    try {
      const record = asRecord(raw, "lastImport");
      stored = {
        id: asString(record.id, "lastImport.id"),
        remove: asArray(record.remove, "lastImport.remove", asString),
        restore: asArray(record.restore, "lastImport.restore", validateEntry),
        // A record of an earlier version has none: every key is taken back.
        wrote: record.wrote === undefined ? undefined : asArray(record.wrote, "lastImport.wrote", validateEntry),
      };
    } catch {
      throw new ValidationError("undo: there is no import to take back", "undo-gone");
    }
    if (stored.id !== asString(id, "id")) {
      throw new ValidationError("undo: another import was made since", "undo-gone");
    }
    const held = state.entriesAt([...stored.remove, ...stored.restore.map(keyOf)]);
    const undone = undoChanges(state, stored.remove, stored.restore, stored.wrote);
    // One write: the lists as they were and the record, consumed. When it fails, the lists are put back and the record
    // stays, so that Undo can be pressed again, also after a restart.
    await state.saveEntriesOrPutBack(held, { [KEY_LAST_IMPORT]: null });
    await engineJob(() => engine.sweepIfNeeded());
    return { removed: undone.removed, restored: undone.restored, changedSince: undone.changedSince };
  },

  async forgetImport() {
    await store.remove([KEY_LAST_IMPORT]);
    return null;
  },

  async resetData() {
    if (resetting) {
      throw new Error(t("errorNotReady"));
    }
    // A reset is final: from here on no new work starts, and the old state writes nothing any more, so that a scan,
    // a test, live learning or a token refresh still running cannot bring back what is deleted.
    resetting = true;
    resets += 1;
    let unconfirmed: string[] = [];
    let kept: string[] | null = [];
    /** A ChatGPT sign-in was ended: the page then says that the login on OpenAI's own page stays in Thunderbird. */
    let signInsEnded = false;
    try {
      // The sign-ins end first, before anything is awaited: a renewal still running finds its sign-in gone and ends the
      // session it gets, and a code exchange that completes finds its attempt over and ends the new session too.
      const live = app === null ? [] : takeSignIns(app.state);
      const names = new Map((app?.state.accessPoints ?? []).map((point) => [point.id, point.name]));
      const exchange = completing;
      signInError = "";
      const attemptEnded = clearSignIn(true);
      if (app !== null) {
        app.state.retire();
        // Work that runs (a check of new mail) stops at its next message: the state that is being deleted protects nothing.
        app.state.settings = { ...app.state.settings, protection: false };
      }
      if (scan !== null) {
        scan.cancelled = true;
      }
      await attemptEnded;
      // Running work ends first: the queued jobs, the scan, the test of selected messages, the renewals and the code
      // exchange. Those that got a session after the reset began have ended it; the ones whose end OpenAI did not
      // confirm are named.
      await queue.idle();
      await scanJob?.catch(() => undefined);
      await scoringJob?.catch(() => undefined);
      scan = null;
      scanJob = null;
      const late = (await settleRefreshes()).map((id) => names.get(id) ?? t("type_chatgpt"));
      const exchangeOpen = exchange === null ? false : await exchange.done.then(() => false, (error: unknown) => error instanceof SignInFailed && error.sessionOpen);
      if (exchangeOpen && exchange !== null) {
        late.push(exchange.accessPointId === null ? t("chatgptDefaultName") : (names.get(exchange.accessPointId) ?? t("type_chatgpt")));
      }
      // The tokens are about to be deleted with everything else, and without them a session can no longer be ended: end
      // those sessions first, as signing out and removing do. Memory holds the newest of them, renewed or not yet stored;
      // storage holds the rest. The services whose end was not confirmed are named afterwards, as when one service is
      // removed. The sessions that signing out or removing a service kept because OpenAI did not confirm their end are
      // tried once more too; their record goes with everything else.
      const raw = await store.all();
      const sessions = sessionsToEnd(live, storedSessions(raw));
      const tokens = new Set(sessions.map((session) => session.auth.refreshToken));
      const pending = [...revocations, ...readRevocations(raw[KEY_PENDING_REVOCATIONS])]
        .filter((item) => {
          const fresh = !tokens.has(item.refreshToken);
          tokens.add(item.refreshToken);
          return fresh;
        })
        .map((item) => ({ name: item.name, auth: { clientId: item.clientId, refreshToken: item.refreshToken } }));
      unconfirmed = [...new Set([...(await revokeAll([...sessions, ...pending])), ...late])];
      signInsEnded = sessions.length > 0 || pending.length > 0 || unconfirmed.length > 0;
      await elsewhere.forget();
      autoScanned.clear();
      gaveNothing.clear();
      await noteAutoScanned([]);
      await store.clear();
      await lock.stop();
      kept = await releaseEverything();
      app = null;
      await (ready = start());
    } catch (error) {
      // A reset that failed on the way leaves the add-on as storage has it now, never with the state that writes nothing.
      await (ready = start());
      throw error;
    } finally {
      resetting = false;
    }
    await store.set({ [KEY_OTHERS]: others.ids() });
    await syncAlarm();
    requestTick();
    lookElsewhere();
    return { unconfirmed, kept, signInsEnded };
  },

  async selection({ tabId, confirm }) {
    const { engine, state } = need();
    const tab = asTabId(tabId);
    // The AI test reads only until the selection is known to hold more than it scores. Block and Trust act on the
    // whole selection: their preview counts all of it, and names the messages a click is for.
    const test = confirm === true;
    const messages = await messagesOfTab(await browser.tabs.get(tab), test ? SCORE_SELECTED_LIMIT : Number.POSITIVE_INFINITY);
    const only = messages.length === 1 ? messages[0] : undefined;
    // Asked before the question "send these?": the answer is good for exactly these messages, once, for a short while,
    // and for the services the question names.
    const destinations = test ? testDestinations(state.accessPoints) : [];
    let token: string | null = null;
    if (confirm === true && messages.length > 0 && messages.length <= SCORE_SELECTED_LIMIT) {
      const now = Date.now();
      for (const [id, item] of scoreTokens) {
        if (now - item.at > SCORE_TOKEN_MS) {
          scoreTokens.delete(id);
        }
      }
      token = crypto.randomUUID();
      const eligible = messages.filter((message) => accountAsksAi(state.settings, message.accountId)).map((message) => message.id);
      scoreTokens.set(token, { tabId: tab, messages, eligible, destinations, at: now });
    }
    return {
      count: test ? Math.min(messages.length, SCORE_SELECTED_LIMIT + 1) : messages.length,
      limit: SCORE_SELECTED_LIMIT,
      sender: only === undefined ? null : await engine.describeSender(only),
      token,
      ids: test ? [] : messages.map((message) => message.id),
      // Mail of an account kept away from AI services is not sent by the test either: the question says how much.
      withoutAi: test ? messages.filter((message) => !accountAsksAi(state.settings, message.accountId)).length : 0,
      // Where the mail would go, in the order the services are tried, which of them are on this computer, and the host
      // (with its port) that each of the others gets the mail at.
      destinations: destinations.map((item) => {
        const address = new URL(item.route);
        const local = isLoopbackHost(address.hostname);
        return { name: item.name, local, host: local ? "" : address.host };
      }),
      ready: test && state.accessPoints.some((point) => isAvailable(point, Date.now()) && routeOf(point) !== null),
    };
  },

  async runCommand({ command, tabId, ids, anyway }) {
    need();
    if (!isCommandName(command)) {
      throw new ValidationError("command: expected one of the four commands");
    }
    // "Block anyway" of the popup: a block command that lists a sender whose From the server failed all the same.
    const listAnyway = anyway === undefined ? false : asBoolean(anyway, "anyway");
    const messages = await messagesOfTab(await browser.tabs.get(asTabId(tabId)));
    // The popup's buttons act on the messages they were drawn for. When the selection changed since (another click in
    // the list, a message moved meanwhile), nothing is done and the popup shows what is selected now.
    if (ids !== undefined) {
      const shown = new Set(asArray(ids, "ids", asNumber));
      if (messages.length !== shown.size || messages.some((message) => !shown.has(message.id))) {
        throw new ValidationError("selection: the selection changed since it was shown", "selection-changed");
      }
    }
    const record = await recordCommand(command, messages, listAnyway);
    return record ?? { id: "", time: Date.now(), lines: [t("popupNothingSelected")], failed: true, undoable: false };
  },

  async lastCommand() {
    const stored = await storedCommand();
    return { command: stored === null ? null : { id: stored.id, time: stored.time, lines: stored.lines, failed: stored.failed, undoable: stored.undoable } };
  },

  async undoCommand({ id }) {
    const { engine } = need();
    const stored = await storedCommand();
    if (stored === null || stored.id !== id || undoing.has(id)) {
      // Another command was made since, or this one was taken back already or is being taken back.
      throw new ValidationError("undo: this command is not the last one any more", "undo-gone");
    }
    undoing.add(id);
    try {
      const outcome = await engineJob(() => engine.undoCommand(stored.undo));
      // Consumed only now that the change is stored: Undo that failed can be pressed again.
      if ((await storedCommand())?.id === id) {
        await store.remove([KEY_LAST_COMMAND]);
      }
      return { lines: undoneLines(outcome.entries, outcome), failed: outcome.failures.length > 0 };
    } finally {
      undoing.delete(id);
    }
  },

  async dismissCommand({ id }) {
    const stored = await storedCommand();
    if (stored !== null && stored.id === id) {
      await store.remove([KEY_LAST_COMMAND]);
    }
    return null;
  },

  async showMessage({ accountId, messageId, copy, also, folder }) {
    const { engine } = need();
    const found = await engine.findMessage({
      accountId: asString(accountId, "accountId"),
      messageId: asString(messageId, "messageId"),
      ...(copy === undefined ? {} : { copy: asString(copy, "copy") }),
      ...(also === undefined ? {} : { also: asString(also, "also") }),
      ...(folder === undefined ? {} : { folder: asFolderRef(folder, "folder") }),
    });
    if (found === null || found === "ambiguous") {
      return found === null ? { found: false } : { found: false, ambiguous: true };
    }
    await browser.messageDisplay.open({ messageId: found.id, location: "tab", active: true });
    return { found: true };
  },

  async senderReport({ entry: raw }) {
    need();
    const entry = validateLogEntry(raw, "entry");
    // With the time zone: the reader looks the message up in the logs of another server.
    const when = formatZonedTime(entry.time);
    const draft = senderReport(entry, when, t, tCode);
    if (draft === null) {
      throw new ValidationError("entry: this decision offers no message for the sender");
    }
    // Written from the account the message came to, when Thunderbird names an identity of it. The draft only opens:
    // the user reads it, and sends it when they know that the message was real.
    const account = await browser.accounts.get(entry.accountId).catch(() => null);
    const identityId = account?.identities[0]?.id;
    await browser.compose.beginNew({ to: [draft.to], subject: draft.subject, plainTextBody: draft.body, isPlainText: true, ...(identityId === undefined ? {} : { identityId }) });
    return null;
  },

  async repairSetting({ name }) {
    if (fatal === null || repair === null || !isSettingName(name) || !repair.includes(name)) {
      throw new ValidationError("name: not a setting that can be set back on its own");
    }
    const raw = await store.all();
    await store.set({ [KEY_SETTINGS]: withDefaults(raw[KEY_SETTINGS], [name], Date.now()) });
    await (ready = start());
    await syncAlarm();
    requestTick();
    return null;
  },

  async scoreSelected({ tabId, token }) {
    const { engine } = need();
    const tab = asTabId(tabId);
    if (scoringJob !== null) {
      throw new Error(t("errorScoringRunning"));
    }
    // Claimed before anything is awaited: one confirmation is one run, for the messages the user saw counted.
    const claim = typeof token === "string" ? scoreTokens.get(token) : undefined;
    if (typeof token === "string") {
      scoreTokens.delete(token);
    }
    if (claim === undefined || claim.tabId !== tab || Date.now() - claim.at > SCORE_TOKEN_MS) {
      throw new ValidationError("selection: confirm the messages again", "selection-changed");
    }
    // Only what the question counted as sent may go, only to the services it named as they were then, and nothing
    // once a reset began, also one that began while the selection was read again.
    const era = resets;
    const run = (async () => {
      const current = await messagesOfTab(await browser.tabs.get(tab), SCORE_SELECTED_LIMIT);
      if (!sameMessages(current, claim.messages)) {
        // Another selection than the one confirmed: the popup asks again.
        throw new ValidationError("selection: the selection changed since it was confirmed", "selection-changed");
      }
      const messages = claim.messages;
      const options = {
        eligible: new Set(claim.eligible),
        stopped: () => resetting || resets !== era,
        services: (points: readonly AccessPoint[]) => confirmedDestinations(claim.destinations, points),
      };
      return { selected: messages.length, ...(await engineJob(() => engine.scoreSelected(messages, options))) };
    })();
    scoringJob = run;
    try {
      return await run;
    } finally {
      scoringJob = null;
    }
  },

  async showInSettings({ pane, logKey }) {
    handToSettings({ pane: asString(pane, "pane"), logKey: logKey === null ? null : asString(logKey, "logKey") });
    return null;
  },

  async takeSettingsTarget() {
    const wanted = settingsTarget;
    settingsTarget = null;
    return { target: wanted !== null && Date.now() - wanted.at < SETTINGS_TARGET_MS ? wanted.target : null };
  },

  async welcomeShown() {
    const { state } = need();
    state.settings.chatgptWelcomeShown = true;
    await state.saveSettings();
    return null;
  },
};

/** Requests that still work when stored data is invalid. */
const ALWAYS_ALLOWED: readonly RequestName[] = ["getStatus", "resetData", "repairSetting"];

/** Requests that only read: nothing they do can change what the toolbar button has to show. */
const READ_ONLY: readonly RequestName[] = ["getStatus", "selection", "lastCommand", "takeSettingsTarget", "showInSettings", "showMessage", "senderReport", "listModelsFor"];

function isEnvelope(message: unknown): message is Envelope {
  return (
    typeof message === "object" &&
    message !== null &&
    typeof (message as Envelope).blockSpam === "string" &&
    Object.hasOwn(handlers, (message as Envelope).blockSpam)
  );
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!isEnvelope(message)) {
    return undefined;
  }
  // Only this add-on's own pages may send requests.
  if (sender.id !== undefined && sender.id !== browser.runtime.id) {
    return undefined;
  }
  return (async (): Promise<Reply<unknown>> => {
    try {
      await ready;
      if (resetting && message.blockSpam !== "getStatus") {
        // Nothing new starts while everything is being deleted.
        throw new Error(t("errorNotReady"));
      }
      if (fatal !== null && !ALWAYS_ALLOWED.includes(message.blockSpam)) {
        throw new Error(fatal);
      }
      const handler = handlers[message.blockSpam] as (args: unknown, sender: tb.MessageSender) => Promise<unknown>;
      const result = await handler(message.args ?? {}, sender);
      if (!READ_ONLY.includes(message.blockSpam)) {
        requestAttention("silent");
      }
      return { ok: true, result };
    } catch (error) {
      const code = error instanceof ValidationError ? error.code : "";
      return code === "" ? { ok: false, error: errorText(error) } : { ok: false, error: errorText(error), code };
    }
  })();
});
