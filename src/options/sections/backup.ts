// Export and import: one file with the lists, the settings and the AI services
// without their secrets.

import { buildPublicDomains } from "../../core/address";
import { ADDED_SHOWN, importCountProblem, importedModel, replacePreview } from "../../core/exportImport";
import type { AddedEntry, ForwardingAdded, ImportMode, PublicChanges } from "../../core/exportImport";
import { folderKey } from "../../core/ports";
import { ACCESS_POINT_TYPES } from "../../core/settings";
import { EFFORTS } from "../../core/types";
import { effortOf } from "../../ai/newest";
import { checkImportedDefinition, routeOf } from "../../ai/presets";
import { BUNDLED_PUBLIC_DOMAINS } from "../../data/publicDomains";
import { t, tCode, tn } from "../../tb/i18n";
import { RequestError, send } from "../../tb/protocol";
import type { ImportReply } from "../../tb/protocol";
import { addressed, bar, button, byId, closeButton, description, dialog, download, errorText, guard, h, inlineStatus, learnMore, named, option, paneLink, replace, tNodes, whileBusy } from "../dom";
import type { Child } from "../dom";
import { firstFew } from "../format";
import type { AccessPoint, AccessPointType, Effort, FolderRef, Settings } from "../../core/types";
import type { AccountView, Model } from "../model";
import { choiceText, modelChoices } from "../modelChoice";
import type { Section } from "../section";

/** The largest file the import reads: far above any backup of Block Spam, far below what would strain the computer. */
const IMPORT_FILE_MAX_MB = 50;

/** One added entry as the report names it: a public provider says what it does, an override says what it beats. */
function addedText(entry: AddedEntry, list: "white" | "black"): string {
  if (entry.publicProvider) {
    return t(list === "white" ? "importAddedPublicWhite" : "importAddedPublicBlack", entry.value);
  }
  return entry.overrides ? t(list === "white" ? "importAddedOverWhite" : "importAddedOverBlack", entry.value) : entry.value;
}

/**
 * The forwarding mailboxes a replacing file adds, those its white list trusts marked and named first, and what that
 * means for AI services. The first ten are named, the rest counted.
 */
function forwardingText(added: readonly ForwardingAdded[]): string {
  const ordered = [...added].sort((a, b) => Number(b.white) - Number(a.white));
  const names = ordered.slice(0, ADDED_SHOWN).map((item) => (item.white ? t("importForwardingWhite", item.address) : item.address)).join(", ");
  const more = ordered.length - Math.min(ordered.length, ADDED_SHOWN);
  return more === 0 ? t("importForwarding", names) : t("importForwardingMore", names, more);
}

/**
 * What a replacing file does to the public mail providers: the providers it treats as company domains, the domains it
 * treats as providers, Smart switched off, and its entries that trust or block a whole provider.
 */
function publicLines(changes: PublicChanges): string[] {
  const lines: string[] = [];
  const { removed, added } = changes;
  if (removed.names.length > 0) {
    lines.push(removed.more === 0 ? t("importPublicRemoved", removed.names.join(", ")) : t("importPublicRemovedMore", removed.names.join(", "), removed.more));
  }
  if (added.names.length > 0) {
    lines.push(added.more === 0 ? t("importPublicAdded", added.names.join(", ")) : t("importPublicAddedMore", added.names.join(", "), added.more));
  }
  if (changes.smartOff) {
    lines.push(t("importSmartOff"));
  }
  if (changes.entries.shown.length > 0) {
    const names = changes.entries.shown.map((entry) => t(entry.list === "white" ? "importAddedPublicWhite" : "importAddedPublicBlack", entry.value)).join("; ");
    lines.push(changes.entries.more === 0 ? t("importPublicEntries", names) : t("importPublicEntriesMore", names, changes.entries.more));
  }
  return lines;
}

/** The public mail providers in effect with these lists, as the background takes them. */
function publicDomainsOf(settings: Pick<Settings, "publicDomainsAdded" | "publicDomainsRemoved">): ReadonlySet<string> {
  return buildPublicDomains(BUNDLED_PUBLIC_DOMAINS, settings.publicDomainsAdded, settings.publicDomainsRemoved);
}

/** Folders by account, as the panes name them: "Work (Sent, Clients)". */
function foldersText(folders: readonly FolderRef[], accounts: readonly AccountView[]): string {
  const byAccount = new Map<string, string[]>();
  for (const folder of folders) {
    const account = accounts.find((candidate) => candidate.id === folder.accountId);
    const name = account?.folders.find((candidate) => folderKey(candidate) === folderKey(folder))?.name ?? folder.path;
    byAccount.set(folder.accountId, [...(byAccount.get(folder.accountId) ?? []), name]);
  }
  return [...byAccount].map(([accountId, names]) => `${accounts.find((account) => account.id === accountId)?.name ?? accountId} (${names.join(", ")})`).join(", ");
}

/**
 * What the question before "Replace everything" says about a parsed file, a line each: first the entries per list and
 * the AI services with their hosts, then whether its prompt and cutoff differ from those here, and what it changes about the scan, the choices
 * that keep mail away from AI services and what starts acting on mail. Empty when the file cannot be read so.
 */
function replaceSummary(
  file: unknown,
  settings:
    | (Pick<Settings, "prompt" | "cutoff" | "noVerdictAction" | "observation" | "protection"> &
        Partial<
          Pick<
            Settings,
            | "neverSendReplies"
            | "keepUnfoundReplies"
            | "trustPassedSenders"
            | "newAccountsAi"
            | "forwardingMailboxes"
            | "sentFoldersAdded"
            | "sentFoldersRemoved"
            | "monitoredFoldersAdded"
            | "screeningFolders"
            | "smart"
            | "publicDomainsAdded"
            | "publicDomainsRemoved"
          >
        >)
    | null,
  accounts: readonly AccountView[] = [],
  here: readonly Pick<AccessPoint, "type" | "endpoint" | "model" | "effort">[] = [],
): string[] {
  if (typeof file !== "object" || file === null) {
    return [];
  }
  const record = file as Record<string, unknown>;
  const entries = Array.isArray(record.entries) ? (record.entries as unknown[]) : [];
  const count = (list: string): number => entries.filter((entry) => typeof entry === "object" && entry !== null && (entry as { list?: unknown }).list === list).length;
  const services = (Array.isArray(record.accessPoints) ? (record.accessPoints as unknown[]) : []).map((item) => {
    const point = (typeof item === "object" && item !== null ? item : {}) as { name?: unknown; type?: unknown; endpoint?: unknown; model?: unknown; effort?: unknown };
    // The service as the import installs it: the fixed address of a provider-bound type, whatever the file says, and the
    // fields trimmed. Its host is where its scoring requests go.
    const type = typeof point.type === "string" && (ACCESS_POINT_TYPES as readonly string[]).includes(point.type) ? (point.type as AccessPointType) : null;
    const read = { name: typeof point.name === "string" ? point.name : "", endpoint: typeof point.endpoint === "string" ? point.endpoint : "", model: typeof point.model === "string" ? point.model : "" };
    const chosen = EFFORTS.find((item) => item === point.effort);
    const definition = type === null ? { type: null, ...read } : checkImportedDefinition({ type, enabled: false, ...read, model: importedModel(record, { type, ...read }) }).definition;
    const route = definition.type === null ? null : routeOf({ type: definition.type, endpoint: definition.endpoint });
    let host = "";
    try {
      host = new URL(route ?? definition.endpoint).host;
    } catch {
      host = "";
    }
    const { name, model } = definition;
    // The service here that the file's service takes the place of: one of the same type at the same route, which the
    // user agreed to. A model or an effort that differs from it is named with the one it replaces.
    const replaced = route === null ? [] : here.filter((other) => other.type === definition.type && routeOf(other) === route);
    /** "Luna (newest), Medium" for a family, the id as it is for an exact model, with the effort where one is sent. */
    const modelSaid = (id: string, effort: Effort | undefined): string => {
      if (definition.type === null || id === "") {
        return id;
      }
      const service = { type: definition.type, endpoint: definition.endpoint };
      return choiceText(modelChoices(service)?.find((item) => item.value === id)?.label ?? id, effortOf({ ...service, model: id, ...(effort === undefined ? {} : { effort }) }) ?? "");
    };
    const now = modelSaid(model, chosen);
    const before = replaced.length > 0 && !replaced.some((other) => modelSaid(other.model, other.effort) === now) ? modelSaid(replaced[0]?.model ?? "", replaced[0]?.effort) : null;
    const said = [
      host,
      model === "" ? "" : before === null || before === "" ? t("importReplaceModel", now) : t("importReplaceModelChanged", now, before),
    ].filter((part) => part !== "");
    return said.length === 0 ? name : `${name} (${said.join(", ")})`;
  });
  const fileSettings = (typeof record.settings === "object" && record.settings !== null ? record.settings : {}) as {
    prompt?: unknown;
    cutoff?: unknown;
  };
  const lines = [t("importReplaceSummary", count("white"), count("black"), services.length === 0 ? t("importReplaceNoServices") : services.join(", "))];
  // The prompt goes with every message an AI service gets: its length is said, which shows a prompt far longer than one written by hand.
  if (settings !== null && typeof fileSettings.prompt === "string" && fileSettings.prompt !== settings.prompt) {
    lines.push(t("importReplacePrompt", fileSettings.prompt.length, settings.prompt.length));
  }
  if (settings !== null && fileSettings.cutoff !== settings.cutoff) {
    lines.push(t("importReplaceCutoff"));
  }
  // Resolved as the import resolves them, with the accounts named as the background names them.
  const preview = replacePreview(file, {
    settings: settings ?? { noVerdictAction: "leave", observation: false, protection: false },
    accounts: accounts.map((account) => ({ id: account.id, name: account.name, email: account.emails[0] ?? null })),
    sentDefaults: accounts.flatMap((account) => account.sentDefaults),
    folders: new Set(accounts.flatMap((account) => account.folders.map(folderKey))),
    // The rules the import applies to the folders of the file, with the folders and their roles as the menus have them.
    folderFacts: accounts.flatMap((account) => account.folders),
    inboxes: accounts.flatMap((account) => account.inboxes),
    publicDomainsOf,
  });
  const names = (ids: readonly string[]): string => ids.map((id) => accounts.find((account) => account.id === id)?.name ?? id).join(", ");
  // What the file says about the scan of the sent mail: with it no scan runs, so the people the user writes to who
  // are not on its white list count as unknown senders; without it the scan is still to be done.
  lines.push(preview.scanned.length > 0 ? t("importReplaceScanned", names(preview.scanned)) : t("importReplaceScannedNone"));
  lines.push(...publicLines(preview.publicProviders));
  lines.push(...effectLines(preview, preview.withoutAi.length === 0 ? "" : names(preview.withoutAi), accounts));
  return lines;
}

/**
 * What a Replace changes about mail, as the question before it and the report after it say it: the choices of the
 * file that keep mail away from AI services (`withoutAi` names the accounts here, "" for none), what sends more mail
 * to them (mailboxes judged by the original sender, contacts no longer learned), the folders the file starts to act
 * on, and what starts acting on mail.
 */
function effectLines(effects: Pick<ImportReply, "forwardNever" | "repliesNever" | "unfoundKept" | "trustPassed" | "newAccountsOff" | "forwarding" | "sentRemoved" | "monitoredAdded" | "screeningSet" | "movesMail" | "observationOff">, withoutAi: string, accounts: readonly AccountView[]): string[] {
  const lines: string[] = [];
  if (withoutAi !== "") {
    lines.push(t("importWithoutAi", withoutAi));
  }
  if (effects.forwardNever) {
    lines.push(t("importForwardNever"));
  }
  if (effects.repliesNever) {
    lines.push(t("importRepliesNever"));
  }
  if (effects.unfoundKept) {
    lines.push(t("importUnfoundKept"));
  }
  if (effects.trustPassed !== null) {
    lines.push(t(effects.trustPassed ? "importTrustPassedOn" : "importTrustPassedOff"));
  }
  if (effects.newAccountsOff) {
    lines.push(t("importNewAccountsOff", t("accountAskAi"), t("catIncoming")));
  }
  if (effects.forwarding.length > 0) {
    lines.push(forwardingText(effects.forwarding));
  }
  if (effects.sentRemoved.length > 0) {
    lines.push(t("importSentRemoved", foldersText(effects.sentRemoved, accounts)));
  }
  if (effects.monitoredAdded.length > 0) {
    lines.push(t("importMonitoredAdded", foldersText(effects.monitoredAdded, accounts)));
  }
  if (effects.screeningSet.length > 0) {
    lines.push(t("importScreeningSet", foldersText(effects.screeningSet, accounts)));
  }
  if (effects.movesMail !== null) {
    lines.push(t(effects.movesMail === "junk" ? "importMovesMail_junk" : "importMovesMail_screening"));
  }
  if (effects.observationOff) {
    lines.push(t("importObservationOff"));
  }
  return lines;
}

/** A pane that a line of the report names: a link that opens it. */
function pane(name: string, label: string): HTMLAnchorElement {
  return paneLink(name, label, () => {
    location.hash = name;
  });
}

function reportLines(report: ImportReply, accounts: readonly AccountView[]): (string | Child[])[] {
  const lines: (string | Child[])[] = [t("importEntries", report.entriesAdded, report.entriesReplaced, report.entriesUnchanged)];
  // The entries that changed sides are named: whether to keep the import depends on which senders they are.
  // The first ten of each side, then how many more.
  const white = firstFew(report.movedToWhite);
  if (white.shown.length > 0) {
    lines.push(white.more === 0 ? t("importMovedWhite", white.shown.join(", ")) : t("importMovedWhiteMore", white.shown.join(", "), white.more));
  }
  const black = firstFew(report.movedToBlack);
  if (black.shown.length > 0) {
    lines.push(black.more === 0 ? t("importMovedBlack", black.shown.join(", ")) : t("importMovedBlackMore", black.shown.join(", "), black.more));
  }
  // What a merge added, named like what it moved: an entry for a public provider or one that beats the other list first.
  for (const list of ["white", "black"] as const) {
    const shown = report.added[list].map((entry) => addedText(entry, list));
    const total = list === "white" ? report.added.whiteCount : report.added.blackCount;
    if (shown.length > 0) {
      const more = Math.max(0, total - Math.min(total, ADDED_SHOWN));
      const names = shown.join("; ");
      if (list === "white") {
        lines.push(more === 0 ? t("importAddedWhite", names) : t("importAddedWhiteMore", names, more));
      } else {
        lines.push(more === 0 ? t("importAddedBlack", names) : t("importAddedBlackMore", names, more));
      }
    }
  }
  if (report.mode === "replace") {
    lines.push(t("importReplaced", report.accessPoints));
    lines.push(report.scannedAccounts.length > 0 ? t("importScanned", report.scannedAccounts.join(", ")) : t("importScannedNone"));
    lines.push(...publicLines(report.publicProviders));
    lines.push(...effectLines(report, report.withoutAi.join(", "), accounts));
    if (report.addressMissing.length > 0) {
      lines.push(tNodes("importAddressMissing", report.addressMissing.join(", "), pane("ai", t("catAi"))));
    }
  }
  if (report.servicesOff > 0) {
    lines.push(tNodes("importServicesOff", String(report.servicesOff), pane("ai", t("catAi"))));
  }
  if (report.unconfirmed.length > 0) {
    // Block Spam no longer uses the replaced sign-ins; that OpenAI ended their sessions is not certain, and the next start asks again.
    lines.push(t("revocationUnconfirmedOf", report.unconfirmed.join(", ")));
  }
  if (report.signInsEnded) {
    // As after Reset: ending the replaced sign-ins does not end the login on OpenAI's own page in Thunderbird.
    lines.push(t("chatgptLoginStays"));
  }
  if (report.noVerdictKept) {
    lines.push(tNodes("importNoVerdictKept", pane("incoming", t("catIncoming"))));
  }
  for (const item of report.skipped) {
    lines.push(
      item.kind === "scan"
        ? t(item.ambiguous === true ? "importSkippedScanAmbiguous" : "importSkippedScan", item.account)
        : item.ownDomain === true
          ? t("importSkippedOwnDomain", item.item)
          : item.ownAddress === true
            ? t("importSkippedOwnAddress", item.item)
            : item.unmatchable !== undefined
              ? t(item.unmatchable === "hidden" ? "importSkippedHidden" : "importSkippedTooLong", item.item)
              : item.refused === true
              ? t("importSkippedRefused", item.item)
              : item.account === ""
                ? t("importSkippedFolder", item.item)
                : item.ambiguous === true
                  ? t("importSkippedAmbiguous", item.item, item.account)
                  : t("importSkippedAccount", item.item, item.account),
    );
  }
  // The background names the first skipped items and counts the rest.
  if (report.skippedMore > 0) {
    lines.push(tn("importSkippedMore", report.skippedMore));
  }
  return lines;
}

export function backupSection(): Section {
  const root = byId("backup");
  // The file input itself stays hidden: its button and its text would come from the
  // platform, in the language of Thunderbird rather than of these strings.
  const file = h("input", { type: "file", hidden: true, tabIndex: -1, attrs: { accept: "application/json,.json", "aria-hidden": "true" } });
  const fileName = h("span", { class: "file-name", id: "import-file-name", text: t("importNoFile") });
  const choose = button(t("importChoose"), () => file.click());
  choose.setAttribute("aria-describedby", "import-file-name");
  // The label next to it says "Mode:". The name says of what.
  const mode = h("select", { id: "import-mode", attrs: { "aria-label": t("importModeName") } }, option("merge", t("importMerge")), option("replace", t("importReplace")));
  const problem = h("div", { class: "field-error", hidden: true, attrs: { role: "alert" } });
  // It can take the focus, for when the Undo button that was pressed is gone: then it reads what was restored.
  const report = h("div", { class: "import-report notice", tabIndex: -1, attrs: { role: "group" } });
  /** Set while the last merge can still be taken back. */
  let undoable = false;
  /** What the page shows, for the line about the file before "Replace everything". */
  let current: Model | null = null;
  const exportStatus = inlineStatus();
  /** The close button of the report and of what its Undo says: both stay until the next import or until the pane is left. */
  const closeReport = (): HTMLButtonElement =>
    closeButton(() => {
      // The bar goes away with its button: the keyboard goes back to where the next file is chosen.
      choose.focus();
      report.removeAttribute("aria-label");
      replace(report);
      if (undoable) {
        // Closed for good: the merge cannot be taken back any more, like after the pane was left.
        undoable = false;
        void send("forgetImport", {}).catch(() => undefined);
      }
    });

  // Nothing to import before a file is chosen: the button is unavailable until then.
  const importButton = button(t("importButton"), () => void whileBusy(importButton, runImport).then(drawImport));
  function drawImport(): void {
    const empty = file.files?.[0] === undefined;
    if (empty && document.activeElement === importButton) {
      // The file is used up and the button about to be unavailable again: the keyboard goes back to where the next
      // file is chosen. The focus moves first, so that the focus ring moves with it.
      choose.focus();
    }
    importButton.disabled = empty;
  }
  drawImport();

  file.addEventListener("change", () => {
    const chosen = file.files?.[0]?.name;
    fileName.textContent = chosen ?? t("importNoFile");
    // The whole name, for when it is too long for its line.
    fileName.title = chosen ?? "";
    showProblem(null);
    drawImport();
  });

  function showProblem(message: string | null): void {
    problem.textContent = message ?? "";
    problem.hidden = message === null;
  }

  async function runImport(): Promise<void> {
    const chosen = file.files?.[0];
    replace(report);
    if (chosen === undefined) {
      return;
    }
    // Checked before the file is read: a file chosen by mistake can be large enough to strain the computer.
    if (chosen.size > IMPORT_FILE_MAX_MB * 1024 * 1024) {
      showProblem(t("importTooLarge", IMPORT_FILE_MAX_MB));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await chosen.text()) as unknown;
    } catch {
      showProblem(t("importNotJson"));
      return;
    }
    const selected = mode.value as ImportMode;
    const apply = async (): Promise<void> => {
      const result = await send("importData", { file: parsed, mode: selected });
      showProblem(null);
      const undoId = result.undoId;
      undoable = undoId !== null;
      // A merge that added or moved entries can be taken back, exactly.
      const undo: HTMLButtonElement | null =
        undoId === null
          ? null
          : button(t("undo"), () =>
              void whileBusy(undo as HTMLButtonElement, () =>
                guard(
                  async () => {
                    const undone = await send("undoImport", { id: undoId });
                    undoable = false;
                    const text = [t("importUndone", undone.removed, undone.restored), ...(undone.changedSince > 0 ? [tn("undoChangedSince", undone.changedSince)] : [])].join(" ");
                    const box = bar("information", [text], [closeReport()]);
                    box.setAttribute("role", "status");
                    report.setAttribute("aria-label", text);
                    replace(report, box);
                    // The button that was pressed is gone: the confirmation takes the focus, so that the keyboard stays here.
                    report.focus({ preventScroll: true });
                  },
                  (message) => showProblem(message),
                ),
              ),
            );
      if (undo !== null) {
        // The name says what is taken back.
        named(undo, t("importTitle"));
      }
      // The import is done: its result and its Undo are shown first, and its lines are added one at a time, so that
      // nothing of a large report can keep them from showing.
      const list = h("ul");
      report.removeAttribute("aria-label");
      replace(report, bar("success", [h("strong", { text: t("importDone") }), list], [undo, closeReport()]));
      report.firstElementChild?.setAttribute("role", "status");
      for (const line of reportLines(result, current?.accounts ?? [])) {
        list.append(h("li", {}, ...(typeof line === "string" ? addressed(line) : line)));
      }
      file.value = "";
      fileName.textContent = t("importNoFile");
      fileName.removeAttribute("title");
    };
    // A file that holds more than an import takes is refused before the line about it is drawn, as the import would
    // refuse it: what that line reads is then bounded, so that no file can tie up the page.
    const tooMany = importCountProblem(parsed);
    if (tooMany !== null) {
      showProblem(`${tCode("invalid", "import-invalid")} ${t("errorDetail", tooMany)}`);
      return;
    }
    try {
      if (selected === "replace") {
        // What the file brings is read before the decision; what else it changes has its own section, which says how much that is.
        const [brings = "", ...changes] = replaceSummary(parsed, current?.settings ?? null, current?.accounts ?? [], current?.accessPoints ?? []);
        await dialog({
          title: t("importReplaceTitle"),
          body: [t("importReplaceText"), brings].filter((line) => line !== ""),
          parts: changes.length === 0 ? [] : [{ title: t("importReplacePart", changes.length), points: changes.map((line) => addressed(line)) }],
          confirmLabel: t("importReplaceConfirm"),
          danger: true,
          onConfirm: apply,
        });
      } else {
        await apply();
      }
    } catch (error) {
      // What is wrong with the file is a diagnostic in English: it follows the sentence in the user's language.
      showProblem(error instanceof RequestError && error.code !== "" ? `${errorText(error)} ${t("errorDetail", error.message)}` : errorText(error));
    }
  }

  replace(
    root,
    h("h1", { text: t("catBackup"), tabIndex: -1 }),
    h("p", { class: "lead", text: t("backupLead") }),
    h("h2", { text: t("exportTitle") }),
    description(t("exportHint")),
    h(
      "div",
      { class: "row" },
      button(t("exportButton"), () =>
        void guard(
          async () => {
            const result = await send("exportData", {});
            download(`block-spam-export-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(result.file, null, 2));
            const done = result.skipped > 0 ? t("exportSkipped", result.skipped) : t("exportDone");
            const notes = [
              ...(result.shortened > 0 ? [t("exportShortened", result.shortened)] : []),
              // A stored address that is no address is left out: it could hold a secret.
              ...(result.invalid.length > 0 ? [t("exportAddressLeftOut", result.invalid.join(", "))] : []),
            ];
            exportStatus.set([done, ...notes].join(" "), "ok");
          },
          (message) => exportStatus.set(message, "error"),
        ),
      ),
      exportStatus.element,
    ),
    h("h2", { text: t("importTitle") }),
    description(t("importHint"), learnMore(t("importTitle"), t("importMore"))),
    h("div", { class: "row" }, choose, fileName, file),
    h("div", { class: "row" }, h("label", { for: "import-mode", text: t("importModeLabel") }), mode, importButton),
    problem,
    report,
  );

  return {
    render(model: Model) {
      // Only the line before "Replace everything" reads it: the prompt and the cutoff of the file are compared with these.
      current = model;
    },
    leave() {
      // What the last import did was said here and is history once the pane is left, like every confirmation in place.
      report.removeAttribute("aria-label");
      replace(report);
      exportStatus.clear();
      if (undoable) {
        undoable = false;
        void send("forgetImport", {}).catch(() => undefined);
      }
    },
  };
}
