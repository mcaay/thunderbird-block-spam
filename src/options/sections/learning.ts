// Learning: the Sent folders per account and the manual scan of sent mail.

import type { SettingsPatch } from "../../core/edit";
import { folderCandidates } from "../../core/folders";
import type { FolderRef, Settings } from "../../core/types";
import { t } from "../../tb/i18n";
import { send } from "../../tb/protocol";
import { wishOutcomeText } from "../../tb/stateText";
import { button, byId, description, fieldError, guard, h, iconButton, learnMore, reconcile, removedRows, replace, setUnavailable, withMore } from "../dom";
import { endOfLocalDay, isoDayStart } from "../fields";
import { chosenIn, hasFolder, sentFolders, withoutFolder } from "../model";
import type { AccountView, Model } from "../model";
import type { Section, Shell } from "../section";
import { folderEditors } from "./folderEditor";
import { scanStatusView } from "./scanStatus";

function update(patch: SettingsPatch): Promise<unknown> {
  return send("updateSettings", { patch });
}

interface DateField {
  element: HTMLElement;
  input: HTMLInputElement;
  setDisabled(disabled: boolean): void;
}

/**
 * A date typed as YYYY-MM-DD whatever the language (decided by the owner on 2026-11-28), with a button that opens
 * Thunderbird's own calendar. Thunderbird's date field writes a date in the order of the language, so it stays
 * invisible at the foot of the button and lends only its calendar.
 */
function isoDateField(id: string, pickLabel: string, onEdit: () => void): DateField {
  const input = h("input", {
    type: "text",
    id,
    class: "iso-date",
    attrs: { inputmode: "numeric", autocomplete: "off", spellcheck: "false", maxlength: "10", placeholder: t("datePlaceholder") },
    oninput: onEdit,
  });
  const picker = h("input", { type: "date", class: "date-picker", tabIndex: -1, attrs: { "aria-hidden": "true" } });
  // A day picked in the calendar lands in the field, and "Clear" there empties it.
  picker.addEventListener("change", () => {
    input.value = picker.value;
    onEdit();
    input.focus();
  });
  const open = iconButton("calendar", pickLabel, () => {
    picker.value = typeof isoDayStart(input.value) === "number" ? input.value.trim() : "";
    try {
      picker.showPicker();
    } catch {
      // Without the calendar the date can still be typed.
      input.focus();
    }
  });
  return {
    element: h("span", { class: "iso-date-field" }, input, picker, open),
    input,
    setDisabled(disabled) {
      input.disabled = disabled;
      setUnavailable(open, disabled);
    },
  };
}

/** A Sent folder of the account itself is taken off by listing it as removed, any other folder by not listing it as added. */
function removePatch(account: AccountView, folder: FolderRef, settings: Settings): SettingsPatch {
  return hasFolder(account.sentDefaults, folder)
    ? { sentFoldersRemoved: [...withoutFolder(settings.sentFoldersRemoved, folder), folder] }
    : { sentFoldersAdded: withoutFolder(settings.sentFoldersAdded, folder) };
}

function addPatch(account: AccountView, folder: FolderRef, settings: Settings): SettingsPatch {
  return hasFolder(account.sentDefaults, folder)
    ? { sentFoldersRemoved: withoutFolder(settings.sentFoldersRemoved, folder) }
    : { sentFoldersAdded: [...withoutFolder(settings.sentFoldersAdded, folder), folder] };
}

export function learningSection(shell: Shell): Section {
  const root = byId("learning");
  /** The settings as last drawn. An Undo applies to them, not to what they were when the folder was removed. */
  let latest: Settings | null = null;
  const folders = h("div", { class: "accounts" });
  /** The Sent folders that were removed and still stand in their place as quiet rows with Undo. */
  let shown: Model | null = null;
  const changed = removedRows(() => {
    if (shown !== null) {
      section.render(shown);
    }
  });
  // What the fields expect and what an empty field means is said under them, and belongs to the group of their row.
  const from = isoDateField("scan-from", t("scanFromPick"), () => {
    fromError.set(null);
    rangeError.set(null);
  });
  const to = isoDateField("scan-to", t("scanToPick"), () => rangeError.set(null));
  const fromError = fieldError(from.input, "scan-from-error");
  const rangeError = fieldError(to.input, "scan-range-error");
  const status = scanStatusView();
  /** What the scan means for protection that waits for it, or waited: said here too, directly under the scan, where it is started and cancelled. */
  const wishLine = h("p", { class: "wish-line", hidden: true, attrs: { role: "status" } });
  let accountCount = 0;
  let scanRunning = false;
  let starting = false;
  const start = button(t("scanStart"), () => {
    // Unavailable from the click on: a second click cannot ask for a second scan.
    starting = true;
    drawStart();
    void guard(async () => {
      const fromTime = isoDayStart(from.input.value);
      const toDay = isoDayStart(to.input.value);
      // A date that is not one never becomes "no limit": the scan would read far more than was asked for.
      if (fromTime === false) {
        fromError.set(t("scanDateInvalid"));
        from.input.focus();
        return;
      }
      if (toDay === false) {
        rangeError.set(t("scanDateInvalid"));
        to.input.focus();
        return;
      }
      // messages.query includes toDate, so exclude midnight of the following day.
      const toTime = toDay === null ? null : endOfLocalDay(toDay);
      if (fromTime !== null && toTime !== null && fromTime >= toTime) {
        rangeError.set(t("scanRangeInvalid"));
        to.input.focus();
        return;
      }
      fromError.set(null);
      rangeError.set(null);
      await send("startScan", { from: fromTime, to: toTime });
      shell.startPolling();
      await shell.refresh();
    }).finally(() => {
      starting = false;
      drawStart();
    });
  });

  /** While a scan runs, Cancel stands next to the button. Without an account there is nothing to scan, and the button says so. */
  function drawStart(): void {
    setUnavailable(start, false);
    if (accountCount === 0) {
      setUnavailable(start, true, t("noAccounts"));
    } else {
      setUnavailable(start, scanRunning || starting);
    }
    // The dates belong to the button: while it cannot start a scan they have nothing to limit.
    const idle = accountCount > 0 && !scanRunning;
    from.setDisabled(!idle);
    to.setDisabled(!idle);
  }

  /** Said in place of the folder lists while Thunderbird has no mail account. */
  const noAccounts = description(t("noAccounts"));
  const cancel = h("button", { type: "button", text: t("scanCancel"), hidden: true, onclick: () => void guard(() => send("cancelScan", {})) });

  replace(
    root,
    h("h1", { text: t("catLearning"), tabIndex: -1 }),
    h("p", { class: "lead" }, ...withMore(t("learningHint"), learnMore(t("catLearning"), t("learningMore")))),
    // What every user does here stands first. The folders, a list that grows with the accounts, follow.
    h("h2", { text: t("scanTitle"), id: "scan-title" }),
    description(t("scanHint")),
    h(
      "div",
      // The row of the scan is a group named by its heading and described by the hint under it.
      { class: "row", attrs: { role: "group", "aria-labelledby": "scan-title", "aria-describedby": "scan-dates-hint" } },
      h("label", { for: "scan-from", text: t("scanFrom") }),
      from.element,
      h("label", { for: "scan-to", text: t("scanTo") }),
      to.element,
      start,
      cancel,
    ),
    h("div", { class: "description", id: "scan-dates-hint", text: t("scanDatesHint") }),
    fromError.element,
    rangeError.element,
    status.element,
    wishLine,
    h("h2", { text: t("sentFoldersTitle") }),
    description(t("sentFoldersHint")),
    noAccounts,
    folders,
  );

  const section: Section = {
    render(model: Model) {
      shown = model;
      const settings = model.settings;
      if (settings === null) {
        return;
      }
      latest = settings;
      reconcile(
        folders,
        folderEditors(model.accounts, {
          id: "sent",
          chosen: (account) => sentFolders(account, settings),
          candidates: (account) => folderCandidates("sent", account.folders, chosenIn(account, settings)),
          removable: () => true,
          fixedNote: "",
          removed: changed,
          onRemove: (account, folder, row) =>
            changed.remove(
              row,
              t("folderRemoved", folder.name, account.name),
              () => update(removePatch(account, folder, settings)),
              async () => {
                if (latest !== null) {
                  await update(addPatch(account, folder, latest));
                }
              },
              t("folderRestored", folder.name, account.name),
            ),
          onAdd: (account, folder) => {
            changed.clear();
            void guard(() => update(addPatch(account, folder, settings)));
          },
        }),
      );

      const running = model.status.scan?.running === true;
      noAccounts.hidden = model.accounts.length > 0;
      accountCount = model.accounts.length;
      scanRunning = running;
      drawStart();
      if (document.activeElement === cancel && !running) {
        // Cancel goes away with the scan: the keyboard goes back to the button that starts one. The focus moves
        // before Cancel is hidden, so that the focus ring moves with it.
        start.focus();
      }
      cancel.hidden = !running;
      status.update(model);
      const { waiting, outcome } = model.status.wish;
      // While it waits, the line also says what Cancel next to it would do to protection.
      const said = waiting ? `${t("wishWaiting")} ${t("wishWaitingCancel")}` : outcome === null ? "" : wishOutcomeText(outcome);
      if (wishLine.textContent !== said) {
        wishLine.textContent = said;
      }
      wishLine.hidden = said === "";
    },
    leave() {
      changed.clear();
    },
  };
  return section;
}
