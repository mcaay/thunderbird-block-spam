// Interfaces the core logic needs from the outside world. The Thunderbird layer
// implements them with real APIs, the tests with in-memory fakes.

import type { ForwardTexts } from "./forward";
import type { AccessPoint, AccountInfo, FolderRef, Identity, MessageInfo, OutputCap } from "./types";

export type SpecialUse = "inbox" | "sent" | "junk";

export interface MailPort {
  accounts(): Promise<AccountInfo[]>;
  identities(): Promise<Identity[]>;
  /** Folders with the given special use, across all accounts. */
  specialFolders(use: SpecialUse): Promise<FolderRef[]>;
  /** Pages of messages in a folder dated after `since` and, when given, before `until`. */
  messagesSince(folder: FolderRef, since: number, until?: number): AsyncIterable<MessageInfo[]>;
  /** Pages of all messages in a folder. */
  allMessages(folder: FolderRef): AsyncIterable<MessageInfo[]>;
  /** How many messages a folder holds, or null when that is not known. */
  messageCount(folder: FolderRef): Promise<number | null>;
  /**
   * Pages of the messages of a folder that Thunderbird marks as new, those that came since the user last looked into it,
   * whatever their date. The folder is not read when it has none.
   */
  newMessages(folder: FolderRef): AsyncIterable<MessageInfo[]>;
  /** Addresses contained in one or more mailbox header values. */
  parseAddresses(raw: string): Promise<string[]>;
  /** A message as Thunderbird lists it now: loading it can have changed its size. Rejects when it is gone. */
  current(messageId: number): Promise<MessageInfo>;
  /**
   * All headers of a message, keyed by lowercase name. Rejects with ReadTimedOut when Thunderbird does not give them
   * within `within` milliseconds, by default the time any read of a message may take.
   */
  headers(messageId: number, within?: number): Promise<Record<string, string[]>>;
  /**
   * Raw From value of the attached message (message/rfc822) of an attached-forward wrapper with this subject (see
   * isForwardWrapper in core/forward.ts), or null when the message is none.
   */
  attachedMessageFrom(messageId: number, subject: string): Promise<string | null>;
  /**
   * The messages attached to a message (message/rfc822), not those inside them. The structure leaves out what they
   * hold; their own headers and structure are read by these ids. Rejects when they cannot be read.
   */
  attachedMessages(messageId: number): Promise<number[]>;
  /** The source of a part that is a message or a report (see MimePart.partName). Rejects when it cannot be read. */
  partSource(messageId: number, partName: string): Promise<string>;
  /**
   * The text the user sees: the HTML parts converted to plain text when the message has one, otherwise its plain parts.
   * Thunderbird may decrypt for it: it is read only for a message without a part that may be encrypted. Rejects with
   * ReadTimedOut when Thunderbird does not give it in time.
   */
  bodyText(messageId: number): Promise<string>;
  /** The two versions of the text, in which a wrapped forward can name its original sender. Rejects as bodyText. */
  forwardTexts(messageId: number): Promise<ForwardTexts>;
  /** An HTML text as plain text, without loading anything, as bodyText converts it. Rejects as bodyText. */
  plainText(html: string): Promise<string>;
  /** The MIME structure of a message as Thunderbird reports it without decrypting anything. Rejects when it cannot be read. */
  structure(messageId: number): Promise<MimePart>;
  /**
   * Pages of the messages of an account with this Message-ID header (without angle brackets), in whatever folders
   * they are, or only in `folders` when given. Stopping early stops the list.
   */
  findByMessageId(accountId: string, headerMessageId: string, folders?: readonly FolderRef[]): AsyncIterable<MessageInfo[]>;
  /** Moves messages. Rejects when the move fails. */
  move(messageIds: number[], folder: FolderRef): Promise<void>;
  /** Marks messages read or unread. Returns the ids it could change; the others are left out. */
  setRead(messageIds: number[], read: boolean): Promise<number[]>;
}

/** One part of a message, not decrypted. */
export interface MimePart {
  /** The Content-Type with its parameters, lowercased: the first value of the part's header, or the type Thunderbird gives. */
  contentType: string;
  /** Every other Content-Type of the part, lowercased: further values of its header, and the type Thunderbird parsed. */
  otherTypes?: string[];
  /** The name Thunderbird gives the part when it is a file. */
  filename?: string;
  /** Every Content-Disposition value of the part as it carries them, lowercased, for the file names they give. */
  dispositions?: string[];
  /** Of a message/* part below the top, whose content the structure leaves out: Thunderbird's name to read it by. */
  partName?: string;
  /** The text of a text part, as the message carries it. */
  body?: string;
  /** Thunderbird's own word that the part was encrypted ("success", "fail" or "skipped"), where it gives one. */
  decryption?: string;
  parts: MimePart[];
  /** True when the parts inside were not read, because the structure is nested deeper than is looked at. */
  truncated?: boolean;
}

/** Thrown by the mail layer for a folder that does not exist (any more): it holds nothing to read. */
export class FolderNotFound extends Error {
  constructor(folder: FolderRef) {
    super(`folder not found: ${folderKey(folder)}`);
    this.name = "FolderNotFound";
  }
}

/**
 * Thrown by the mail layer for a read of a message that Thunderbird did not answer in time (a message still being
 * downloaded): the message cannot be read now, and may be later.
 */
export class ReadTimedOut extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadTimedOut";
  }
}

/**
 * Thrown by the AI layer when `beforeSend` answers false: nothing was sent. Also when Thunderbird could not say what is
 * granted ("permissions"), which a test of a service names, since there is no message to try again later.
 */
export class SendCancelled extends Error {
  constructor(readonly why?: "permissions") {
    super("The request was not sent: the message is no longer to be scored.");
    this.name = "SendCancelled";
  }
}

/** What the caller of AiPort.score is asked and told about each request that carries the payload. */
export interface SendGuard {
  /**
   * Asked right before every request that carries the payload, a resend after a renewed sign-in included. The caller
   * reserves the request, then awaits `checks`, the AI layer's own checks (consent, the host and the agreed
   * destination), which reject when one fails, and then checks its own state again with nothing awaited before it
   * answers. The AI layer then checks that the request is still the one it read, also with nothing awaited, and sends
   * it. When the answer is false, or `checks` was not awaited, nothing is sent and the call rejects with SendCancelled.
   */
  beforeSend(checks: () => Promise<void>): Promise<boolean>;
  /** Told when a request that `beforeSend` let go is handed to the network. */
  sending?(): void;
  /** Told when a request that `beforeSend` let go is called off before anything of it was sent: the reservation goes back. */
  calledOff?(): Promise<void>;
  /** Told when that request got an HTTP answer, a success or an HTTP error: the service got the mail. */
  answered?(): void;
  /** Told the exact model before a request names it; the last one is that of the answer. Not for a service without a model. */
  names?(model: string): void;
}

export interface AiPort {
  /**
   * Scores a payload with one access point and returns a number from 0.00 to 1.00.
   * Rejects with an AccessPointError. `guard`, when given, is asked right before every request that carries the
   * payload, see SendGuard; when it answers false, nothing is sent and the call rejects with SendCancelled. `cap`, for
   * an OpenAI-compatible chat service, is the output cap to send instead of the one it learned: only the test of a
   * service gives one, with the built-in sample.
   */
  score(point: AccessPoint, prompt: string, payload: string, guard?: SendGuard, cap?: OutputCap): Promise<number>;
}

/** Persistent key-value storage, written through one serialized queue. */
export interface KeyValueStore {
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

export function folderKey(folder: FolderRef): string {
  return `${folder.accountId} ${folder.path}`;
}

export function sameFolder(a: FolderRef | null, b: FolderRef | null): boolean {
  return a !== null && b !== null && a.accountId === b.accountId && a.path === b.path;
}
