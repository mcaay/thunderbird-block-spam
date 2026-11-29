// White list and black list: entries, uniqueness and matching.

import { registrableDomain } from "./address";
import { SCOPE_ALL } from "./types";
import type { Entry, EntryKind, EntrySource, ListName, Scope, Sender } from "./types";

/** Both lists in one map. A key exists at most once across both lists. */
export type EntryMap = Map<string, Entry>;

export type AddResult = "added" | "moved" | "unchanged" | "source-updated";

export interface NewEntry {
  list: ListName;
  kind: EntryKind;
  value: string;
  scope: Scope;
  source: EntrySource;
}

export function entryKey(kind: EntryKind, value: string, scope: Scope): string {
  return `${kind} ${scope} ${value}`;
}

export function keyOf(entry: Pick<Entry, "kind" | "value" | "scope">): string {
  return entryKey(entry.kind, entry.value, entry.scope);
}

/** True when two entries are the same: list, kind, value, scope, source and date. Two missing entries are the same. */
export function sameEntry(a: Entry | undefined, b: Entry | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return a.list === b.list && a.kind === b.kind && a.value === b.value && a.scope === b.scope && a.source === b.source && a.addedAt === b.addedAt;
}

/** What a change left at the keys it touched, for Undo to compare with: copies of the entries there now. A key it emptied has none. */
export function writtenAt(entries: EntryMap, undo: { remove: readonly string[]; restore: readonly Entry[] }): Entry[] {
  return [...undo.remove, ...undo.restore.map(keyOf)].flatMap((key) => {
    const entry = entries.get(key);
    return entry === undefined ? [] : [{ ...entry }];
  });
}

export function entriesFromArray(entries: readonly Entry[]): EntryMap {
  const map: EntryMap = new Map();
  for (const entry of entries) {
    map.set(keyOf(entry), entry);
  }
  return map;
}

/**
 * Adds an entry. Adding a key to one list removes it from the other. Adding a key
 * that already exists in the same list changes nothing, except that a manual add
 * sets its source to manual.
 */
export function addEntry(map: EntryMap, entry: NewEntry, now: number): AddResult {
  const key = keyOf(entry);
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, { ...entry, addedAt: now });
    return "added";
  }
  if (existing.list !== entry.list) {
    map.set(key, { ...entry, addedAt: now });
    return "moved";
  }
  if (entry.source === "manual" && existing.source !== "manual") {
    map.set(key, { ...existing, source: "manual" });
    return "source-updated";
  }
  return "unchanged";
}

export function removeEntry(map: EntryMap, key: string): boolean {
  return map.delete(key);
}

/**
 * The keys of the entries that can decide a sender in an account, in the order they do: address scoped to the
 * account, address scoped to all, domain scoped to the account, domain scoped to all.
 */
function senderKeys(sender: Sender, accountId: string): string[] {
  return [entryKey("address", sender.address, accountId), entryKey("address", sender.address, SCOPE_ALL), entryKey("domain", sender.domain, accountId), entryKey("domain", sender.domain, SCOPE_ALL)];
}

/** Finds the entry that decides a sender in an account (see senderKeys). Returns null when the sender is unknown. */
export function matchSender(map: EntryMap, sender: Sender, accountId: string): Entry | null {
  for (const key of senderKeys(sender, accountId)) {
    const entry = map.get(key);
    if (entry !== undefined) {
      return entry;
    }
  }
  return null;
}

/**
 * The entry that decides a sender read from a message, as matchSender finds it. `recovered`: the sender is only an
 * address found in a value that is no address (see EffectiveSender.recovered in core/forward.ts), which tells what the
 * value shows and not who sent the message. The white list never decides for such a sender, so that a From written to
 * look like a trusted address is never trusted: null then. A black list entry decides it as any other sender, so that
 * a blocked domain stays blocked.
 */
export function matchRead(map: EntryMap, sender: Sender, accountId: string, recovered: boolean): Entry | null {
  const match = matchSender(map, sender, accountId);
  return recovered && match?.list === "white" ? null : match;
}

/**
 * Removes the entry that decides a sender in an account for as long as `lift` says so of it, and returns the removed
 * entries in that order: an older entry that would still decide the sender after a newer decision.
 */
export function liftDeciding(map: EntryMap, sender: Sender, accountId: string, lift: (entry: Entry) => boolean): Entry[] {
  const lifted: Entry[] = [];
  for (let deciding = matchSender(map, sender, accountId); deciding !== null && lift(deciding); deciding = matchSender(map, sender, accountId)) {
    lifted.push(deciding);
    map.delete(keyOf(deciding));
  }
  return lifted;
}

/** The entries that can decide a sender in an account, as a map of their own: matchSender finds the same in it, without a copy of the lists. */
export function senderEntries(map: EntryMap, sender: Sender, accountId: string): EntryMap {
  return new Map(senderKeys(sender, accountId).flatMap((key) => {
    const entry = map.get(key);
    return entry === undefined ? [] : [[key, entry] as const];
  }));
}

/**
 * True when the black list holds an entry that an AI verdict made for another address than the sender's at the same
 * registrable domain, in a scope that covers the account: only then does a further verdict list the whole domain.
 */
export function aiListedAnotherAddress(map: EntryMap, sender: Sender, accountId: string): boolean {
  for (const entry of map.values()) {
    if (
      entry.list === "black" &&
      entry.source === "ai" &&
      entry.kind === "address" &&
      entry.value !== sender.address &&
      (entry.scope === SCOPE_ALL || entry.scope === accountId) &&
      entry.value.slice(entry.value.lastIndexOf("@") + 1).endsWith(sender.domain) &&
      registrableDomain(entry.value.slice(entry.value.lastIndexOf("@") + 1)) === sender.domain
    ) {
      return true;
    }
  }
  return false;
}
