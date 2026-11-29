// The scan of sent mail as the page shows it, also one the background started by itself: a
// progress element while it runs, and what it did in words. The Overview and the Learning pane show the same scan.

import { scanIsComplete } from "../../core/problems";
import { t, tn } from "../../tb/i18n";
import { diagnosticText } from "../diagnostic";
import { formatDate } from "../format";
import { h, paneLink } from "../dom";
import { accountName, folderView, sentFolders, waitingWithoutSent } from "../model";
import type { Model } from "../model";

/**
 * An account with a Sent folder that gave the last scan nothing, as "No sent mail was found for ..." names it: with
 * those folders when other Sent folders of it gave mail.
 */
export function emptyAccountName(model: Model, accountId: string): string {
  const name = accountName(model, accountId);
  const folders = (model.status.scan?.emptyFolders ?? []).filter((folder) => folder.accountId === accountId);
  const account = model.accounts.find((candidate) => candidate.id === accountId);
  const all = account === undefined || model.settings === null ? folders.length : sentFolders(account, model.settings).length;
  return folders.length === 0 || folders.length >= all ? name : `${name} (${folders.map((folder) => folderView(model, folder).name).join(", ")})`;
}

interface ScanText {
  running: boolean;
  /** Empty before the first scan of this session. */
  text: string;
  /** The scan ran to its end and found no sent mail at all, or none in an account, which then does not count as scanned. */
  empty: boolean;
}

function scanText(model: Model): ScanText {
  const scan = model.status.scan;
  if (scan === null) {
    return { running: false, text: "", empty: false };
  }
  if (scan.running) {
    const folder = scan.folder === null ? "" : folderView(model, scan.folder).name;
    return {
      running: true,
      empty: false,
      text:
        scan.folder === null
          ? t("scanStarting")
          : scan.total === null
            ? t("scanRunning", scan.folderIndex, scan.folderCount, folder, scan.scanned, scan.added)
            : t("scanRunningOf", scan.folderIndex, scan.folderCount, folder, scan.scanned, scan.added, Math.max(scan.total, scan.scanned)),
    };
  }
  // A scan that stopped at an end date says so: it leaves newer sent mail unread, so setup step 1 stays open.
  const untilEndDate = scanIsComplete(scan) && scan.untilEndDate;
  // Accounts whose Sent folders gave nothing do not count as scanned: Thunderbird may not have loaded those folders.
  const nothing = scanIsComplete(scan) && !untilEndDate ? scan.empty.map((id) => emptyAccountName(model, id)) : [];
  const nothingText = nothing.length === 0 ? "" : tn("scanNothingFound", nothing.length, nothing.join(", "));
  // Accounts with an Inbox and no Sent folder: the scan read nothing of them, and they wait until one is chosen.
  const noSent = scanIsComplete(scan) && !untilEndDate ? waitingWithoutSent(model, model.accounts.map((account) => account.id)).map((id) => accountName(model, id)) : [];
  const noSentText = noSent.length === 0 ? "" : ` ${tn("scanNoSentFolder", noSent.length, noSent.join(", "), t("catLearning"), t("sentFoldersTitle"))}`;
  const empty = scanIsComplete(scan) && !untilEndDate && (scan.scanned === 0 || nothing.length > 0 || noSent.length > 0);
  // A start date is the user's choice of how far back the contacts go: the people last written to before it are not learned.
  const fromNote = scanIsComplete(scan) && !untilEndDate && scan.from !== null ? ` ${t("scanFromNote", formatDate(scan.from))}` : "";
  // Mail in the Sent folders that someone else wrote teaches nothing, and the count says how much there was.
  const skipped = scan.skipped > 0 ? ` ${t("scanSkipped", scan.skipped)}` : "";
  const summary = untilEndDate
    ? `${t("scanDoneUntil", scan.scanned, scan.added)}${skipped}`
    : nothing.length > 0
      ? scan.scanned === 0
        ? `${nothingText}${noSentText}`
        : `${t("scanDone", scan.scanned, scan.added)}${skipped}${fromNote} ${nothingText}${noSentText}`
      : scan.scanned === 0 && empty
        ? `${t("scanDoneEmpty")}${noSentText}`
        : `${t(scan.cancelled ? "scanCancelled" : "scanDone", scan.scanned, scan.added)}${skipped}${fromNote}${noSentText}`;
  // A folder that could not be read is named with what went wrong: "/Sent: ...".
  const problems = scan.errors.map((error) => {
    const separator = error.indexOf(": ");
    return separator === -1 ? error : `${error.slice(0, separator)}: ${diagnosticText(error.slice(separator + 2))}`;
  });
  return { running: false, empty, text: problems.length > 0 ? `${summary} ${t("scanErrors", problems.join("; "))}` : summary };
}

interface ScanStatusView {
  element: HTMLElement;
  update(model: Model): void;
}

/**
 * The progress and the result of the scan. The element is kept and only updated, so
 * that the progress bar moves on instead of starting anew with every report. With
 * `onCheckFolders`, a scan that found no sent mail offers the way to the Sent folders.
 */
export function scanStatusView(onCheckFolders: (() => void) | null = null): ScanStatusView {
  const bar = h("progress", { hidden: true, attrs: { "aria-label": t("scanProgressLabel") } });
  const text = h("span");
  const link = onCheckFolders === null ? null : Object.assign(paneLink("learning", t("scanCheckFolders"), onCheckFolders), { hidden: true });
  const line = h("p", { attrs: { role: "status" } }, text, link === null ? null : " ", link);
  const element = h("div", { class: "scan-status" }, bar, line);
  return {
    element,
    update(model) {
      const scan = model.status.scan;
      const said = scanText(model);
      bar.hidden = !said.running;
      if (said.running && scan !== null && scan.total !== null && scan.total > 0) {
        bar.max = Math.max(scan.total, scan.scanned);
        bar.value = scan.scanned;
      } else {
        // How far is not known: the bar says only that the scan is running.
        bar.removeAttribute("value");
      }
      // The numbers change every second while the scan runs: they are read out when it ends, not all the time.
      line.setAttribute("aria-live", said.running ? "off" : "polite");
      if (text.textContent !== said.text) {
        text.textContent = said.text;
      }
      if (link !== null) {
        link.hidden = !said.empty;
      }
      element.hidden = said.text === "";
    },
  };
}
