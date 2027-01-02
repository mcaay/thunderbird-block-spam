// AI: what is sent and when, the AI services (add from a preset, edit in place,
// remove, reorder, enable, test), the ChatGPT plan sign-in, the cutoff and the prompt.

import { AUTHORIZE_URL, CHATGPT_ORIGINS, USAGE_URL } from "../../ai/chatgptAuth";
import { isLoopbackHost, originPattern, validateEndpoint } from "../../ai/http";
import { exactModel, modelsPage } from "../../ai/newest";
import { checkDefinition, destinationLabel, destinationOf, endpointOrigin, FIXED_ENDPOINTS, keyFor, normalizeDefinition, PRESET_GROUPS, PRESETS, requiredOrigins, saveProblems } from "../../ai/presets";
import { onToolHold } from "../../core/chain";
import type { AccessPointDefinition, DefinitionProblem, Preset } from "../../ai/presets";
import type { ModelOption } from "../../ai/openaiChat";
import { DIAGNOSTICS, isTimeout, parseDiagnostic } from "../../core/diagnostics";
import { approvedDestinations, KEY_APPROVED_DESTINATIONS } from "../../core/keys";
import { remedyFor, signedIn } from "../../core/problems";
import { FIXED_INSTRUCTIONS, isSpam } from "../../core/score";
import { ANSWER_SECONDS, DEFAULT_PROMPT } from "../../core/settings";
import type { AccessPoint, Effort } from "../../core/types";
import { stringsLocale, t, tCode } from "../../tb/i18n";
import { send } from "../../tb/protocol";
import { beforeScanText } from "../../tb/stateText";
import { hostGranted } from "../aiState";
import { diagnosticSentence } from "../diagnostic";
import { choiceText, effortChoices, effortShown, modelChoices, modelText } from "../modelChoice";
import { modelMenu as modelMenuOf } from "../modelMenu";
import {
  address,
  addressed,
  announce,
  bar,
  button,
  byId,
  description,
  dialog,
  errorText,
  externalLink,
  fieldError,
  guard,
  h,
  iconButton,
  inlineStatus,
  isUnavailable,
  learnMore,
  named,
  notice,
  openAiLoginStays,
  option,
  paneLink,
  reconcile,
  replace,
  revocationUnconfirmed,
  scanQuestion,
  setUnavailable,
  tNodes,
  whileBusy,
  withMore,
} from "../dom";
import type { Child, DialogContent, DialogResult, FieldError, Keyed } from "../dom";
import { cutoffNumber, mayRedraw, sameNumber } from "../fields";
import { formatLogTime, formatScore } from "../format";
import { icon } from "../icons";
import { LOOPBACK_ORIGIN, mailConsentMissing, refreshMailConsent, requestAccess } from "../permissions";
import type { Model } from "../model";
import { consentOf, isChatModel, othersDecide } from "../consent";
import type { ConsentService } from "../consent";
import { effectsOf, scanNeeded } from "../problems";
import type { Intent, Section, Shell } from "../section";
import { scanStatusView } from "./scanStatus";

function hostOf(endpoint: string): string {
  const checked = validateEndpoint(endpoint);
  return checked.ok ? checked.url.host : endpoint;
}

/** A sentence with the first of the places it names shown as one address, scheme, port and path included. */
function withDestination(text: string, ...destinations: readonly string[]): Child[] {
  const destination = destinations.find((place) => place !== "" && text.includes(place));
  if (destination === undefined) {
    return addressed(text);
  }
  const at = text.indexOf(destination);
  const end = at + destination.length;
  // What closes the sentence right after the address goes with it, so that it never starts a line.
  const tail = /^[.,;:!?)\u201d\u2019"]+/.exec(text.slice(end))?.[0] ?? "";
  return [text.slice(0, at), address(destination, tail), text.slice(end + tail.length)];
}

function patternOf(endpoint: string): string | null {
  const checked = validateEndpoint(endpoint);
  return checked.ok ? originPattern(checked.url) : null;
}

function isLocal(endpoint: string): boolean {
  const checked = validateEndpoint(endpoint);
  return checked.ok && isLoopbackHost(checked.url.hostname);
}

/** The item of the model menu that leads back to the text field. No model has this name. */
const OTHER_MODEL = "\u0000other";
/** The menu of loaded models shows at most this many at a time; a longer list gets a search under the menu. */
const MODEL_MENU_LIMIT = 200;

/** The editor of one service. Its element lives inside the row that is being edited. */
interface Editor {
  /** The service being edited, or null for a new one. */
  id: string | null;
  /** Changes with every editor that is opened, so that the row is built once per editor. */
  serial: number;
  element: HTMLElement;
  /** The name of the service as it was when the editor was opened, for the line that says its changes were discarded. */
  name: string;
  focus(): void;
  /** True while a field differs from the value the editor opened with. */
  dirty(): boolean;
  /** Closed without saving: every host the editor agreed to goes back unless something needs it. */
  release(): void;
  /** The hosts the open editor agreed to and has not saved yet: a change elsewhere on the pane does not give them back. */
  held(): string[];
}

/** An editor that was closed with changes: Undo of the confirmation opens it again as it was, with everything that was typed. */
interface Draft {
  editor: Editor;
  /** The field that had the keyboard focus when the editor was left. */
  focus: HTMLElement | null;
}

/** The key of the editor of a service that is not saved yet. No service has this id. */
const NEW_SERVICE = "\u0000new";

interface TestState {
  text: string;
  /** caution: the service answers, but it would have let the sample spam email pass or sent ordinary mail to Spam. */
  kind: "busy" | "ok" | "caution" | "error";
  /** The score the sample spam email got. The line compares it with the cutoff as it is set now. */
  score?: number;
  /** The score the sample that is not spam got (a customer asking about an order), compared the same way. */
  notSpam?: number;
  /** The state of the service the result belongs to. A result is dropped when the service has changed since. */
  stamp: string | null;
}

/** What a later request or a change can make of a service and of its question: a test result from before no longer describes it. */
function stateStamp(point: AccessPoint, asked: string): string {
  return JSON.stringify([point.needsAttention, point.cooldownUntil, point.lastError, point.endpoint, exactModel(point), point.effort ?? "", point.type, asked]);
}

export function aiSection(shell: Shell): Section {
  const root = byId("ai");
  let model: Model | null = null;
  /** Results of Test, kept across redraws. */
  const tests = new Map<string, TestState>();
  let editor: Editor | null = null;
  // The page closes with an editor open: what the editor obtained for "Load models" goes back too.
  window.addEventListener("pagehide", () => editor?.release());
  let editorSerial = 0;
  /**
   * The editor that was closed with changes last (Cancel, Escape, another editor): its changes are discarded, and where
   * it stood a confirmation says so and offers Undo. Like every confirmation it goes with the next action in the list,
   * when the pane is left, or by its close button. Nothing of it counts as unsaved.
   */
  let discarded: { key: string; draft: Draft } | null = null;
  const discardNote = notice(() => {
    if (discarded === null) {
      return null;
    }
    // Closed: the bar empties itself right after this. Then the row is drawn without it, so that nothing empty is left behind.
    queueMicrotask(() => {
      if (discarded !== null && discardNote.element.childElementCount === 0) {
        forgetDiscarded();
        drawList();
      }
    });
    return rowControl(discarded.key === NEW_SERVICE ? null : discarded.key);
  });
  let welcomeOpen = false;
  let signInDrawn = "";
  /** The field for the pasted redirect address. It keeps its text while the panel is redrawn. */
  const pasted = h("input", {
    type: "text",
    id: "sign-in-address",
    placeholder: "http://127.0.0.1:1455/auth/callback?code=...",
    oninput: () => drawFinish(),
    attrs: { spellcheck: "false", autocomplete: "off" },
  });
  let pastedFor: string | null = null;
  // Nothing to finish with before an address is pasted: the button says so by being unavailable.
  const finishSignIn = button(t("signInFinish"), () => void whileBusy(finishSignIn, () => guard(() => send("finishSignIn", { url: pasted.value }))).then(drawFinish));
  function drawFinish(): void {
    finishSignIn.disabled = pasted.value.trim() === "";
  }
  drawFinish();

  const list = h("ol", { class: "services" });
  // The pane the sentence names is a link to the setting it means.
  const empty = h(
    "div",
    { class: "description" },
    ...tNodes("servicesNone", paneLink("incoming", t("catIncoming"), () => shell.go("incoming", { kind: "no-verdict" }))),
  );
  /** Where the confirmation stands after the editor of a new service was closed with changes: under the list, where the editor stood. */
  const newDraft = h("div", { class: "draft-line", hidden: true });
  /** The scan as it runs, under the warning that offers it. */
  const scanStatus = scanStatusView();
  /**
   * Said under the list while a service is switched on and protection is not: a tested service is not a working
   * filter yet. The button leads to the step that is left.
   */
  const notProtecting = h("div", { class: "notice", attrs: { role: "status" } });

  /** A setting that waits for an AI service: one line says that it is not used yet and leads to the services. */
  const unused = (text: string): HTMLElement =>
    h(
      "div",
      { class: "option-note plain", hidden: true },
      icon("info"),
      h("span", { text }),
      // The way to what is missing: the first service that can be switched on, or else the control that adds one.
      button(t("openAi"), () => {
        const target = list.querySelector<HTMLElement>('[data-focus="enabled"]') ?? presetSelect;
        target.scrollIntoView({ block: "center" });
        target.focus();
      }, "link to-services"),
    );
  const cutoffUnused = unused(t("cutoffUnused"));
  cutoffUnused.id = "cutoff-unused";
  const promptUnused = unused(t("promptUnused"));
  promptUnused.id = "prompt-unused";
  const presetSelect = h(
    "select",
    { id: "preset", onchange: () => drawPresetHint() },
    ...PRESET_GROUPS.map((group) =>
      h(
        "optgroup",
        { label: tCode("presetGroup", group) },
        ...PRESETS.filter((preset) => preset.group === group).map((preset) => option(preset.id, tCode("preset", preset.id))),
      ),
    ),
  );
  const presetHint = h("div", { class: "description", id: "preset-hint" });
  presetSelect.setAttribute("aria-describedby", "preset-hint");
  /** The sign-in in progress. It is shown as part of the services list: in the row it signs in again, or as a new row. */
  const signInPanel = h("div", { class: "sign-in" });
  const signInFailed = h("div", { class: "sign-in-failed" });

  /** What every question carries besides the service: the prompt, and how long its answer is waited for. */
  const askedWith = (): string => JSON.stringify([model?.settings?.prompt, model?.settings?.answerSeconds]);

  /** How many seconds every service is waited for. Saved when the field is left, with Enter and with each step. */
  const answerTime = h("input", {
    type: "number",
    id: "answer-seconds",
    class: "number",
    oninput: () => {
      answerTimeError.set(null);
      answerTimeStatus.clear();
    },
    onchange: () => saveAnswerTime(),
    attrs: { min: String(ANSWER_SECONDS.min), max: String(ANSWER_SECONDS.max), step: "1", autocomplete: "off", "aria-describedby": "answer-seconds-hint" },
  });
  const answerTimeError = fieldError(answerTime, "answer-seconds-error");
  const answerTimeStatus = inlineStatus();
  /** What the page put into the field last. Anything else in it is an edit. */
  let answerTimeShown: string | null = null;

  function saveAnswerTime(): void {
    const text = answerTime.value;
    const value = Number(text);
    if (text.trim() === "" || !Number.isInteger(value) || value < ANSWER_SECONDS.min || value > ANSWER_SECONDS.max) {
      answerTimeError.set(tCode("invalid", "answer-seconds-range"));
      answerTimeStatus.clear();
      return;
    }
    void guard(
      async () => {
        await send("updateSettings", { patch: { answerSeconds: value } });
        if (answerTime.value === text) {
          answerTimeShown = text;
        }
        answerTimeError.set(null);
        answerTimeStatus.flash(t("saved"));
      },
      (message) => answerTimeError.set(message),
    );
  }

  // A plain field without spin buttons: the arrow keys step the value by 0.01, as the buttons of a number field would.
  const cutoff = h("input", {
    type: "text",
    id: "cutoff",
    class: "number",
    oninput: () => {
      cutoffError.set(null);
      cutoffStatus.clear();
      sayCutoff();
    },
    onchange: () => saveCutoff(),
    onkeydown: (event) => {
      if (event.key === "Enter") {
        saveSteppedCutoff();
        return;
      }
      if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }
      event.preventDefault();
      const now = Number(cutoff.value.trim().replace(",", "."));
      const base = cutoff.value.trim() === "" || !Number.isFinite(now) ? 0 : now;
      const next = Math.min(1, Math.max(0, Math.round((base + (event.key === "ArrowUp" ? 0.01 : -0.01)) * 100) / 100));
      cutoff.value = formatScore(next, stringsLocale());
      sayCutoff();
      cutoffStepped = true;
      cutoffError.set(null);
      cutoffStatus.clear();
    },
    attrs: { inputmode: "decimal", autocomplete: "off", spellcheck: "false", role: "spinbutton", "aria-valuemin": "0", "aria-valuemax": "1" },
  });
  /**
   * What a screen reader is told about the field: it steps a number, so it says its value with its lowest and its
   * highest one, also after a step with the arrow keys and after typing. While the text is no number from 0 to 1,
   * no value is claimed and the text itself is read.
   */
  function sayCutoff(): void {
    const value = cutoffNumber(cutoff.value);
    if (value === null) {
      cutoff.removeAttribute("aria-valuenow");
    } else {
      cutoff.setAttribute("aria-valuenow", String(value));
    }
    if (cutoff.value.trim() === "") {
      cutoff.removeAttribute("aria-valuetext");
    } else {
      cutoff.setAttribute("aria-valuetext", cutoff.value.trim());
    }
  }
  // A value stepped with the arrow keys was not typed, so the field reports no change when it is left or Enter is pressed.
  cutoff.addEventListener("blur", () => saveSteppedCutoff());
  const cutoffError = fieldError(cutoff, "cutoff-error");
  const cutoffStatus = inlineStatus();
  /** What the page put into the cutoff field last. Anything else in it is an edit. */
  let cutoffShown: string | null = null;
  /** The value in the field was set with the arrow keys and was not saved yet. */
  let cutoffStepped = false;

  const prompt = h("textarea", {
    rows: 14,
    id: "prompt",
    oninput: () => drawPromptState(),
    attrs: { "aria-labelledby": "prompt-title", "aria-describedby": "prompt-hint", spellcheck: "false" },
  });
  const promptError = fieldError(prompt, "prompt-error");
  let promptStored = "";
  const promptStatus = inlineStatus();
  const savePromptButton = button(t("promptSave"), () => void savePrompt());
  const discardPromptButton = button(t("promptDiscard"), () => {
    prompt.value = promptStored;
    promptError.set(null);
    drawPromptState();
    prompt.focus();
  });
  named(discardPromptButton, t("promptTitle"));
  const restorePromptButton = button(t("promptRestore"), () => {
    // Only fills the field: the stored prompt changes when Save is pressed.
    prompt.value = DEFAULT_PROMPT;
    promptError.set(null);
    drawPromptState();
    prompt.focus();
  });
  named(restorePromptButton, t("promptTitle"));

  /** "Add…": its name says which service the menu next to it has chosen. */
  const addServiceButton: HTMLButtonElement = button(t("serviceAdd"), () => {
    const preset = PRESETS.find((item) => item.id === presetSelect.value) ?? null;
    if (preset?.type === "chatgpt") {
      void guard(async () => {
        // The sign-in creates the service switched on: "scan first" is asked before it starts.
        const asked = await askScanFirst(false);
        if (asked.answer !== "cancel") {
          startChatGpt(null, asked.asked ? asked.answer === "after-scan" : null);
        }
      });
    } else if (preset !== null) {
      // An editor that is open closes. With changes it says so where it stood, and Undo brings it back.
      openEditor(null, preset);
    }
  });

  /** A choice of what never goes to an AI service: replies to the user's own messages. */
  const neverReplies: HTMLInputElement = h("input", {
    type: "checkbox",
    id: "never-send-replies",
    attrs: { "aria-describedby": "never-send-replies-hint" },
    onchange: () => {
      // The option for replies whose original is not found counts only while this switch is on.
      keepUnfound.disabled = !neverReplies.checked;
      void guard(() => send("updateSettings", { patch: { neverSendReplies: neverReplies.checked } }));
    },
  });
  /** Off by default: a verified sender whose mail an AI service let pass joins the white list, so its next mail stays here. */
  const trustPassed: HTMLInputElement = h("input", {
    type: "checkbox",
    id: "trust-passed-senders",
    attrs: { "aria-describedby": "trust-passed-senders-hint" },
    onchange: () => void guard(() => send("updateSettings", { patch: { trustPassedSenders: trustPassed.checked } })),
  });
  /** On by default: an account added later asks AI services once its own scan protects it; off, it joins with the lists only. */
  const newAccountsAi: HTMLInputElement = h("input", {
    type: "checkbox",
    id: "new-accounts-ai",
    attrs: { "aria-describedby": "new-accounts-ai-hint" },
    onchange: () => void guard(() => send("updateSettings", { patch: { newAccountsAi: newAccountsAi.checked } })),
  });
  /** Off by default: a reply whose original message is not found stays here too, and so does spam posing as a reply. */
  const keepUnfound: HTMLInputElement = h("input", {
    type: "checkbox",
    id: "keep-unfound-replies",
    attrs: { "aria-describedby": "keep-unfound-replies-hint" },
    onchange: () => void guard(() => send("updateSettings", { patch: { keepUnfoundReplies: keepUnfound.checked } })),
  });

  /** That AI Translator and AI Responder decide for themselves, while one of them is there. */
  const othersNote = h("div", { class: "description", id: "others-decide", hidden: true });

  replace(
    root,
    h("h1", { text: t("catAi"), tabIndex: -1 }),
    h("p", { class: "lead" }, ...withMore(t("aiLead"), learnMore(t("aiLeadTopic"), t("aiHint"), t("aiSecretsHint"), t("privacyText")))),
    h("h2", { text: t("servicesTitle") }),
    description(t("servicesHint")),
    empty,
    list,
    newDraft,
    notProtecting,
    h(
      "div",
      { class: "row add-service" },
      h("label", { for: "preset", text: t("serviceAddLabel") }),
      presetSelect,
      // "Add…": more is asked before anything is added, in the editor or in the consent dialog.
      addServiceButton,
    ),
    presetHint,
    signInFailed,
    h("div", { class: "row answer-time" }, h("label", { for: "answer-seconds", text: `${t("answerTimeTitle")}:` }), answerTime, h("span", { text: t("answerTimeUnit") }), answerTimeStatus.element),
    answerTimeError.element,
    h("div", { class: "description", id: "answer-seconds-hint", text: t("answerTimeHint") }),
    h("h2", { text: t("cutoffTitle") }),
    cutoffUnused,
    h("div", { class: "row" }, h("label", { for: "cutoff", text: t("cutoffLabel") }), cutoff, cutoffStatus.element),
    cutoffError.element,
    h("div", { class: "description", id: "cutoff-hint", text: t("cutoffHint") }),
    h("h2", { text: t("promptTitle"), id: "prompt-title" }),
    promptUnused,
    h("div", { class: "description", id: "prompt-hint", text: t("promptHint") }),
    prompt,
    promptError.element,
    // The default prompt is English in every language of the interface: it is the model that reads it.
    description(t("promptLanguage")),
    description(t("outputLineLabel")),
    h("pre", { class: "code-block", text: FIXED_INSTRUCTIONS }),
    // The buttons stand 8px apart. "Unsaved changes" stands after the last of them, so nothing moves when it appears.
    h("div", { class: "row" }, savePromptButton, discardPromptButton, restorePromptButton, promptStatus.element),
    // Where a prompt or a cutoff is tried: the two tools for it live elsewhere, and this is the place that says so.
    // The names in these sentences are the labels themselves, so they cannot drift apart.
    h("div", { class: "description" }, ...tNodes("tryOnMail", t("popupScoreSelected"), paneLink("log", t("catLog"), () => shell.go("log")))),
    h(
      "div",
      { class: "description" },
      ...tNodes(
        "tryObserve",
        t("observationLabel"),
        paneLink("overview", t("catOverview"), () => shell.go("overview")),
      ),
    ),
    h("h2", { text: t("privacyTitle") }),
    h("div", { class: "check" }, neverReplies, h("label", { for: "never-send-replies", text: t("neverSendRepliesLabel") })),
    h("div", { class: "description indent", id: "never-send-replies-hint", text: t("neverSendRepliesHint") }),
    // An option of the switch for replies, which it widens: indented under it, as dependent options are in
    // Thunderbird's Settings, and unavailable while that switch is off.
    h(
      "div",
      { class: "sub-option" },
      h("div", { class: "check" }, keepUnfound, h("label", { for: "keep-unfound-replies", text: t("keepUnfoundRepliesLabel") })),
      h("div", { class: "description indent", id: "keep-unfound-replies-hint", text: t("keepUnfoundRepliesHint") }),
    ),
    h("div", { class: "check" }, trustPassed, h("label", { for: "trust-passed-senders", text: t("trustPassedLabel") })),
    h("div", { class: "description indent", id: "trust-passed-senders-hint", text: t("trustPassedHint") }),
    h("div", { class: "check" }, newAccountsAi, h("label", { for: "new-accounts-ai", text: t("newAccountsAiLabel") })),
    h("div", { class: "description indent", id: "new-accounts-ai-hint", text: t("newAccountsAiHint") }),
    othersNote,
  );

  function drawPresetHint(): void {
    const preset = PRESETS.find((item) => item.id === presetSelect.value);
    named(addServiceButton, preset === undefined ? "" : tCode("preset", preset.id), t("serviceAdd"));
    if (preset === undefined) {
      replace(presetHint);
      return;
    }
    replace(
      presetHint,
      tCode("presetHint", preset.id),
      // A link stays with the word before it: it never stands alone on the last line.
      preset.keyUrl === undefined ? null : "\u00a0",
      preset.keyUrl === undefined ? null : externalLink(t("getKey"), preset.keyUrl),
      preset.docsUrl === undefined ? null : preset.keyUrl === undefined ? "\u00a0" : " ",
      preset.docsUrl === undefined ? null : externalLink(t("documentation"), preset.docsUrl),
    );
  }

  // -------------------------------------------------------------------------
  // Cutoff and prompt.

  /** The cutoff is saved when the field is left or Enter is pressed, like every other setting. */
  function saveSteppedCutoff(): void {
    if (cutoffStepped) {
      saveCutoff();
    }
  }

  function saveCutoff(): void {
    cutoffStepped = false;
    // A comma is the decimal sign of many languages: it is read as one.
    const value = cutoffNumber(cutoff.value);
    if (value === null) {
      cutoffError.set(tCode("invalid", "cutoff-range"));
      cutoffStatus.clear();
      return;
    }
    const text = cutoff.value;
    void guard(
      async () => {
        await send("updateSettings", { patch: { cutoff: value } });
        // Saved with Enter the field keeps the focus and is not redrawn: what it holds is the stored value now, not an edit.
        if (cutoff.value === text) {
          cutoffShown = text;
        }
        cutoffError.set(null);
        cutoffStatus.flash(t("saved"));
      },
      (message) => cutoffError.set(message),
    );
  }

  function promptDirty(): boolean {
    return prompt.value !== promptStored;
  }

  function drawPromptState(): void {
    const dirty = promptDirty();
    savePromptButton.disabled = !dirty;
    // Save stands out only while there is something to save.
    savePromptButton.classList.toggle("primary", dirty);
    // Nothing to discard without a change: the button stays where it is and is unavailable until there is.
    discardPromptButton.disabled = !dirty;
    restorePromptButton.disabled = prompt.value === DEFAULT_PROMPT;
    if (dirty) {
      promptStatus.set(t("unsavedChanges"));
    } else if (promptStatus.element.textContent === t("unsavedChanges")) {
      promptStatus.clear();
    }
  }

  async function savePrompt(): Promise<void> {
    const text = prompt.value;
    if (text.trim() === "") {
      promptError.set(tCode("invalid", "prompt-empty"));
      prompt.focus();
      return;
    }
    await guard(
      async () => {
        await send("updateSettings", { patch: { prompt: text } });
        promptStored = text;
        promptError.set(null);
        // Save is unavailable again: the keyboard goes back to the field.
        prompt.focus();
        drawPromptState();
        promptStatus.flash(t("saved"));
      },
      (message) => promptError.set(message),
    );
  }

  // -------------------------------------------------------------------------
  // "Scan first", asked by whichever comes second: protection (on the Overview) or the first AI service (here).

  type ScanAnswer = "on" | "after-scan" | "cancel";

  /**
   * Asked before an AI service is switched on while protection is on and the sent mail was not scanned: mail from
   * people the user already writes to would be sent to it. `asked` is false when nothing had to be asked.
   * - "after-scan": the service stays off and is switched on by the background when the scan has finished.
   * - "on": the user said "use it anyway", or there was nothing to ask.
   * While a service is switched on already (the user said "use it anyway"), further services switch on without a
   * second question. While a service waits for the scan, further services wait with it. `waiting` is true for the
   * service that waits itself: ticking it by hand asks again.
   */
  async function askScanFirst(waiting: boolean): Promise<{ answer: ScanAnswer; asked: boolean }> {
    const current = model;
    const settings = current?.settings;
    if (current === null || settings === null || settings === undefined || !settings.protection || current.accessPoints.some((point) => point.enabled)) {
      return { answer: "on", asked: false };
    }
    // Asked of the background at this moment: a scan can have started since the page last heard of it.
    const status = await send("getStatus", {}).catch(() => current.status);
    const scanning = status.scan?.running === true;
    if (!scanning && !scanNeeded({ ...current, status })) {
      return { answer: "on", asked: false };
    }
    if (!waiting && status.wish.services.length > 0) {
      return { answer: "after-scan", asked: false };
    }
    const choice = await scanQuestion(scanning, scanning ? [t("serviceScanWaitText")] : [t("serviceScanFirstWarn"), t("serviceScanFirstText")], t("useAnyway"));
    return { answer: choice === "confirm" ? "after-scan" : choice === "extra" ? "on" : "cancel", asked: true };
  }

  // -------------------------------------------------------------------------
  // ChatGPT plan sign-in.

  /** What a consent dialog says about a service (see consentOf), with the places it names drawn as addresses. */
  function consentDialog(service: ConsentService, loading = false): DialogContent {
    const { title, intro, parts, confirmLabel } = consentOf(service, model, loading);
    const destination = destinationLabel(service);
    const places = [destination, service.signInHost ?? ""];
    return {
      title,
      // The host stands in brackets after the name: they go with it, so that none of them is left alone at the end of a line.
      body: intro.map((line) => h("p", {}, ...withDestination(line, `(${hostOf(destination)})`))),
      parts: parts.map((part) => ({ title: part.title, points: part.points.map((point) => withDestination(point, ...places)) })),
      confirmLabel,
    };
  }

  /** Explains what is sent and asks for consent before sign-in. The terms of the programme require it. */
  function startChatGpt(accessPointId: string | null, afterScan: boolean | null = null): void {
    void dialog({
      ...consentDialog({ type: "chatgpt", endpoint: "", name: "", key: false, signInHost: new URL(AUTHORIZE_URL).host }),
      onConfirm: async () => {
        // webRequest on the loopback address lets the add-on read the sign-in redirect.
        // Where Thunderbird does not offer it, the user pastes the address by hand.
        const granted = await requestAccess([...CHATGPT_ORIGINS, LOOPBACK_ORIGIN], ["webRequest"]);
        if (!granted) {
          throw new Error(t("permissionDeclined"));
        }
        try {
          await send("startSignIn", { accessPointId, openTab: true, afterScan });
        } catch (error) {
          // The sign-in did not start: what was just granted for it goes back, unless something else needs it.
          void send("giveBackHosts", { origins: [...CHATGPT_ORIGINS, LOOPBACK_ORIGIN] }).catch(() => undefined);
          throw error;
        }
        // The sign-in opens in its own row: an editor in another row closes. With changes it says so there, with Undo.
        forgetDiscarded();
        if (editor !== null && editor.id !== accessPointId) {
          leaveEditor();
        }
        shell.startPolling();
        return true;
      },
    });
  }

  function drawSignIn(): void {
    const signIn = model?.status.signIn;
    // Redraw only when something changed, so a pasted address is not wiped while typing.
    const signature = JSON.stringify(signIn ?? null);
    if (signature === signInDrawn) {
      return;
    }
    signInDrawn = signature;
    replace(
      signInFailed,
      signIn === undefined || signIn.error === "" ? null : h("p", { class: "field-error", text: t("signInFailed", signIn.error), attrs: { role: "alert" } }),
    );
    if (signIn === undefined || signIn.url === null) {
      // The attempt ended: the address pasted for it, which holds its code, goes with it.
      pasted.value = "";
      pastedFor = null;
      // The panel leaves with the sign-in. When the keyboard was in it, it goes on in the row of that service, or with the menu for adding one.
      const held = signInPanel.contains(document.activeElement);
      const row = signInPanel.closest<HTMLElement>("li");
      replace(signInPanel);
      // Why the attempt ended stands under the menu for adding a service, where the next attempt starts.
      presetHint.after(signInFailed);
      if (held) {
        (row?.querySelector<HTMLElement>('[data-focus="sign-in"]') ?? presetSelect).focus();
      }
      return;
    }
    const url = signIn.url;
    if (url !== pastedFor) {
      pastedFor = url;
      pasted.value = "";
    }
    const status = inlineStatus();
    replace(
      signInPanel,
      h("h3", { text: t("signInTitle") }),
      h("p", { text: t(signIn.capture ? "signInWaiting" : "signInManual") }),
      h(
        "div",
        { class: "row" },
        button(t("signInOpenBrowser"), () => void guard(() => browser.windows.openDefaultBrowser(url))),
        button(t("signInCopy"), () =>
          void guard(async () => {
            await navigator.clipboard.writeText(url);
            status.flash(t("copied"));
          }),
        ),
        status.element,
      ),
      // Where the page updates by itself, pasting is the way out when it does not. Where it cannot, pasting is the next step and was said above.
      signIn.capture ? description(t("signInPasteHint")) : null,
      h(
        "div",
        { class: "field" },
        h("label", { for: "sign-in-address", text: t("signInAddressLabel") }),
        h("div", { class: "row tight" }, pasted, finishSignIn, named(button(t("cancel"), () => void guard(() => send("cancelSignIn", {}))), t("signInTitle"))),
      ),
      // A refused address while the attempt goes on (another attempt's, or one without a code) is said under its field.
      signInFailed,
    );
    drawFinish();
  }

  // -------------------------------------------------------------------------
  // The editor, shown inside the row that is being edited.

  /** The control where an editor stood: Edit of its row (or another control of that row), or the menu that adds a service. */
  function rowControl(focusId: string | null, kind = "edit"): HTMLElement {
    const target =
      focusId === null ? null : [...list.querySelectorAll<HTMLElement>("li")].find((item) => item.dataset.key === focusId)?.querySelector<HTMLElement>(`[data-focus="${kind}"]`);
    return target ?? presetSelect;
  }

  /** Puts the keyboard where the editor stood. */
  function focusRow(focusId: string | null, kind = "edit"): void {
    rowControl(focusId, kind).focus();
  }

  /** The service whose row shows the confirmation of a discarded editor now, NEW_SERVICE for the place under the list, or null. */
  function discardedKey(): string | null {
    return discarded?.key ?? null;
  }

  /** The next action in the list: the confirmation of a discarded editor goes, like every confirmation in place. */
  function forgetDiscarded(): void {
    discarded = null;
    discardNote.clear();
    // It leaves the page with what it said: the row it stood in keeps nothing of it.
    discardNote.element.remove();
  }

  /** Closes the editor after its service was saved: nothing of it is kept. */
  function closeEditor(focusId: string | null): void {
    forgetDiscarded();
    editor = null;
    drawList();
    focusRow(focusId);
  }

  /**
   * Closes the editor without saving (Cancel, Escape, another editor, a sign-in in another row): Cancel means
   * cancel. The changes of a changed editor are discarded, and where it stood a confirmation says so with Undo, which
   * opens it again with everything that was typed. An unchanged editor closes without a line.
   */
  function leaveEditor(focus = false): void {
    const left = editor;
    if (left === null) {
      return;
    }
    const key = left.id ?? NEW_SERVICE;
    editor = null;
    left.release();
    const changed = left.dirty();
    if (changed) {
      const active = document.activeElement;
      discarded = { key, draft: { editor: left, focus: active instanceof HTMLElement && left.element.contains(active) ? active : null } };
    }
    drawList();
    if (changed && discarded !== null) {
      // Said once its place stands where the editor stood, so that it is read out like every status that changes on the page.
      const draft = discarded.draft;
      discardNote.show(left.id === null ? t("discardedNew") : t("discardedChanges", left.name), () => reopen(key, draft));
    }
    if (focus) {
      // The keyboard goes back to where the editor was opened from: Edit of the row, or the menu for adding. The
      // confirmation is read out as a status, its Undo is the next thing in the row, and the Undo shortcut does the same.
      focusRow(left.id);
    }
  }

  /** Undo of the confirmation: opens the editor again as it was closed, with everything that was typed, the key included, and the focus where it was. */
  function reopen(key: string, draft: Draft): void {
    // The confirmation has cleared itself. A service that was removed since has no row for its editor.
    discarded = null;
    if (key !== NEW_SERVICE && model?.accessPoints.some((point) => point.id === key) !== true) {
      drawList();
      return;
    }
    if (editor !== null && editor !== draft.editor) {
      // Another editor is open: it closes like with Cancel, and says so if it held changes.
      leaveEditor();
    }
    editor = draft.editor;
    drawList();
    draft.editor.element.scrollIntoView({ block: "nearest" });
    if (draft.focus !== null && draft.focus.isConnected && !draft.focus.hidden) {
      draft.focus.focus();
    } else {
      draft.editor.focus();
    }
  }

  function openEditor(id: string | null, preset: Preset | null, focus: "name" | "key" = "name"): void {
    if (model === null) {
      return;
    }
    const existing = id === null ? null : (model.accessPoints.find((point) => point.id === id) ?? null);
    const type = existing?.type ?? preset?.type;
    if (type === undefined) {
      return;
    }
    // The next action in the list: an earlier confirmation goes, also the one about this very service, whose editor
    // opens afresh. Another editor that is open closes, and says so where it stood if it held changes.
    forgetDiscarded();
    leaveEditor();
    editorSerial += 1;
    const serial = editorSerial;
    const prefix = `editor-${serial}`;
    const fixed = FIXED_ENDPOINTS[type] !== undefined;
    /** A service that is signed in to elsewhere: the editor shows no address and no key. */
    const bySignIn = type === "chatgpt" || type === "claude-code";
    const presetName = preset === null ? "" : tCode("preset", preset.id);
    const canLoadModels = type === "openai-chat" || (type === "chatgpt" && existing !== null);

    const name = h("input", { type: "text", id: `${prefix}-name`, value: existing?.name ?? presetName });
    const endpoint = h("input", {
      type: "url",
      id: `${prefix}-endpoint`,
      value: existing?.endpoint ?? preset?.endpoint ?? "",
      disabled: fixed,
      oninput: () => {
        drawLocalNote();
        drawEndpointHint();
        drawKeyHint();
        drawKeyPlaceholder();
        drawModelChoice();
        lookUp();
      },
      attrs: { spellcheck: "false" },
    });
    const modelInput = h("input", { type: "text", id: `${prefix}-model`, value: existing?.model ?? preset?.model ?? "", attrs: { spellcheck: "false", autocomplete: "off" } });
    const serviceType: AccessPoint["type"] = type;
    const serviceNow = (): Pick<AccessPoint, "type" | "endpoint"> => ({ type: serviceType, endpoint: endpoint.value });
    let choices = modelChoices(serviceNow());
    // The only model OpenAI Decisions takes is fixed, like its address. Another one that is stored can be corrected.
    modelInput.disabled = type === "openai-decisions" && modelInput.value === PRESETS.find((item) => item.type === type)?.model;
    const choice = modelMenuOf({
      id: `${prefix}-model-choice`,
      labelId: `${prefix}-model-label`,
      models: () => choices ?? [],
      efforts: (model) => effortChoices(serviceNow(), model ?? modelInput.value),
      effortFor: (model, picked) => effortShown(serviceNow(), model ?? modelInput.value, picked),
      model: choices?.some((item) => item.value === modelInput.value) === true ? modelInput.value : null,
      // What the user chose. Without a choice the menu shows what is sent: the default of the family, or none for an exact id.
      picked: existing?.effort ?? "",
      texts: { effort: t("effort"), custom: t("modelCustom") },
      closedText: (model, effort) => choiceText(choices?.find((item) => item.value === model)?.label ?? (modelInput.value.trim() || t("modelCustom")), effort),
      onChange: (model, custom) => {
        if (model !== null) {
          modelInput.value = model;
        } else if (choices?.some((item) => item.value === modelInput.value) === true) {
          modelInput.value = "";
        }
        errors.model.set(null);
        choice.draw();
        drawModelChoice();
        drawDirty();
        if (custom) {
          modelInput.focus();
        }
      },
    });
    modelInput.addEventListener("input", () => {
      choice.draw();
      drawEfforts();
    });
    const customHint = h("div", { class: "description" });
    const drawCustomHint = (): void => {
      const link = modelsPage(serviceNow());
      replace(customHint, t("modelCustomHint"), " ", link === null ? null : externalLink(t("modelCustomLink"), link));
    };
    drawCustomHint();
    /** The effort of a service without the menu: OpenRouter, a server of the user's own and every other provider. */
    const effortSelect = h("select", {
      id: `${prefix}-effort`,
      onchange: () => {
        choice.set(null, effortSelect.value);
        drawEfforts();
      },
    });
    const effortField = h("div", { class: "field", hidden: true }, h("label", { for: effortSelect.id, text: t("effort") }), effortSelect, h("div", { class: "description", text: t("effortHint") }));
    const effortHint = h("div", { class: "description", text: t("effortHint") });
    // The services with the menu say all this in it.
    const modelHint = h("div", { class: "description", text: type === "systemone" || type === "openai-decisions" || type === "openai-chat" ? tCode("modelHint", type) : "" });
    const plainHint = h("div", { class: "description", text: t("plainModelHint"), hidden: !isChatModel(type) });
    const modelLabel = h("label", { for: modelInput.id, id: `${prefix}-model-label`, text: t("fieldModel") });
    /** The loaded models as a menu. It takes the place of the text field until "Other…" is chosen. */
    const modelMenu = h("select", {
      id: `${prefix}-model-menu`,
      hidden: true,
      onchange: () => {
        if (modelMenu.value === OTHER_MODEL) {
          showModelField();
          return;
        }
        modelInput.value = modelMenu.value;
        errors.model.set(null);
        modelMenu.removeAttribute("aria-invalid");
        drawEfforts();
      },
    });
    const modelControl = (): HTMLElement => (choices !== null && choice.model() !== null ? choice.button : modelMenu.hidden ? modelInput : modelMenu);
    /** The models the service listed. The menu shows those that match the search, at most MODEL_MENU_LIMIT. */
    let listedModels: readonly ModelOption[] = [];
    /** The host that listed them: at another one they say nothing. */
    let listedHost = "";
    /** The efforts the chosen model takes, where the service said so with its list. */
    const takenEfforts = (): readonly Effort[] | undefined => (listedHost === hostOf(endpoint.value) ? listedModels.find((item) => item.id === modelInput.value.trim())?.efforts : undefined);
    /** The effort that is saved: what the user chose, as the model takes it. Undefined while nothing was chosen. */
    const chosenEffort = (): Effort | undefined => {
      if (choice.picked() === "") {
        return undefined;
      }
      const shown = choices === null ? effortShown(serviceNow(), modelInput.value, choice.picked(), takenEfforts()) : choice.effort();
      return shown === "" ? undefined : (shown as Effort);
    };
    function drawEfforts(): void {
      const efforts = choices === null ? effortChoices(serviceNow(), modelInput.value, takenEfforts()) : [];
      effortField.hidden = efforts.length === 0;
      const shown = effortShown(serviceNow(), modelInput.value, choice.picked(), takenEfforts());
      replace(effortSelect, ...efforts.map((item) => option(item.value, item.label, item.value === shown)));
    }
    const modelSearch = h("input", {
      type: "search",
      id: `${prefix}-model-search`,
      hidden: true,
      placeholder: t("modelSearch"),
      attrs: { spellcheck: "false", autocomplete: "off", "aria-label": t("modelSearch"), "aria-controls": `${prefix}-model-menu` },
      oninput: () => {
        drawModelMenu();
        modelStatus.set(t("modelsShown", shownModels().length, matchingModels().length));
      },
      onkeydown: (event) => {
        // Enter in the search saves nothing.
        if (event.key === "Enter") {
          event.preventDefault();
        }
      },
    });

    /** Back to the text field, for a model the service did not list. */
    function showModelField(): void {
      modelMenu.hidden = true;
      modelSearch.hidden = true;
      modelMenu.removeAttribute("aria-invalid");
      modelInput.hidden = false;
      modelLabel.htmlFor = modelInput.id;
      modelStatus.clear();
      modelInput.focus();
      modelInput.select();
    }
    const key = h("input", {
      type: "password",
      id: `${prefix}-key`,
      placeholder: t("keyPlaceholder"),
      attrs: { autocomplete: "off" },
    });
    /** The stored key is kept only for the origin it was entered for: at another one the field asks for that host's key. */
    const drawKeyPlaceholder = (): void => {
      const stored = existing !== null && existing.apiKey !== "";
      const next = endpointOrigin(FIXED_ENDPOINTS[type] ?? endpoint.value);
      const same = stored && next === endpointOrigin(FIXED_ENDPOINTS[type] ?? existing.endpoint);
      // While the address is not one yet, the field says nothing about a host.
      const text = !stored || next === null ? t("keyPlaceholder") : same ? t("keyKeep") : t("keyPasteFor", hostOf(endpoint.value));
      if (key.placeholder !== text) {
        key.placeholder = text;
      }
    };
    const errors: Record<"name" | "endpoint" | "model" | "key", FieldError> = {
      name: fieldError(name, `${prefix}-name-error`),
      endpoint: fieldError(endpoint, `${prefix}-endpoint-error`),
      model: fieldError(modelInput, `${prefix}-model-error`),
      key: fieldError(key, `${prefix}-key-error`),
    };
    const fields = { name, endpoint, key };
    const modelStatus = inlineStatus("block");
    const saveStatus = inlineStatus();
    /** "Unsaved changes", right after the button that saves them, while a field differs from what the editor opened with. */
    const unsavedNote = inlineStatus();
    const opened = { name: name.value, endpoint: endpoint.value, model: modelInput.value, effort: chosenEffort() };
    const dirty = (): boolean => name.value !== opened.name || endpoint.value !== opened.endpoint || modelInput.value !== opened.model || chosenEffort() !== opened.effort || key.value !== "";
    const drawDirty = (): void => {
      if (dirty()) {
        if (unsavedNote.element.textContent !== t("unsavedChanges")) {
          unsavedNote.set(t("unsavedChanges"));
        }
      } else {
        unsavedNote.clear();
      }
    };
    /** The family that was chosen before the address led away from its maker, and the exact id the field got for it. */
    let left: { family: string; exact: string } | null = null;
    /** The families of the service, the effort and the exact id take the place of the plain field where the maker is known. */
    function drawModelChoice(): void {
      const next = modelChoices(serviceNow());
      if (next?.[0]?.value !== choices?.[0]?.value) {
        const family = choice.model();
        if (family !== null) {
          // The address leads somewhere else now, perhaps only while it is being typed: the field holds the exact model the
          // family stood for, and the family comes back with the address.
          const exact = existing?.model === family ? exactModel(existing) : (choices?.find((item) => item.value === family)?.builtIn ?? "");
          left = { family, exact };
          modelInput.value = exact;
        }
        choices = next;
        const typed = modelInput.value.trim();
        const has = (value: string | undefined): boolean => value !== undefined && next?.some((item) => item.value === value) === true;
        const start = PRESETS.find((item) => item.type === serviceType && has(item.model))?.model;
        const chosen = has(typed) ? typed : typed === "" ? start : typed === left?.exact ? (has(left.family) ? left.family : start) : undefined;
        if (next !== null && chosen !== undefined) {
          modelInput.value = chosen;
        }
        choice.set(next === null ? null : (chosen ?? null), choice.picked());
        drawCustomHint();
      }
      const menu = choices !== null;
      const exact = !menu || choice.model() === null;
      choice.element.hidden = !menu;
      customHint.hidden = !menu || !exact;
      effortHint.hidden = !menu;
      modelHint.hidden = menu;
      loadButton.hidden = menu;
      drawEfforts();
      modelInput.hidden = !exact || (!menu && !modelMenu.hidden);
      if (menu) {
        modelMenu.hidden = true;
        modelSearch.hidden = true;
        modelLabel.htmlFor = choice.button.id;
        modelInput.setAttribute("aria-label", t("modelCustom"));
      } else {
        modelLabel.htmlFor = modelControl().id;
        modelInput.removeAttribute("aria-label");
      }
    }
    const localNote = h("div", { class: "local-note" });
    /** What the address field expects. The sentence about the placeholder is shown only while the address holds one. */
    const endpointHint = h("div", { class: "description" });
    const drawEndpointHint = (): void => {
      // An address that can be edited is exported as entered: a key never belongs in it.
      const text = fixed ? t("endpointFixed") : `${tCode("endpointHint", type)} ${t("endpointKeyHint")}`;
      const whole = !fixed && /<[^<>]*>/.test(endpoint.value) ? `${text} ${t("endpointPlaceholder")}` : text;
      if (endpointHint.textContent !== whole) {
        endpointHint.textContent = whole;
      }
    };
    /**
     * Said under the key field by where the server is: one on this computer usually needs no key, and a key of a
     * provider can run up a bill, which a spend limit there bounds.
     */
    const keyLocalHint = h("span");
    const drawKeyHint = (): void => {
      const text = bySignIn ? "" : ` ${t(isLocal(endpoint.value) ? "keyHintLocal" : "keyHintSpend")}`;
      if (keyLocalHint.textContent !== text) {
        keyLocalHint.textContent = text;
      }
    };

    // Whether this computer allows a host, as far as the editor has asked: looked up ahead of the click, because nothing
    // may be awaited between a click and a permission request.
    const granted = new Map<string, boolean>();
    /** The host the user agreed to in this editor, through "Load models". */
    let consented: string | null = null;
    /** The exact destination named in that consent dialog (its port and path included). */
    let consentedTo: string | null = null;
    /** The destinations agreed to on this computer, read when the editor opens. Until then none counts. */
    let approvedHere: ReadonlySet<string> = new Set();
    void browser.storage.local
      .get(KEY_APPROVED_DESTINATIONS)
      .then((stored) => {
        approvedHere = approvedDestinations(stored[KEY_APPROVED_DESTINATIONS]);
      })
      .catch(() => undefined);
    const lookUp = (): void => {
      void refreshMailConsent();
      const pattern = patternOf(FIXED_ENDPOINTS[type] ?? endpoint.value);
      if (pattern !== null && !granted.has(pattern)) {
        void browser.permissions
          .contains({ origins: [pattern] })
          .then((value) => granted.set(pattern, value))
          .catch(() => undefined);
      }
    };

    function drawLocalNote(): void {
      const local = !bySignIn && isLocal(endpoint.value);
      if (local === (localNote.childElementCount > 0)) {
        return;
      }
      if (!local) {
        replace(localNote);
        return;
      }
      const copied = inlineStatus();
      replace(
        localNote,
        description(t("localServerHint")),
        h(
          "div",
          { class: "row" },
          h("code", { class: "origin", text: location.origin }),
          named(
            button(t("copy"), () =>
              void guard(async () => {
                await navigator.clipboard.writeText(location.origin);
                copied.flash(t("copied"));
              }),
            ),
            location.origin,
          ),
          copied.element,
        ),
        description(t("localServerHow")),
      );
    }

    function readDefinition(): { definition: AccessPointDefinition; newKey: string | null } {
      const effort = chosenEffort();
      return {
        definition: normalizeDefinition({
          type: type as AccessPoint["type"],
          name: name.value,
          enabled: existing?.enabled ?? true,
          endpoint: endpoint.value,
          model: modelInput.value,
          ...(effort === undefined ? {} : { effort }),
        }),
        newKey: key.value.trim() === "" ? null : key.value.trim(),
      };
    }

    /** Shows the problems under their fields and moves the focus to the first one. True when there are none. */
    function showProblems(problems: readonly DefinitionProblem[]): boolean {
      const byField: Record<keyof typeof errors, DefinitionProblem | undefined> = {
        name: problems.find((problem) => problem === "name-missing"),
        endpoint: problems.find((problem) => problem.startsWith("endpoint-")),
        model: problems.find((problem) => problem === "model-missing"),
        key: problems.find((problem) => problem === "key-missing"),
      };
      let first: HTMLElement | null = null;
      for (const field of ["name", "endpoint", "model", "key"] as const) {
        const problem = byField[field];
        errors[field].set(problem === undefined ? null : tCode("problem", problem));
        if (field === "model" && !modelMenu.hidden) {
          // The menu stands in for the field: it carries the mark of the error and takes the focus.
          if (problem === undefined) {
            modelMenu.removeAttribute("aria-invalid");
          } else {
            modelMenu.setAttribute("aria-invalid", "true");
            modelMenu.setAttribute("aria-describedby", errors.model.element.id);
          }
        }
        if (problem !== undefined && first === null) {
          first = field === "model" ? modelControl() : fields[field];
        }
      }
      first?.focus();
      return first === null;
    }

    /**
     * True when the host was already allowed for this very service, or agreed to in this editor, and, for an address
     * that can be edited, this exact destination (port and path included) was agreed to on this computer.
     */
    function alreadyAllowed(pattern: string, definition: AccessPointDefinition): boolean {
      const stored = existing === null ? null : patternOf(existing.endpoint);
      const destination = destinationOf(definition);
      const agreed = destination === null || approvedHere.has(destination) || destination === consentedTo;
      if (requiredOrigins(definition)?.length === 0) {
        // No host to allow: what was agreed to is the whole of it.
        return agreed;
      }
      return granted.get(pattern) === true && (pattern === consented || pattern === stored) && agreed;
    }

    /** Whether the service is asked with a key: the one typed now, or the stored one where it still counts. */
    const hasKey = (definition: AccessPointDefinition, newKey: string | null): boolean => keyFor(existing, definition.endpoint, newKey) !== "";

    /**
     * A new host, or an imported service whose host was never allowed on this
     * computer: explain what will be sent there and ask for the host permission.
     */
    function withConsent(
      definition: AccessPointDefinition,
      withKey: boolean,
      loading: boolean,
      run: (agreed: string | null) => Promise<void>,
      onError: (message: string) => void,
      onClosed: (result: DialogResult) => void = () => undefined,
    ): void {
      const pattern = patternOf(definition.endpoint);
      // What the dialog names, or what was agreed to before: the destination of this very definition, which `run` sends.
      const shown = destinationOf(definition);
      // A service that stopped because the user withdrew the permission to send mail in Thunderbird asks for it again
      // with the host. Others are not asked: where Thunderbird never asked for it, nothing changes.
      const consentLost = mailConsentMissing() && existing?.lastError === DIAGNOSTICS.consentWithdrawn;
      if (pattern === null || (alreadyAllowed(pattern, definition) && !consentLost)) {
        void guard(() => run(shown), onError);
        return;
      }
      void dialog({
        ...consentDialog({ ...definition, key: withKey, saved: existing !== null }, loading),
        onConfirm: async () => {
          const hostless = requiredOrigins(definition)?.length === 0;
          if (!(await requestAccess(hostless ? [] : [pattern]))) {
            throw new Error(t("permissionDeclined"));
          }
          if (hostless) {
            consentedTo = shown;
            await run(shown);
            return true;
          }
          // Agreed to in this editor: nothing else gives it back while the editor is open, and it goes back when the
          // editor closes without saving, unless a service, another open editor or a running sign-in needs it.
          agreedHosts.add(pattern);
          void send("holdHosts", { editor: editorId, origins: [...agreedHosts] }).catch(() => undefined);
          granted.set(pattern, true);
          consented = pattern;
          consentedTo = shown;
          await run(shown);
          return true;
        },
      }).then(onClosed);
    }

    /** Every host this editor agreed to in its consent dialog, until it is saved with the service. */
    const agreedHosts = new Set<string>();
    /** Names this editor to the background, which holds what it agreed to while it is open. */
    const editorId = crypto.randomUUID();

    const save = (): void => {
      const { definition, newKey } = readDefinition();
      // The checks of the background: a key left behind at another host, and a secret in a new address, included.
      if (!showProblems(saveProblems(definition, existing, newKey))) {
        return;
      }
      saveStatus.clear();
      void guard(
        async () => {
          // A new service is saved switched on. While protection is on and the sent mail was not scanned, that asks
          // first. Cancel leaves the editor open with everything that was typed.
          const asked = existing === null ? await askScanFirst(false) : { answer: "on" as const, asked: false };
          if (asked.answer === "cancel") {
            return;
          }
          const waits = asked.answer === "after-scan";
          const saved = waits ? { ...definition, enabled: false } : definition;
          withConsent(
            saved,
            hasKey(saved, newKey),
            false,
            // Unavailable while the request runs: a second click cannot save the service twice.
            (agreed) =>
              whileBusy(saveButton, async () => {
                // The agreement is the destination the dialog named, and the edit is of the service as the editor opened
                // it: a service changed since, in another window or by an import, is not overwritten.
                const { id: savedId } = await send("saveAccessPoint", {
                  id: existing?.id ?? null,
                  definition: saved,
                  apiKey: newKey,
                  approved: agreed,
                  base: existing === null ? null : { type: existing.type, name: existing.name, endpoint: existing.endpoint, model: existing.model, ...(existing.effort === undefined ? {} : { effort: existing.effort }) },
                  editor: editorId,
                });
                // The saved service needs its host; the others this editor agreed to went back with the save.
                agreedHosts.clear();
                if (waits) {
                  // Saved switched off: the background switches it on when the scan has finished.
                  await send("enableAfterScan", { id: savedId });
                  shell.startPolling();
                }
                await shell.refresh();
                closeEditor(savedId);
                // One test right away, so the row says at once whether the service works. It sends no mail.
                runTest(savedId);
              }),
            (message) => saveStatus.set(message, "error"),
          );
        },
        (message) => saveStatus.set(message, "error"),
      );
    };

    const loadModels = (): void => {
      const { definition, newKey } = readDefinition();
      modelStatus.clear();
      if (type === "chatgpt") {
        if (existing === null) {
          return;
        }
        void guard(
          () =>
            whileBusy(loadButton, async () => {
              modelStatus.busy(t("loadModelsBusy"));
              showModels(await send("listModelsFor", { id: existing.id, definition, apiKey: null }));
            }),
          (message) => modelStatus.set(message, "error"),
        );
        return;
      }
      // Only the address has to be right for this: the name and the model can still be empty.
      const problems = checkDefinition(definition, true).filter((problem) => problem.startsWith("endpoint-"));
      errors.endpoint.set(problems[0] === undefined ? null : tCode("problem", problems[0]));
      if (problems.length > 0) {
        endpoint.focus();
        return;
      }
      withConsent(
        definition,
        hasKey(definition, newKey),
        true,
        () =>
          whileBusy(loadButton, async () => {
            // Said only once the question about the host is answered, and taken back when the request fails.
            modelStatus.busy(t("loadModelsBusy"));
            try {
              showModels(await send("listModelsFor", { id: existing?.id ?? null, definition, apiKey: newKey }));
            } catch (error) {
              modelStatus.clear();
              throw error;
            }
          }),
        (message) => modelStatus.set(message, "error"),
        (result) => {
          if (result === "cancel") {
            modelStatus.clear();
          } else {
            // The dialog gave the focus back to the button. The models are what the user asked for.
            modelControl().focus();
          }
        },
      );
    };

    /** The listed models that match the search, by id or name, whatever the case. */
    function matchingModels(): readonly { id: string; label: string }[] {
      const query = modelSearch.value.trim().toLowerCase();
      return query === "" ? listedModels : listedModels.filter((item) => item.id.toLowerCase().includes(query) || item.label.toLowerCase().includes(query));
    }

    function shownModels(): readonly { id: string; label: string }[] {
      return matchingModels().slice(0, MODEL_MENU_LIMIT);
    }

    /** The menu: the model that is set, selected, then the models the search shows, and "Other…" as the way back to typing. */
    function drawModelMenu(): void {
      const current = modelInput.value.trim();
      const listed = listedModels.find((item) => item.id === current);
      const shown = shownModels();
      replace(
        modelMenu,
        current === "" ? option("", t("modelChoose"), true) : null,
        // A model the service did not list stays selected, because loading the list changes nothing by itself. The menu says that it is not on the list.
        current !== "" && listed === undefined ? option(current, t("modelUnlisted", current), true) : null,
        // The model that is set stays in the menu while the search hides it.
        listed !== undefined && !shown.includes(listed) ? option(listed.id, listed.label, true) : null,
        ...shown.map((item) => option(item.id, item.label, item.id === current)),
        option(OTHER_MODEL, t("modelOther")),
      );
    }

    /** Shows the loaded models as a menu, with the model that is set selected and "Other…" as the way back to typing. */
    function showModels(options: ModelOption[]): void {
      if (options.length === 0) {
        modelStatus.set(t("loadModelsNone"));
        modelControl().focus();
        return;
      }
      listedModels = options;
      listedHost = hostOf(endpoint.value);
      drawEfforts();
      modelSearch.value = "";
      // A long list is searched: the menu never holds more than a bounded number of models.
      modelSearch.hidden = options.length <= MODEL_MENU_LIMIT;
      drawModelMenu();
      const current = modelInput.value.trim();
      const listed = options.some((item) => item.id === current);
      modelInput.hidden = true;
      modelMenu.hidden = false;
      modelLabel.htmlFor = modelMenu.id;
      if (current !== "" && !listed) {
        // Not a confirmation: a mistyped model would otherwise look confirmed until the test fails.
        modelStatus.set(t("loadModelsUnlisted", options.length));
      } else if (options.length > MODEL_MENU_LIMIT) {
        modelStatus.set(t("modelsShown", MODEL_MENU_LIMIT, options.length));
      } else {
        modelStatus.set(t("loadModelsDone", options.length), "ok");
      }
      modelMenu.focus();
    }

    const field = (label: string | HTMLElement, control: HTMLElement, error: FieldError, hint: Child[], ...extra: Child[]): HTMLElement =>
      h(
        "div",
        { class: "field" },
        typeof label === "string" ? h("label", { for: control.id, text: label }) : label,
        extra.length === 0 ? control : h("div", { class: "row tight" }, control, ...extra),
        error.element,
        hint.length === 0 ? null : h("div", { class: "description" }, ...hint),
      );

    // Where the key comes from: the link of the preset, also for a service that was added from it earlier.
    const source = preset ?? PRESETS.find((item) => item.type === type && item.endpoint !== "" && item.endpoint === existing?.endpoint) ?? null;
    const keyLink =
      source?.keyUrl !== undefined
        ? externalLink(t("getKey"), source.keyUrl)
        : source?.docsUrl !== undefined
          ? externalLink(t("documentation"), source.docsUrl)
          : null;

    const titleId = `${prefix}-title`;
    const loadButton = button(t("loadModels"), loadModels);
    // The form is submitted by this button and by Enter in a field. While a save runs, neither starts a second one.
    const saveButton = h("button", { type: "submit", class: "primary", text: t("save") });
    // Several things on the pane can be saved: the name says which one this button saves.
    named(saveButton, existing?.name ?? presetName);
    const element = h(
      "form",
      {
        class: "editor",
        attrs: { "aria-labelledby": titleId, novalidate: "" },
        onsubmit: (event) => {
          event.preventDefault();
          if (!isUnavailable(saveButton)) {
            save();
          }
        },
        onkeydown: (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            leaveEditor(true);
          }
        },
        oninput: () => drawDirty(),
        onchange: () => drawDirty(),
      },
      h("h3", { id: titleId, text: existing === null ? t("editorAddTitle", presetName) : t("editorEditTitle", existing.name) }),
      field(t("fieldName"), name, errors.name, []),
      bySignIn ? null : h("div", { class: "field" }, h("label", { for: endpoint.id, text: t("fieldEndpoint") }), endpoint, errors.endpoint.element, endpointHint),
      // The status of "Load models" stands on a line of its own under the row, so that nothing in the row moves when it appears.
      h(
        "div",
        { class: "field" },
        modelLabel,
        choice.element,
        canLoadModels ? h("div", { class: "row tight" }, modelInput, modelMenu, loadButton) : modelInput,
        canLoadModels ? modelSearch : null,
        canLoadModels ? modelStatus.element : null,
        errors.model.element,
        customHint,
        effortHint,
        modelHint,
        plainHint,
      ),
      effortField,
      bySignIn ? null : field(t("fieldKey"), key, errors.key, [t("keyHint"), keyLocalHint, keyLink === null ? null : "\u00a0", keyLink]),
      localNote,
      // Signing in again and signing out of a ChatGPT plan service are done here, not in its row.
      existing !== null && type === "chatgpt" && signedIn(existing) ? signInGroup(existing, () => name.focus()) : null,
      h(
        "div",
        { class: "row" },
        saveButton,
        named(button(t("cancel"), () => leaveEditor(true)), existing?.name ?? presetName),
        unsavedNote.element,
        saveStatus.element,
      ),
    );
    drawLocalNote();
    drawEndpointHint();
    drawKeyHint();
    drawKeyPlaceholder();
    drawModelChoice();
    lookUp();
    const release = (): void => {
      if (agreedHosts.size === 0) {
        return;
      }
      const origins = [...agreedHosts];
      agreedHosts.clear();
      // Undo of the closed editor opens it again: it then asks again before anything is sent there.
      for (const origin of origins) {
        granted.delete(origin);
      }
      consented = null;
      consentedTo = null;
      void send("giveBackHosts", { origins, editor: editorId }).catch(() => undefined);
    };
    const held = (): string[] => [...agreedHosts];
    editor = { id: existing?.id ?? null, serial, element, name: existing?.name ?? presetName, focus: () => name.focus(), dirty, release, held };
    drawList();
    element.scrollIntoView({ block: "nearest" });
    if (focus === "key" && !bySignIn) {
      // Opened from a warning about the key: the field the warning is about takes the focus.
      key.scrollIntoView({ block: "center" });
      key.focus();
    } else {
      name.focus();
      name.select();
    }
  }

  // -------------------------------------------------------------------------
  // The list of services.

  function runTest(id: string): void {
    const running: TestState = { text: t("apTesting"), kind: "busy", stamp: null };
    tests.set(id, running);
    /** What the test is about: an answer for another address, key, model, effort or prompt says nothing about the service any more. */
    const asked = (): string => {
      const point = model?.accessPoints.find((item) => item.id === id);
      return JSON.stringify([point?.type, point?.endpoint, point?.apiKey, point?.model, point?.effort, model?.settings?.prompt]);
    };
    const before = asked();
    drawList();
    void (async () => {
      let result: Omit<TestState, "stamp">;
      try {
        const outcome = await send("testAccessPoint", { id });
        result = outcome.ok ? { text: "", kind: "ok", score: outcome.score, notSpam: outcome.notSpam } : { text: t("apTestFailed", diagnosticSentence(outcome.error)), kind: "error" };
      } catch (error) {
        result = { text: t("apTestFailed", diagnosticSentence(errorText(error))), kind: "error" };
      }
      // A successful test clears the problems of the service: read that first, so the result is tied to the state it left.
      await shell.refresh().catch(() => undefined);
      if (tests.get(id) !== running) {
        // Another test was started meanwhile, or the service is gone.
        return;
      }
      const point = model?.accessPoints.find((item) => item.id === id);
      if (point === undefined || asked() !== before) {
        tests.delete(id);
      } else if (result.kind === "ok" && result.score !== undefined && onToolHold(point)) {
        // An answer of the service asked to use a tool: a sample that passes changes nothing, and the line says so.
        tests.set(id, { text: t("apTestHeld", formatScore(result.score, stringsLocale())), kind: "caution", stamp: stateStamp(point, askedWith()) });
      } else {
        tests.set(id, { ...result, stamp: stateStamp(point, askedWith()) });
      }
      drawList();
    })();
  }

  /**
   * What a test that got answers says: "Works" only when the sample spam email scored above the cutoff and the sample
   * that is not spam did not. A sample that is not spam above the cutoff is said first: real mail would go to Spam.
   * Numbers are written as the page writes them.
   */
  function testVerdict(score: number, notSpam: number | undefined, cutoffNow: number): { text: string; kind: "ok" | "caution" } {
    const locale = stringsLocale();
    if (notSpam !== undefined && isSpam(notSpam, cutoffNow)) {
      return { text: t("apTestNotSpamHigh", formatScore(notSpam, locale), formatScore(cutoffNow, locale)), kind: "caution" };
    }
    return isSpam(score, cutoffNow)
      ? { text: t("apTestScore", formatScore(score, locale), formatScore(cutoffNow, locale)), kind: "ok" }
      : { text: t("apTestScoreLow", formatScore(score, locale), formatScore(cutoffNow, locale)), kind: "caution" };
  }

  /** Forgets test results that a later request has overtaken, for example a test that worked before the key was rejected. */
  function dropStaleTests(points: readonly AccessPoint[]): void {
    for (const [id, test] of tests) {
      const point = points.find((item) => item.id === id);
      if (point === undefined || (test.stamp !== null && test.stamp !== stateStamp(point, askedWith()))) {
        tests.delete(id);
      }
    }
  }

  function statusLines(point: AccessPoint, now: number): HTMLElement[] {
    const lines: HTMLElement[] = [];
    const wish = model?.status.wish;
    const outcome = wish?.servicesOutcome?.ids.includes(point.id) === true ? wish.servicesOutcome : null;
    if (wish?.services.includes(point.id) === true) {
      // The service waits for the scan: said in the words the state of protection uses, with the way to call it off.
      const cancel = button(
        t("wishCancel"),
        () =>
          void guard(async () => {
            await send("clearServiceWish", { id: point.id });
            await shell.refresh();
            // The note goes away with the wish: the keyboard goes back to the box of the service.
            focusRow(point.id, "enabled");
          }),
        "small",
      );
      cancel.dataset.focus = "wish-cancel";
      cancel.setAttribute("aria-label", t("labelNamed", t("wishCancel"), point.name));
      lines.push(h("div", { class: "service-state waiting", attrs: { role: "status" } }, icon("clock"), h("span", { text: tCode("state", "waiting") }), cancel));
    } else if (outcome !== null && outcome.kind !== "on") {
      // The scan it waited for did not run to its end: the service was not switched on, and the row says why.
      lines.push(
        h("div", {
          class: "service-state attention",
          text: t(outcome.kind === "cancelled" ? "serviceRowCancelled" : outcome.kind === "empty" ? "serviceRowNotFound" : "serviceRowErrors"),
          attrs: { role: "status" },
        }),
      );
    } else if (!point.enabled) {
      lines.push(h("div", { class: "service-state off", text: t("apDisabled") }));
    }
    if (outcome !== null && outcome.kind === "on" && point.enabled) {
      lines.push(h("div", { class: "service-state ok", text: t(outcome.scanned === 0 ? "serviceRowOnEmpty" : "serviceRowOn"), attrs: { role: "status" } }));
    }
    // Why it needs attention, as far as the page knows what this computer allows.
    const remedy = point.needsAttention ? remedyFor(point, hostGranted(point)) : null;
    // A missing sign-in is said once: by the line that needs attention when there is one, which also says what to do.
    if (point.type === "chatgpt" && remedy !== "sign-in" && !signedIn(point)) {
      lines.push(h("div", { class: "service-state", text: t("chatgptSignedOut") }));
    }
    if (remedy !== null) {
      // In the row itself the remedy points at the button that stands right below, not at "its row".
      lines.push(h("div", { class: "service-state attention" }, h("strong", { text: t("apNeedsAttention") }), " ", remedy === "sign-in" ? t("remedySignInRow") : tCode("remedy", remedy)));
    }
    if (point.cooldownUntil > now) {
      // What happens meanwhile depends on the other services: it is said only where another one can answer.
      const others = model?.accessPoints.some((item) => item.id !== point.id && item.enabled && !item.needsAttention && item.cooldownUntil <= now) === true;
      const until = formatLogTime(point.cooldownUntil, now);
      // Two things pause a service: its limit, and an answer that took too long while another one could be asked.
      const why = t(isTimeout(point.lastError) ? "apCoolingSlow" : "apCoolingDown", until);
      lines.push(h("div", { class: "service-state paused", text: others ? `${why} ${t("apCoolingOthers")}` : why }));
    }
    // A tool call, a withdrawn permission and a missing permission to connect are named by the line above, with what to
    // do: the last problem would say it twice.
    const saidAbove = remedy === "tool-call" || remedy === "all-spam" || remedy === "consent" || (remedy === "permission" && parseDiagnostic(point.lastError)?.code === "no-permission");
    if (point.lastError !== "" && !saidAbove) {
      // A failure that neither paused the service nor needs the user: say that it simply is tried again.
      const retried = point.enabled && !point.needsAttention && point.cooldownUntil <= now;
      lines.push(h("div", { class: "service-state detail", text: t(retried ? "apLastErrorRetry" : "apLastError", diagnosticSentence(point.lastError)) }));
    }
    const test = tests.get(point.id);
    if (test !== undefined) {
      // The sample is spam: the service works for this add-on only when its score is above the cutoff, as the cutoff is
      // set now. A score that is not would have let the sample pass: said as a caution, in the warning color.
      const cutoffNow = model?.settings?.cutoff ?? null;
      const said = test.score === undefined || cutoffNow === null ? { text: test.text, kind: test.kind } : testVerdict(test.score, test.notSpam, cutoffNow);
      lines.push(
        h(
          "div",
          { class: `service-state test ${said.kind === "caution" ? "attention" : said.kind}`, attrs: { role: said.kind === "error" ? "alert" : "status" } },
          // A test in progress turns the same ring as the scan and the test of selected messages.
          said.kind === "busy" ? h("span", { class: "spinner", attrs: { "aria-hidden": "true" } }) : null,
          said.kind === "busy" ? " " : null,
          said.text,
        ),
      );
    }
    return lines;
  }

  function serviceRow(point: AccessPoint, index: number, count: number, editing: Editor | null, signingIn: boolean): HTMLElement {
    const now = Date.now();
    const enabledId = `enabled-${point.id}`;
    const enabled = h("input", {
      type: "checkbox",
      id: enabledId,
      checked: point.enabled,
      attrs: { "aria-label": t("apUseNamed", point.name), "data-focus": "enabled" },
      onchange: () =>
        void guard(async () => {
          forgetDiscarded();
          if (enabled.checked) {
            // Nothing is switched on before the answer, and the box says so while the question is open.
            enabled.checked = false;
            const { answer } = await askScanFirst(model?.status.wish.services.includes(point.id) === true);
            if (answer === "cancel") {
              return;
            }
            if (answer === "after-scan") {
              await send("enableAfterScan", { id: point.id });
              shell.startPolling();
              await shell.refresh();
              return;
            }
            enabled.checked = true;
          }
          // Only the switch: what the service is and where it sends stay as stored, whatever this page last read.
          try {
            await send("setAccessPointEnabled", { id: point.id, enabled: enabled.checked, keep: editor?.held() ?? [] });
          } catch (error) {
            // Refused (a key is missing, for example): the box shows again what is stored.
            enabled.checked = point.enabled;
            throw error;
          }
        }),
    });
    const withFocus = <T extends HTMLElement>(element: T, focus: string): T => {
      element.dataset.focus = focus;
      return element;
    };
    const test = withFocus(
      button(t("apTest"), () => {
        forgetDiscarded();
        runTest(point.id);
      }),
      "test",
    );
    test.setAttribute("aria-label", t("apTestNamed", point.name));
    if (point.type === "chatgpt" && !signedIn(point)) {
      // Nothing can be asked without a sign-in: the button says what is missing instead of failing.
      setUnavailable(test, true, t("apTestNeedsSignIn"));
    } else {
      setUnavailable(test, tests.get(point.id)?.kind === "busy");
    }
    const edit = withFocus(button(t("edit"), () => openEditor(point.id, null)), "edit");
    edit.setAttribute("aria-label", t("editNamed", point.name));
    const move = (direction: -1 | 1): void => {
      forgetDiscarded();
      void guard(() => send("moveAccessPoint", { id: point.id, direction }));
    };
    const up = withFocus(iconButton("up", t("moveUpNamed", point.name), () => move(-1), "quiet"), "up");
    setUnavailable(up, index === 0);
    const down = withFocus(iconButton("down", t("moveDownNamed", point.name), () => move(1), "quiet"), "down");
    setUnavailable(down, index === count - 1);
    const remove = withFocus(
      iconButton(
        "trash",
        t("removeNamed", point.name),
        () =>
          void dialog({
            title: t("apRemoveTitle", point.name),
            body: [t("apRemoveText")],
            confirmLabel: t("remove"),
            danger: true,
            onConfirm: async () => {
              // Read before the service goes: a sign-in that ends with it leaves the login on OpenAI's own page, which is
              // Thunderbird's, and Sign out said so already for one that ended before.
              const ending = point.type === "chatgpt" && signedIn(point);
              const { revocationConfirmed } = await send("removeAccessPoint", { id: point.id, keep: editor?.held() ?? [] });
              tests.delete(point.id);
              forgetDiscarded();
              if (ending || !revocationConfirmed) {
                await openAiLoginStays(revocationConfirmed ? null : t("chatgptRevocationUnconfirmed"));
              }
            },
          }),
        "quiet",
      ),
      "remove",
    );

    const chatgpt: Child[] = [];
    // A service without a sign-in has the button for it in its row, where the warning leads. It stays while the row is
    // edited: the line above it points at it. Signing in again and signing out are in the editor of the service.
    if (point.type === "chatgpt" && !signedIn(point)) {
      chatgpt.push(h("div", { class: "row service-extra" }, withFocus(named(button(t("chatgptContinue"), () => startChatGpt(point.id)), point.name), "sign-in")));
    }

    const modelName = point.model === "" ? t("apNoModel") : modelText(point);
    const facts: Child[] = [];
    if (point.type !== "chatgpt") {
      // The host is a domain and breaks like one.
      facts.push(`${tCode("type", point.type)} · ${modelName} · `, address(hostOf(point.endpoint)));
    } else {
      // Each thing once: the name says that this is the ChatGPT plan, so the line under it has the address and the model.
      const kind = tCode("type", point.type);
      const email = point.auth?.email ?? "";
      facts.push(point.name.includes(kind) ? null : `${kind} · `, email === "" ? null : address(email), email === "" ? null : " · ", modelName);
      if (signedIn(point)) {
        facts.push("\u00a0 ", externalLink(t("chatgptManageUsage"), USAGE_URL));
      }
    }
    return h(
      "li",
      { class: `service${point.enabled ? "" : " off"}${editing === null ? "" : " editing"}` },
      h(
        "div",
        { class: "service-main" },
        h("span", { class: "service-order", text: String(index + 1), attrs: { "aria-hidden": "true" } }),
        enabled,
        h(
          "div",
          { class: "service-info" },
          h("label", { class: "service-name", for: enabledId }, ...addressed(point.name)),
          h("div", { class: "description service-facts" }, ...facts),
          ...statusLines(point, now),
        ),
        editing === null ? h("div", { class: "service-actions" }, test, edit, up, down, remove) : null,
      ),
      ...chatgpt,
      // An editor that was closed with changes: the confirmation with Undo stands where it stood.
      editing?.element ?? (discardedKey() === point.id ? discardNote.element : null),
      signingIn ? signInPanel : null,
    );
  }

  /**
   * Signing in again and signing out of a ChatGPT plan service: a part of its editor, so that its row says each thing
   * once. Signing out leaves the editor open with what was typed, and the row then offers the sign-in.
   */
  function signInGroup(point: AccessPoint, back: () => void): HTMLElement {
    const email = point.auth?.email ?? "";
    const group = h("div", { class: "field sign-in-group" });
    const again = named(button(t("chatgptSignInAgain"), () => startChatGpt(point.id)), point.name);
    // Where the keyboard goes back to when the sign-in it started has ended.
    again.dataset.focus = "sign-in";
    const out = named(
      button(t("chatgptSignOut"), () =>
        void guard(async () => {
          const { revocationConfirmed } = await send("signOut", { id: point.id });
          // Signed out: the two buttons go, and the keyboard goes on in the editor. Where they stood, the editor says that
          // the login on OpenAI's own page stays in Thunderbird, and how to end it.
          const said = h("div", { class: "description", attrs: { role: "status" } });
          replace(group, said);
          announce(said, t("chatgptLoginStays"));
          back();
          if (!revocationConfirmed) {
            await revocationUnconfirmed(t("chatgptRevocationUnconfirmed"));
          }
        }),
      ),
      point.name,
    );
    const signedInAs = email === "" ? null : h("div", { class: "description" }, ...addressed(t("chatgptSignedInAs", email)));
    replace(group, signedInAs, h("div", { class: "row" }, again, out));
    return group;
  }

  function drawList(): void {
    if (model === null) {
      return;
    }
    const points = model.accessPoints;
    const now = Date.now();
    dropStaleTests(points);
    if (editor !== null && editor.id !== null && !points.some((point) => point.id === editor?.id)) {
      editor = null;
    }
    // The confirmation of a discarded editor goes with its service when that is removed.
    if (discarded !== null && discarded.key !== NEW_SERVICE && !points.some((point) => point.id === discarded?.key)) {
      forgetDiscarded();
    }
    const shown = discardedKey();
    // A row that is built anew takes the confirmation along. The focus it holds stays with it.
    const active = document.activeElement;
    const held = active instanceof HTMLElement && discardNote.element.contains(active) ? active : null;
    const wish = model.status.wish;
    const current = editor;
    // A sign-in in progress belongs to the service it signs in again, or is a new row of its own.
    const signIn = model.status.signIn;
    const signInRow = signIn.url === null ? null : points.some((point) => point.id === signIn.accessPointId) ? signIn.accessPointId : "";
    // How many services can answer now: a paused one says whether another takes over.
    const answering = points.filter((point) => point.enabled && !point.needsAttention && point.cooldownUntil <= now).length;
    const items: Keyed[] = points.map((point, index) => {
      const editing = current !== null && current.id === point.id ? current : null;
      const signingIn = signInRow === point.id;
      return {
        key: point.id,
        signature:
          editing !== null
            ? `editing:${editing.serial}:${index}:${points.length}:${signingIn}`
            : JSON.stringify([
                // What the row shows of the service: the signature is an attribute of the page, so no key or token goes in.
                { ...point, apiKey: point.apiKey !== "", auth: point.auth === null ? null : [point.auth.email, signedIn(point)] },
                index,
                points.length,
                tests.get(point.id) ?? null,
                // The line of a test compares its score with the cutoff.
                tests.get(point.id)?.score === undefined ? null : (model?.settings?.cutoff ?? null),
                point.cooldownUntil > now,
                hostGranted(point),
                signingIn,
                answering,
                shown === point.id,
                wish.services.includes(point.id),
                wish.servicesOutcome?.ids.includes(point.id) === true ? wish.servicesOutcome : null,
              ]),
        build: () => serviceRow(point, index, points.length, editing, signingIn),
      };
    });
    if (current !== null && current.id === null) {
      items.push({ key: "new-service", signature: `new:${current.serial}`, build: () => h("li", { class: "service editing" }, current.element) });
    }
    if (signInRow === "") {
      items.push({ key: "sign-in", signature: "sign-in", build: () => h("li", { class: "service signing-in" }, signInPanel) });
    }
    reconcile(list, items);
    list.hidden = items.length === 0;
    empty.hidden = items.length > 0;
    // The editor of a new service that was closed with changes: its confirmation stands under the list, where the editor stood.
    const pending = shown === NEW_SERVICE;
    if (pending !== (discardNote.element.parentElement === newDraft)) {
      replace(newDraft, pending ? discardNote.element : null);
    }
    newDraft.hidden = !pending;
    if (held !== null && held.isConnected && document.activeElement !== held) {
      held.focus();
    }
    drawDependents();
  }

  /** What depends on protection and on a service that is switched on: the note under the list, and the two settings that wait for a service. */
  function drawDependents(): void {
    const settings = model?.settings;
    if (model === null || settings === null || settings === undefined) {
      return;
    }
    const inUse = model.accessPoints.some((point) => point.enabled);
    const waiting = model.status.wish.waiting;
    const scanning = model.status.scan?.running === true;
    // With protection on and the sent mail not scanned, mail from people the user writes to is sent to the service: the warning
    // of the Overview stands here too, with the button that starts the scan.
    const kind = !inUse ? "" : !settings.protection ? (waiting ? "waiting" : "off") : scanNeeded(model) ? (scanning ? "scanning" : "before-scan") : "";
    scanStatus.update(model);
    // The warning names everything that happens to such mail: sent to the service, and moved when no service gives a verdict.
    const effects = effectsOf(model);
    const drawn = `${kind}:${effects.moved ?? ""}`;
    if (notProtecting.dataset.kind !== drawn) {
      const held = notProtecting.contains(document.activeElement);
      notProtecting.dataset.kind = drawn;
      const scanButton: HTMLButtonElement = button(t("scanStart"), () =>
        void whileBusy(scanButton, () =>
          guard(async () => {
            await send("startScan", { from: null, to: null });
            shell.startPolling();
            await shell.refresh();
          }),
        ),
      );
      scanButton.dataset.focus = "scan";
      if (kind === "scanning") {
        // The scan is running: its progress stands under the warning, and the button has nothing to start.
        setUnavailable(scanButton, true, t("errorScanRunning"));
      }
      replace(
        notProtecting,
        kind === ""
          ? null
          : kind === "before-scan" || kind === "scanning"
            ? bar("warning", [beforeScanText(effects, true, settings.observation)], [scanButton])
            : bar("information", [kind === "waiting" ? `${t("wishWaiting")} ${t("aiWaitingNoMail")}` : t("aiProtectionOff")], [
                button(t("aiShowSetup"), () => shell.go("overview", { kind: "protect" })),
              ]),
        kind === "before-scan" || kind === "scanning" ? scanStatus.element : null,
      );
      if (held && !notProtecting.contains(document.activeElement)) {
        // The warning went away with the scan, and its button with it: the keyboard goes on with the first service.
        (notProtecting.querySelector<HTMLElement>("button") ?? list.querySelector<HTMLElement>('[data-focus="enabled"]') ?? presetSelect).focus();
      }
    }
    cutoffUnused.hidden = inUse;
    promptUnused.hidden = inUse;
    // With no service at all the link says what it leads to: the control that adds one.
    const lead = model.accessPoints.length === 0 ? t("step2Add") : t("openAi");
    for (const link of root.querySelectorAll<HTMLElement>("button.to-services")) {
      if (link.textContent !== lead) {
        link.textContent = lead;
      }
    }
    // A hidden note would still be read as part of the description, so it is named only while it shows.
    // A field that shows an error is described by the error until it is corrected.
    if (!cutoff.hasAttribute("aria-invalid")) {
      cutoff.setAttribute("aria-describedby", inUse ? "cutoff-hint" : "cutoff-unused cutoff-hint");
    }
    if (!prompt.hasAttribute("aria-invalid")) {
      prompt.setAttribute("aria-describedby", inUse ? "prompt-hint" : "prompt-unused prompt-hint");
    }
  }

  function maybeWelcome(): void {
    const settings = model?.settings;
    if (settings === null || settings === undefined || settings.chatgptWelcomeShown || welcomeOpen) {
      return;
    }
    if (model?.accessPoints.some(signedIn) !== true) {
      return;
    }
    // Shown once, after the first sign-in with ChatGPT plan use.
    welcomeOpen = true;
    void dialog({
      title: t("chatgptWelcomeTitle"),
      body: [t("chatgptWelcomeText"), h("p", {}, externalLink(t("chatgptManageUsage"), USAGE_URL))],
      confirmLabel: t("chatgptWelcomeGotIt"),
      hideCancel: true,
    }).then(async () => {
      welcomeOpen = false;
      await guard(() => send("welcomeShown", {}));
    });
  }

  drawPresetHint();
  drawPromptState();

  return {
    render(next: Model) {
      model = next;
      const settings = next.settings;
      if (settings === null) {
        return;
      }
      drawSignIn();
      drawList();
      // Never overwrite text the user is typing.
      if (prompt.value === promptStored) {
        prompt.value = settings.prompt;
      }
      promptStored = settings.prompt;
      drawPromptState();
      // Written the way the language of the page writes numbers, like the scores next to it: 0.85, or 0,85 in Polish.
      const storedCutoff = formatScore(settings.cutoff, stringsLocale());
      if (mayRedraw({ value: cutoff.value, focused: document.activeElement === cutoff }, cutoffShown, storedCutoff, sameNumber)) {
        cutoff.value = storedCutoff;
        cutoffShown = storedCutoff;
      }
      sayCutoff();
      const storedTime = String(settings.answerSeconds);
      if (mayRedraw({ value: answerTime.value, focused: document.activeElement === answerTime }, answerTimeShown, storedTime, sameNumber)) {
        answerTime.value = storedTime;
        answerTimeShown = storedTime;
      }
      neverReplies.checked = settings.neverSendReplies;
      trustPassed.checked = settings.trustPassedSenders;
      newAccountsAi.checked = settings.newAccountsAi;
      keepUnfound.checked = settings.keepUnfoundReplies;
      keepUnfound.disabled = !settings.neverSendReplies;
      othersNote.textContent = othersDecide(next).join("");
      othersNote.hidden = othersNote.textContent === "";
      maybeWelcome();
    },
    grantsChanged(next) {
      // The rows say which services this computer allows.
      if (model === next && next.settings !== null) {
        drawList();
      }
    },
    reveal(intent: Intent) {
      if (intent.kind === "ai-add") {
        presetSelect.scrollIntoView({ block: "center" });
        presetSelect.focus();
      } else if (intent.kind === "ai-edit") {
        openEditor(intent.id, null, intent.focus ?? "name");
      } else if (intent.kind === "ai-service") {
        // A warning that several services share leads to the first of them: its Edit button takes the focus.
        const row = [...list.querySelectorAll<HTMLElement>("li")].find((item) => item.dataset.key === intent.id);
        const target = row?.querySelector<HTMLElement>('[data-focus="edit"]') ?? null;
        target?.scrollIntoView({ block: "center" });
        target?.focus();
      }
    },
    unsaved() {
      // The prompt, an open editor with changes, a cutoff or a time that was typed and not saved yet, and a pasted sign-in address
      // that was not sent yet: all of it is lost with the page. An editor that was closed with Cancel holds nothing
      // unsaved: its changes were discarded on purpose.
      const cutoffTyped = cutoffShown !== null && cutoff.value !== cutoffShown && !sameNumber(cutoff.value, cutoffShown);
      const timeTyped = answerTimeShown !== null && answerTime.value !== answerTimeShown;
      return promptDirty() || editor?.dirty() === true || cutoffTyped || timeTyped || (pasted.isConnected && pasted.value.trim() !== "");
    },
    leave() {
      // The confirmation of a discarded editor is history once the pane is left, like every confirmation in place. An open editor stays as it is.
      if (discarded !== null) {
        forgetDiscarded();
        drawList();
      }
      // What became of services that waited for the scan was said here and is history once the pane is left.
      if (model?.status.wish.servicesOutcome !== null && model?.status.wish.servicesOutcome !== undefined) {
        void send("clearServiceWish", { id: null })
          .then(() => shell.refresh())
          .catch(() => undefined);
      }
    },
  };
}
