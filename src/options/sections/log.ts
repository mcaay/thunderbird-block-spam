// Log: the last 5000 decisions, newest first, with filters by decision, by time and by
// account, a search, and one action per row that undoes the decision where it is seen.

import { buildPublicDomains } from "../../core/address";
import type { LogActionOutcome, LogActionUndo } from "../../core/engine";
import { entriesFromArray } from "../../core/lists";
import type { EntryMap } from "../../core/lists";
import { logEntryKey } from "../../core/keys";
import { deliveries } from "../../core/log";
import { REASON_UNCONFIRMED, REASONS, UNREADABLE_TIMEOUT } from "../../core/reasons";
import { neverBlockedDomains } from "../../core/commands";
import { decisionOf, expectsMove, failedTrustedSender, fittingAction, logOffer, secondAction, severalAuthorsSpam } from "../../core/logAction";
import type { LogAction } from "../../core/logAction";
import { offersReport } from "../../core/senderReport";
import { SCOPE_ALL } from "../../core/types";
import type { LogEntry, Outcome, Settings } from "../../core/types";
import { BUNDLED_PUBLIC_DOMAINS } from "../../data/publicDomains";
import { isolated, stringsLocale, t, tCode } from "../../tb/i18n";
import { send } from "../../tb/protocol";
import { reasonText } from "../../tb/stateText";
import { attemptsLines, diagnosticSentence } from "../diagnostic";
import { address, addressed, button, byId, dialog, errorText, guard, h, named, oneTabStop, option, reconcile, replace, setUnavailable, tNodes } from "../dom";
import type { Child } from "../dom";
import { formatFullTime, formatScore, logTimeParts, matchesSearch, parseEntryDetail } from "../format";
import { logReader } from "../logData";
import { backPlace, logLabel, logResult, logUndone } from "../logLabels";
import { accountName, folderView, ownAddresses } from "../model";
import type { Model } from "../model";
import type { Intent, Section } from "../section";
import { loadShortcutKeys } from "../shortcutKeys";

const OUTCOMES: Outcome[] = ["trusted", "blocked", "spam", "passed", "no-verdict", "released", "error"];
/** Why another add-on kept a message from the AI services, where the row says something else first (see LogEntry.excluded). */
function excludedLines(excluded: LogEntry["excluded"]): string[] {
  if (excluded === undefined) {
    return [];
  }
  const named = excluded.detail === "" ? null : barredLine(excluded.reason, excluded.detail);
  return [tCode("reason", excluded.reason), ...(named === null ? [] : [named])];
}
/** The detail of a message that another add-on kept from the AI services, see barredReason. Null for any other. */
function barredLine(reason: string, detail: string): string | null {
  switch (reason) {
    case REASONS.excluded:
    case REASONS.excludedElsewhere:
      return t("logExcluded", isolated(detail));
    case REASONS.exclusionUnknown:
      return t("logNoAnswer", isolated(detail));
    case REASONS.exclusionUnread:
      return t("logNotRead", isolated(detail));
    default:
      return null;
  }
}
/** The reasons that say by themselves that the text was not scored, by why it was left out (see LogEntry.withoutText). */
const BARE_REASONS = { large: REASONS.aiTooLarge, untold: REASONS.aiTypeUntold, unread: REASONS.aiTextUnread } as const;
/** The reasons that say no more than that the sender is on a list: the line that names the entry says it better. */
const BY_ENTRY: readonly string[] = [REASONS.whiteAddress, REASONS.whiteDomain, REASONS.blackAddress, REASONS.blackDomain, REASONS.whitelisted];
const LOG_PAGE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The times a log is looked through by. */
const PERIODS = ["all", "today", "yesterday", "week", "month", "older"] as const;
type Period = (typeof PERIODS)[number];
/** Whether a moment falls into a period, counted in whole days back from today: the bounds are taken once per draw. */
function inPeriod(period: Period, now: number): (time: number) => boolean {
  if (period === "all") {
    return () => true;
  }
  const today = new Date(now).setHours(0, 0, 0, 0);
  const yesterday = new Date(today).setDate(new Date(today).getDate() - 1);
  switch (period) {
    case "today":
      return (time) => time >= today;
    case "yesterday":
      return (time) => time >= yesterday && time < today;
    case "week":
      return (time) => time >= today - 6 * DAY_MS;
    case "month":
      return (time) => time >= today - 29 * DAY_MS;
    default:
      return (time) => time < today - 29 * DAY_MS;
  }
}

/** What an action of this session did to a row. */
interface RowResult {
  text: string;
  kind: "ok" | "error";
  /** Set while the action can still be taken back. */
  undo: LogActionUndo | null;
  /** What Undo makes true again on the lists, said when it was pressed. Null when the action changed nothing there. */
  back: { code: string; args: string[] } | null;
}

/** The lists as the page sees them, for telling what an action would add. */
interface Lists {
  entries: EntryMap;
  publicDomains: Set<string>;
  own: Set<string>;
  /** Read once per redraw, see logOffer. */
  ownDomains: Set<string>;
  newEntryScope: (accountId: string) => string;
}

export function logSection(): Section {
  const root = byId("log");
  let model: Model | null = null;
  let lists: Lists | null = null;
  let entries: LogEntry[] = [];
  let limit = LOG_PAGE;
  /** The entry the popup asked for. It is scrolled into view and marked once it is drawn. */
  let wanted: string | null = null;
  let highlighted: string | null = null;
  const results = new Map<string, RowResult>();
  const busy = new Set<string>();
  /** Rows whose message was looked for and is gone, or that match more than one message. */
  const gone = new Map<string, "gone" | "ambiguous">();

  /** The log holds mail of more than one account, or there is more than one now: its rows then name the account. */
  let severalAccounts = false;

  const undoHint = h("span");
  /** Another filter, period, account or search: the first page of what matches, nothing marked. */
  const refilter = (): void => {
    limit = LOG_PAGE;
    highlighted = null;
    draw();
  };
  const filter = h(
    "select",
    {
      id: "log-filter",
      // The label next to it says "Show:". The name says what is shown.
      attrs: { "aria-label": t("logFilterName") },
      onchange: refilter,
    },
    option("all", t("logAll")),
    ...OUTCOMES.map((outcome) => option(outcome, tCode("outcome", outcome))),
    option("tests", t("logTests")),
    option("observed", t("logObserved")),
  );
  const period = h(
    "select",
    { id: "log-period", onchange: refilter, attrs: { "aria-label": t("logPeriodLabel") } },
    ...PERIODS.map((name) => option(name, tCode("period", name))),
  );
  /** With several accounts the log can be narrowed to one of them. */
  const account = h("select", { id: "log-account", hidden: true, onchange: refilter, attrs: { "aria-label": t("logAccountLabel") } });
  const search = h("input", {
    type: "search",
    id: "log-search",
    placeholder: t("logSearch"),
    attrs: { "aria-label": t("logSearchLabel") },
    oninput: refilter,
  });
  const rows = h("tbody", { attrs: { role: "rowgroup" } });
  /** The table body is one tab stop: the arrow keys move between its rows and between the controls of a row, and Tab leaves it for what follows. */
  const tabStop = oneTabStop(rows);
  const more = h("div", { class: "row" });
  /** How many entries are shown, or how many match the filter and the search, out of how many. */
  const summary = h("p", { class: "description count-line", attrs: { role: "status" } });
  // Nothing to clear in an empty log: the button is unavailable until there is.
  const clear = button(
    t("logClear"),
    () => {
      // Off by default: the senders whose mail passed stay known, so that a later AI verdict never blocks them.
      const forgetPassed = h("input", { type: "checkbox", id: "log-clear-passed", attrs: { "aria-describedby": "log-clear-passed-hint" } });
      void dialog({
        title: t("logClearTitle"),
        body: [
          t("logClearText"),
          h("div", { class: "check" }, forgetPassed, h("label", { for: "log-clear-passed", text: t("logClearPassedLabel") })),
          h("div", { class: "description indent", id: "log-clear-passed-hint", text: t("logClearPassedHint") }),
        ],
        confirmLabel: t("logClearConfirm"),
        danger: true,
        onConfirm: async () => {
          await send("clearLog", forgetPassed.checked ? { passed: true } : {});
          results.clear();
          gone.clear();
          // The button goes with the last entry, before the dialog closes: the focus then goes to the title of the pane.
          entries = [];
          draw();
        },
      });
    },
    "small",
  );
  /** In an empty log the senders whose mail passed can still be remembered, and this is then the way to forget them. */
  const forget = button(
    t("logForget"),
    () =>
      void dialog({
        title: t("logForgetTitle"),
        body: [t("logForgetText")],
        confirmLabel: t("logForgetConfirm"),
        danger: true,
        onConfirm: async () => {
          await send("clearLog", { passed: true });
          // The button goes before the dialog closes: the focus then goes to the title of the pane.
          forgotten = true;
          draw();
        },
      }),
    "small",
  );
  /** They were forgotten just now, and the status that is drawn is older than that. */
  let forgotten = false;
  const countRow = h("div", { class: "count-row", hidden: true }, summary, clear, forget);
  const header = (label: string, cls: string): HTMLElement => h("th", { text: label, class: cls, attrs: { role: "columnheader", scope: "col" } });

  replace(
    root,
    h("h1", { text: t("catLog"), tabIndex: -1 }),
    h("p", { class: "lead", text: t("logHint") }),
    h("div", { class: "description" }, undoHint),
    h(
      "div",
      { class: "row filters" },
      h("label", { for: "log-filter", text: t("logFilterLabel") }),
      filter,
      period,
      account,
      search,
    ),
    // The count at the start of its line, and at its end the button that clears the log: not among the filters.
    countRow,
    h(
      "div",
      { class: "log-table" },
      h(
        "table",
        { class: "log", attrs: { role: "table" } },
        h(
          "thead",
          { attrs: { role: "rowgroup" } },
          h(
            "tr",
            { attrs: { role: "row" } },
            header(t("colTime"), "col-time"),
            header(t("colMessage"), "col-message"),
            // One column says the decision and, at the end of its first line, the score: its header names both.
            h("th", { class: "col-outcome", attrs: { role: "columnheader", scope: "col" } }, h("span", { text: t("colOutcome") }), " ", h("span", { class: "score-head", text: t("colScore") })),
            h("th", { class: "col-action", attrs: { role: "columnheader", scope: "col" } }, h("span", { class: "visually-hidden", text: t("colActions") })),
          ),
        ),
        rows,
      ),
    ),
    more,
  );

  /**
   * What stands under the outcome. A decision of the lists names the entry that
   * decided in one line. A decision of the AI gives the reason and, when the sender was
   * added to the black list, the entry. The scope is said only for an entry that is
   * limited to one account. Who scored stands under the score.
   */
  function detailLines(entry: LogEntry): string[] {
    const lines = decisionLines(entry);
    // Neither a sender nor a forwarding mailbox: the From field could not be read, and the
    // message was handled as mail from an unknown sender. The row says why no sender is shown.
    // An entry about requests whose delivery is not confirmed keeps nothing of the message, the sender included.
    const unread = entry.sender === "" && entry.via === "" && entry.reason !== REASONS.senderUnparsed && entry.reason !== REASON_UNCONFIRMED;
    // The services the mail was sent to, also one that failed before the next answered, and apart from them those
    // whose delivery is not confirmed: their request got no answer, or Block Spam stopped before the entry was logged.
    const { sent, unconfirmed } = deliveries(entry);
    // The service that scored was asked last. Its exact model stands here and not in the sentence of the reason, which
    // would wrap with it: "(newest)" can be another model tomorrow.
    const scorer = entry.model === undefined ? -1 : sent.lastIndexOf(entry.accessPoint);
    const named = sent.map((name, index) => (index === scorer ? `${isolated(name)} (${isolated(entry.model ?? "")})` : isolated(name)));
    const where = [
      ...(sent.length > 0 ? [t("logSentTo", named.join(", "))] : []),
      ...(unconfirmed.length > 0 ? [t("logUnconfirmedTo", unconfirmed.map(isolated).join(", "))] : []),
    ];
    // A score of the headers alone says so, unless the reason of the decision says it already.
    const partial = entry.withoutText === undefined || entry.reason === BARE_REASONS[entry.withoutText] ? [] : [tCode("logWithoutText", entry.withoutText)];
    // A service given up after the waiting time, although another one answered: without this line nothing tells it was slow.
    const slow = (entry.gaveUp ?? []).map((attempt) => `${isolated(attempt.accessPoint)}: ${diagnosticSentence(attempt.error)}`);
    return [...(unread ? [...lines, tCode("reason", REASONS.senderUnparsed)] : lines), ...partial, ...slow, ...where];
  }

  function decisionLines(entry: LogEntry): string[] {
    // A score names the service that gave it, in the sentence that says why: no column depends on the length of that name.
    const above = entry.reason === REASONS.aiAbove || entry.reason === REASONS.aiUnverified;
    const scored = entry.accessPoint !== "" && (above || entry.reason === REASONS.aiBelow);
    const reason = scored ? t(above ? "logScoredAbove" : "logScoredNotAbove", isolated(entry.accessPoint)) : reasonText(entry);
    if (entry.reason === REASONS.aiUnverified) {
      // The receiving server could not verify the sender: the detail is what it found, and nobody was listed.
      return [scored ? reason : tCode("reason", REASONS.aiAbove), t(entry.observed ? "logUnverifiedObserved" : "logUnverified", isolated(entry.detail))];
    }
    if (failedTrustedSender(entry) && (entry.detail !== "" || entry.moveError !== undefined || entry.excluded !== undefined)) {
      // A check failed the From of a sender on the white list: the detail is what the receiving server found, or what
      // a check that is not the server's own word says. It is empty for a header that cannot be read as its server
      // wrote it: nothing read in such a header is told. Why a move failed stands apart (see LogEntry.moveError).
      const found = entry.detail === "" ? [] : [t(decisionOf(entry) === REASONS.senderFailedUnsure ? "logCheckFound" : "logServerFound", isolated(entry.detail))];
      return [reason, ...found, ...(entry.moveError === undefined ? [] : [isolated(entry.moveError)]), ...excludedLines(entry.excluded)];
    }
    if ((entry.reason === REASONS.unreadable || entry.reason === REASONS.arrivalUnread) && !entry.test && entry.detail !== "") {
      // Why Thunderbird did not give the message, at its last try. A test of it tries once, and its detail is the requests.
      return [reason, entry.detail === UNREADABLE_TIMEOUT ? t("logUnreadableTimeout") : t("logUnreadableError", isolated(entry.detail))];
    }
    const barred = barredLine(entry.reason, entry.detail);
    if (barred !== null) {
      // The detail names the entry of the exclusions and the add-on that holds it, or the add-on that did not say.
      // Empty: the text of the message could not be searched.
      return entry.detail === "" ? [reason] : [reason, barred];
    }
    const listed = parseEntryDetail(entry.detail);
    if (listed === null) {
      return entry.detail === "" ? [reason] : [reason, ...attemptsLines(entry.detail)];
    }
    const only = listed.scope === SCOPE_ALL || model === null ? null : t("scopeOnlyAccount", isolated(scopeName(model, entry, listed.scope)));
    if (entry.reason === REASONS.aiAbove) {
      const added =
        only === null
          ? t(entry.observed ? "logWouldAdd" : "logAdded", listed.value)
          : t(entry.observed ? "logWouldAddScoped" : "logAddedScoped", listed.value, only);
      return [reason, added];
    }
    // A "From" without a plain address that shows one of the white list decides nothing, and names that entry all the same.
    const white = entry.reason === REASONS.senderRecovered || entry.outcome === "trusted" || entry.outcome === "released";
    // The line with the entry stands for the reason only where the entry is the whole reason.
    return [...(BY_ENTRY.includes(entry.reason) ? [] : [reason]), only === null ? t(white ? "logWhiteEntry" : "logBlackEntry", listed.value) : t(white ? "logWhiteEntryScoped" : "logBlackEntryScoped", listed.value, only)];
  }

  /** The account an entry is limited to, by its name of today, or as the log has it once the account is gone. */
  function scopeName(current: Model, entry: LogEntry, scope: string): string {
    return scope === entry.accountId && entry.account !== "" && !current.accounts.some((item) => item.id === scope) ? entry.account : accountName(current, scope);
  }

  function outcomeText(outcome: LogActionOutcome, forged = false, trusted = false, several = false): string {
    const white = outcome.list === "white";
    // The line names exactly what changed on the lists: the entry that was added, moved or removed. A sender listed
    // although the receiving server says the message was not sent by it: the line says that its real mail goes to
    // Spam too.
    // A message of a sender on the white list that went back to the Inbox: the sender stays on that list.
    // A message whose From names several authors: nobody is named, since the row is about none of them.
    const said =
      several && outcome.change === "message"
        ? { code: "message-only-several" as const, args: [] }
        : trusted && white && outcome.change === "message"
          ? { code: "message-only-trusted" as const, args: [outcome.target.value] }
          : logResult(outcome);
    const listedForged = forged && !white && (outcome.change === "add" || outcome.change === "move");
    const parts = [listedForged ? t("notifyForgedBlocked", outcome.target.value) : tCode("logResult", said.code, ...said.args)];
    if (outcome.move === "moved") {
      parts.push(t(white ? "logMovedInbox" : "logMovedJunk"));
    } else if (outcome.move === "no-folder") {
      parts.push(t(white ? "logMoveNoInbox" : "logMoveNoJunk"));
    } else {
      parts.push(...missedMove(outcome));
    }
    return parts.join(" ");
  }

  /** What a row says about a move that did not happen: the message is gone, there are several, or the move failed. */
  function missedMove(outcome: { move: string; failure: string }): string[] {
    if (outcome.move === "not-found") {
      return [t("logMoveNotFound")];
    }
    if (outcome.move === "ambiguous") {
      return [t("logMoveAmbiguous")];
    }
    return outcome.move === "failed" ? [t("logMoveFailed", isolated(outcome.failure))] : [];
  }

  function act(entry: LogEntry, key: string, action: LogAction): void {
    busy.add(key);
    draw();
    void (async () => {
      try {
        const outcome = await send("logAction", { entry, action });
        const undoable = outcome.undo.remove.length > 0 || outcome.undo.restore.length > 0 || outcome.undo.move !== null;
        results.set(key, { text: outcomeText(outcome, entry.forged === true, failedTrustedSender(entry), severalAuthorsSpam(entry)), kind: outcome.move === "failed" ? "error" : "ok", undo: undoable ? outcome.undo : null, back: logUndone(outcome) });
      } catch (error) {
        results.set(key, { text: errorText(error), kind: "error", undo: null, back: null });
      }
      busy.delete(key);
      draw();
    })();
  }

  /**
   * What is true again after Undo: which list the entry is on again (or that it is on neither), and where the message
   * is when it was moved back. The line stays in the row under the decision, so it never says a bare "Undone".
   */
  function undoneText(back: RowResult["back"], data: LogActionUndo, outcome: { move: string; failure: string; kept: readonly string[] }): string {
    // An entry changed since the action is left as it is, so what was true before is not said.
    const parts = back === null || outcome.kept.length > 0 ? [] : [tCode("logUndone", back.code, ...back.args)];
    if (outcome.kept.length > 0) {
      parts.push(t("undoKept", outcome.kept.join(", ")));
    }
    if (outcome.move === "moved" && data.move !== null) {
      // The message went back to where the action took it from.
      const folder = model === null ? null : folderView(model, data.move.from);
      const place = folder === null ? "folder" : backPlace(folder.specialUse);
      parts.push(place === "folder" ? tCode("logBack", place, isolated(folder?.name ?? data.move.from.path.replace(/^\//, ""))) : tCode("logBack", place));
    } else {
      parts.push(...missedMove(outcome));
    }
    return parts.join(" ");
  }

  function undo(key: string, data: LogActionUndo): void {
    busy.add(key);
    draw();
    void (async () => {
      try {
        const back = results.get(key)?.back ?? null;
        const outcome = await send("undoLogAction", { undo: data });
        results.set(key, { text: undoneText(back, data, outcome), kind: outcome.move === "failed" ? "error" : "ok", undo: null, back: null });
      } catch (error) {
        // Undo checks what is there now, so it can be pressed again.
        results.set(key, { text: errorText(error), kind: "error", undo: data, back: results.get(key)?.back ?? null });
      }
      busy.delete(key);
      draw();
    })();
  }

  interface Offer {
    /** What the cell shows: a button for an action, or a note that nothing is left to do. */
    label: string;
    title: string;
    /** The accessible name: the label and what it acts on. */
    name: string;
    action: LogAction | null;
    /** True when the action adds an entry or moves one to the other list. */
    lists: boolean;
    /**
     * A second, quiet action: trusting a sender whose mail passed, so that its next messages stay on this computer, or
     * "Block anyway" for a message whose From the receiving server failed.
     */
    second?: Offer | null;
  }

  /** What one action of a row would do, given the decision and the lists as they are now. Its label names exactly what it changes. */
  function offerOf(entry: LogEntry, action: LogAction): Offer | null {
    if (lists === null) {
      return null;
    }
    // Null without a sender to act on. One of the user's own addresses: logOffer offers only Block, which moves the
    // message and lists nobody.
    const offered = logOffer(lists, entry, action);
    if (offered === null) {
      return null;
    }
    const said = logLabel(offered, expectsMove(entry, action));
    // An action that changes the lists is named by the entry it changes, one that only moves the message by the message.
    const object = offered.change === "none" ? (entry.subject === "" ? t("logNoSubject") : entry.subject) : offered.target.value;
    // Trusting the sender of a message the receiving server says was forged: the tooltip says what that also lets in.
    // Blocking it is "Block anyway", which lists the sender on purpose, and its tooltip says that its real mail goes to
    // Spam too.
    const forged = entry.forged === true && (offered.change === "add" || offered.change === "move");
    const anyway = forged && action === "block";
    const label = anyway ? t("blockAnyway", offered.target.value) : tCode("logLabel", said.label);
    const title =
      forged && action === "trust"
        ? t(offered.target.kind === "domain" ? "logTitleForgedTrustDomain" : "logTitleForgedTrustAddress", offered.target.value)
        : anyway
          ? `${tCode("logTitle", said.title, ...said.titleArgs)} ${t("tipForgedBlock", offered.target.value)}`
          : tCode("logTitle", said.title, ...said.titleArgs);
    // "Block anyway" names its object in its label already.
    return { label, title, name: anyway ? label : t("labelNamed", label, object), action: said.acts ? action : null, lists: offered.change === "add" || offered.change === "move" };
  }

  /** The action that fits a row, and for a sender that passed a second one that trusts it. */
  function offer(entry: LogEntry): Offer | null {
    const fitting = fittingAction(entry);
    const main = fitting === null ? null : offerOf(entry, fitting);
    if (main === null) {
      return null;
    }
    const quiet = secondAction(entry);
    const second = quiet === null ? null : offerOf(entry, quiet);
    // "Block anyway" stands only where it lists somebody: one of the user's own addresses and a sender on the black list
    // already are only moved, as the fitting action does.
    const listsNobody = fitting === "spam" && quiet === "block" && second?.lists !== true;
    return second === null || second.action === null || listsNobody ? main : { ...main, second };
  }

  /**
   * What a row offers and what its last action did. The button stands at the end of
   * the row. The result of an action is said in the row itself, on a line of its own under
   * its cells, and Undo takes the place of the button that was pressed.
   */
  function rowControls(entry: LogEntry, key: string, current: Offer | null): { control: Child; feedback: Child } {
    const result = results.get(key);
    const working = busy.has(key);
    const text = result === undefined ? null : h("span", { attrs: { role: result.kind === "error" ? "alert" : "status" } }, ...addressed(result.text));
    if (result !== undefined && result.undo !== null) {
      const data = result.undo;
      const undoButton = setUnavailable(button(t("undo"), () => undo(key, data), "small"), working);
      // Every row can have one: the name says whose decision is put back.
      named(undoButton, entry.sender);
      undoButton.dataset.focus = "act";
      return { control: undoButton, feedback: h("div", { class: `row-feedback ${result.kind}` }, text) };
    }
    const feedback =
      result !== undefined
        ? h("div", { class: `row-feedback ${result.kind}` }, text)
        : gone.has(key)
          ? // Where the results of actions stand: the message of this row was looked for and is gone.
            h("div", { class: "row-feedback plain" }, h("span", { text: t(gone.get(key) === "ambiguous" ? "logMessageAmbiguous" : "logMessageGone"), attrs: { role: "status" } }))
          : null;
    if (current === null) {
      return { control: null, feedback };
    }
    const action = current.action;
    if (action === null) {
      return { control: h("span", { class: "row-note", text: current.label, title: current.title }), feedback };
    }
    const actButton = setUnavailable(button(current.label, () => act(entry, key, action), "small"), working);
    actButton.title = current.title;
    // The name is the label and its object. The whole sentence is the tooltip, so that a screen reader does not say it twice.
    actButton.setAttribute("aria-label", current.name);
    actButton.dataset.focus = "act";
    const second = current.second;
    const secondAct = second?.action ?? null;
    if (second === undefined || second === null || secondAct === null) {
      return { control: actButton, feedback };
    }
    // Quiet, under the fitting action: it keeps the next messages of this sender on this computer.
    const quietButton = setUnavailable(button(second.label, () => act(entry, key, secondAct), "link second-action"), working);
    quietButton.title = second.title;
    quietButton.setAttribute("aria-label", second.name);
    return { control: h("div", { class: "row-actions" }, actButton, quietButton), feedback };
  }

  /** Opens the message of a row in a tab, so that the decision can be judged against the message itself. */
  function showMessage(entry: LogEntry, key: string): void {
    void guard(async () => {
      // The exact copy of the entry, where it has one: the sender writes the Message-ID.
      const identity = { ...(entry.copy === undefined ? {} : { copy: entry.copy }), ...(entry.also === undefined ? {} : { also: entry.also }), ...(entry.folder === undefined ? {} : { folder: entry.folder }) };
      const { found, ambiguous } = await send("showMessage", { accountId: entry.accountId, messageId: entry.messageId, ...identity });
      if (!found) {
        gone.set(key, ambiguous === true ? "ambiguous" : "gone");
        draw();
      }
    });
  }

  function messageLink(entry: LogEntry, key: string): Child {
    // A message that was looked for and is gone has no link any more: the row says so under its decision.
    if (entry.messageId === "" || gone.has(key)) {
      return null;
    }
    const link = button(t("logShowMessage"), () => showMessage(entry, key), "link show-message");
    link.dataset.focus = "show";
    link.setAttribute("aria-label", t("logShowMessageNamed", entry.subject === "" ? t("logNoSubject") : entry.subject));
    return link;
  }

  /**
   * Opens a draft that tells the people who run the sender's mail what the receiving server found, for a decision
   * about a sender on the white list whose message the server failed (see core/senderReport.ts). Nothing is sent.
   */
  function reportLink(entry: LogEntry): Child {
    if (!offersReport(entry)) {
      return null;
    }
    const link = button(t("logReport"), () => void guard(async () => void (await send("senderReport", { entry }))), "link sender-report");
    link.title = t("logReportTitle", entry.sender);
    link.setAttribute("aria-label", t("logReportNamed", entry.sender));
    return link;
  }

  function row(entry: LogEntry, key: string, current: Offer | null, now: number): HTMLElement {
    const score = entry.score === null ? "" : formatScore(entry.score, stringsLocale());
    const subject = entry.subject === "" ? t("logNoSubject") : entry.subject;
    const sender = entry.sender === "" ? t("logUnknownSender") : entry.sender;
    const actionText = entry.action === "none" ? "" : entry.observed ? tCode("actionObserved", entry.action) : tCode("action", entry.action);
    // A badge never stands alone on a line: it stays with the word of the decision.
    const badges: Child[] = [];
    if (entry.observed) {
      badges.push(" ", h("span", { class: "badge", text: t("logObservedBadge") }));
    }
    if (entry.test) {
      badges.push(" ", h("span", { class: "badge", text: t("logTestBadge") }));
    }
    const outcomeLabel = h("span", { class: `outcome outcome-${entry.outcome}`, text: tCode("outcome", entry.outcome) });
    // The decision in one word, with its badges, and under it what was done about the message. Two short lines that
    // fit their column in every language, instead of one long line that wraps where it happens to run out.
    const outcomeParts: Child[] = [h("span", { class: "keep outcome-head" }, outcomeLabel, ...badges)];
    const showAccount = severalAccounts;
    const cell = (cls: string, ...children: Child[]): HTMLElement => h("td", { class: cls, attrs: { role: "cell" } }, ...children);
    const controls = rowControls(entry, key, current);
    const when = logTimeParts(entry.time, now);
    return h(
      "tr",
      { class: key === highlighted ? "highlight" : "", tabIndex: -1, attrs: { role: "row" } },
      cell(
        "col-time",
        // The date of another day stands above the time, so the column is as wide as the longer of the two.
        h(
          "span",
          { class: "when", title: formatFullTime(entry.time) },
          when.date === null ? null : h("span", { class: "date", text: when.date }),
          when.date === null ? null : " ",
          h("span", { class: "clock", text: when.clock }),
        ),
      ),
      cell(
        "col-message",
        h(
          "div",
          { class: "sender" },
          entry.sender === "" ? sender : address(sender),
          entry.via === "" ? null : h("span", { class: "via" }, " ", t("logForwardedBy"), " ", address(entry.via)),
        ),
        // Up to two lines: a longer subject is cut, and the tooltip has all of it.
        // A subject can name an address or a domain: there it breaks like one.
        h("div", { class: "subject", title: subject }, ...addressed(subject)),
        // With several accounts, the account has a line of its own under the subject, where its whole name has room.
        showAccount ? h("div", { class: "account description" }, ...addressed(entry.account)) : null,
      ),
      cell(
        "col-outcome",
        h(
          "div",
          { class: "outcome-line" },
          // The first line: the decision at its start and the number alone at its end, in one column from row to row.
          // Who gave the score is said in the reason of the decision.
          h(
            "div",
            { class: "outcome-first" },
            ...outcomeParts,
            entry.score === null ? null : " ",
            entry.score === null ? null : h("span", { class: "score-inline", text: score, title: t("logScoreTitle", score) }),
          ),
          actionText === "" ? null : h("div", { class: "outcome-done", text: actionText }),
        ),
        // An entry of a list is named by its address or domain, which breaks like one.
        ...detailLines(entry).map((line) => h("div", { class: "detail description" }, ...addressed(line))),
      ),
      // What can be done with the row: the action that undoes the decision, and under it the way to the message itself.
      cell("col-action", controls.control, h("div", { class: "show-message-line" }, messageLink(entry, key)), h("div", { class: "show-message-line" }, reportLink(entry))),
      // What the last action of the row did: a line of its own under the cells, as wide as the row has room, so it reads as one sentence.
      controls.feedback === null ? null : cell("col-feedback", controls.feedback),
    );
  }

  function draw(): void {
    const now = Date.now();
    const today = new Date(now).toDateString();
    const needle = search.value.trim();
    const when = period.value as Period;
    // The menu of accounts is there with more than one account. An account that is chosen stays chosen while it exists.
    // An account that was removed in Thunderbird is there too while the log has decisions about its mail.
    const current = model?.accounts ?? [];
    const removed = new Map<string, string>();
    for (const entry of entries) {
      if (entry.accountId !== "" && !removed.has(entry.accountId) && !current.some((item) => item.id === entry.accountId)) {
        removed.set(entry.accountId, entry.account);
      }
    }
    const accounts = [...current.map(({ id, name }) => ({ id, name })), ...[...removed].map(([id, name]) => ({ id, name: t("logAccountGone", name === "" ? id : name) }))];
    severalAccounts = accounts.length > 1;
    const accountsSignature = JSON.stringify(accounts.map((item) => [item.id, item.name]));
    if (account.dataset.signature !== accountsSignature) {
      const chosen = account.value;
      account.dataset.signature = accountsSignature;
      replace(account, option("all", t("scopeAll"), chosen === "all" || chosen === ""), ...accounts.map((item) => option(item.id, item.name, chosen === item.id)));
      account.hidden = accounts.length < 2;
    }
    const where = account.hidden ? "all" : account.value;
    // The whole name of the chosen account, for when the menu is too narrow for it.
    account.title = where === "all" ? "" : (account.selectedOptions[0]?.textContent ?? "");
    const inWhen = inPeriod(when, now);
    const matching = entries.filter(
      (entry) =>
        inWhen(entry.time) &&
        (where === "all" || entry.accountId === where) &&
        (filter.value === "all"
          ? true
          : filter.value === "tests"
            ? entry.test
            : filter.value === "observed"
              ? entry.observed
              : entry.outcome === filter.value) &&
        (needle === "" || matchesSearch(needle, entry.sender, entry.via, entry.subject)),
    );
    if (wanted !== null) {
      const index = matching.findIndex((entry) => logEntryKey(entry) === wanted);
      if (index >= limit) {
        limit = (Math.floor(index / LOG_PAGE) + 1) * LOG_PAGE;
      }
    }
    // Without a filter the line counts the rows, with one it counts what matches. The button under the table offers the rest.
    const filtered = filter.value !== "all" || when !== "all" || where !== "all" || needle !== "";
    const count = entries.length === 0 ? "" : filtered ? t("matchCount", matching.length, entries.length) : t("logCount", Math.min(matching.length, limit), entries.length);
    // An empty log says why it is empty when protection is not on yet.
    const emptyText =
      entries.length > 0
        ? t("logNoMatch")
        : model?.status.wish.waiting === true
          ? t("logEmptyWaiting")
          : model?.settings?.protection === false
            ? t("logEmptyOff")
            : t("logEmpty");
    if (summary.textContent !== count) {
      summary.textContent = count;
    }
    // An empty log has nothing to count and nothing to clear: the line is not there.
    // The senders whose mail passed can outlive it, and can then still be forgotten here.
    clear.hidden = entries.length === 0;
    forget.hidden = entries.length > 0 || forgotten || model?.status.passedKnown !== true;
    countRow.hidden = clear.hidden && forget.hidden;
    reconcile(
      rows,
      matching.length === 0
        ? [
            {
              key: "empty",
              signature: emptyText,
              build: () => h("tr", { class: "empty-row", attrs: { role: "row" } }, h("td", { colSpan: 4, class: "empty", text: emptyText, attrs: { role: "cell" } })),
            },
          ]
        : matching.slice(0, limit).map((entry) => {
            const key = logEntryKey(entry);
            const current = offer(entry);
            return {
              key,
              signature: JSON.stringify([current, results.get(key) ?? null, busy.has(key), gone.has(key), key === highlighted, today, severalAccounts]),
              build: () => row(entry, key, current, now),
            };
          }),
    );
    // Rows that were drawn anew or added join the one tab stop.
    tabStop.sync();
    replace(
      more,
      matching.length > limit
        ? button(t("showMore", Math.min(LOG_PAGE, matching.length - limit), matching.length - limit), () => {
            const first = limit;
            limit += LOG_PAGE;
            draw();
            // The new rows stand where the button was, and the page stays where it is: the keyboard goes on with the first
            // of them. The button is now below all of them, so focusing it would scroll the page past every new row.
            rows.querySelectorAll<HTMLElement>("tr")[first]?.focus({ preventScroll: true });
          })
        : null,
    );
    if (wanted !== null) {
      const target = [...rows.querySelectorAll<HTMLElement>("tr")].find((candidate) => candidate.dataset.key === wanted);
      if (target !== undefined) {
        wanted = null;
        target.scrollIntoView({ block: "center" });
        target.focus({ preventScroll: true });
      }
    }
  }

  async function load(): Promise<void> {
    entries = await logReader.load();
    draw();
  }

  async function drawUndoHint(): Promise<void> {
    const { keys } = await loadShortcutKeys();
    const trust = keys.get("trust-address");
    const block = keys.get("block-address");
    // Which key undoes a decision depends on the decision: one trusts the sender, the other blocks it.
    replace(undoHint, ...(trust === undefined || block === undefined ? [t("logUndoHint")] : tNodes("logUndoHintKey", h("kbd", { text: trust }), h("kbd", { text: block }))));
  }

  /** The public domains as the settings last gave them, see render. */
  let domains: { key: string; set: Set<string> } | null = null;

  undoHint.textContent = t("logUndoHint");
  browser.commands.onChanged.addListener(() => void guard(drawUndoHint));
  void guard(drawUndoHint);

  return {
    render(next: Model) {
      model = next;
      forgotten = false;
      const settings = next.settings;
      // Stored data that failed validation is not read any further.
      if (next.status.fatal !== null || settings === null) {
        return;
      }
      const scopeSetting: Settings["newEntryScope"] = settings.newEntryScope;
      const entries = entriesFromArray(next.entries);
      // The public domains are built again only when the settings change them: there are some 4,800.
      const domainsKey = JSON.stringify([settings.publicDomainsAdded, settings.publicDomainsRemoved]);
      if (domains?.key !== domainsKey) {
        domains = { key: domainsKey, set: buildPublicDomains(BUNDLED_PUBLIC_DOMAINS, settings.publicDomainsAdded, settings.publicDomainsRemoved) };
      }
      const publicDomains = domains.set;
      const own = ownAddresses(next);
      lists = { entries, publicDomains, own, ownDomains: neverBlockedDomains(own, publicDomains, entries), newEntryScope: (accountId) => (scopeSetting === "shared" ? SCOPE_ALL : accountId) };
      void guard(load);
    },
    reveal(intent: Intent) {
      if (intent.kind !== "log-entry") {
        return;
      }
      // The entry has to be among the rows: no filter, no search.
      filter.value = "all";
      period.value = "all";
      account.value = "all";
      search.value = "";
      wanted = intent.key;
      highlighted = intent.key;
      void guard(load);
    },
    leave() {
      // The mark of the entry the popup pointed at lasts for this visit of the pane.
      if (highlighted !== null) {
        highlighted = null;
        draw();
      }
    },
  };
}
