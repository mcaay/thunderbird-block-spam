// The mail layer: thin wrappers over the Thunderbird messages, folders, accounts and
// identities APIs.

import { normalizeAddress } from "../core/address";
import { decodedWords } from "../core/encodedWords";
import { physicalFolder } from "../core/folders";
import { isForwardWrapper } from "../core/forward";
import type { MailPort, MimePart, SpecialUse } from "../core/ports";
import { FolderNotFound, ReadTimedOut } from "../core/ports";
import type { AccountInfo, FolderRef, Identity, MessageInfo } from "../core/types";

const PAGE_SIZE = 100;
/** The special uses of the folders that hold the user's own outgoing mail: what was sent or is still to be sent. */
const OUTGOING_USES: readonly string[] = ["sent", "drafts", "templates", "outbox"];
/** How long a read of a message may take: its headers, its structure, its text or its attachments. */
const READ_TIMEOUT_MS = 30 * 1000;

/** Converts a message header. Returns null for messages that are not in a folder (opened from a file). */
export function toMessageInfo(header: tb.MessageHeader): MessageInfo | null {
  const folder = header.folder;
  if (header.external || folder === undefined || folder.accountId === undefined) {
    return null;
  }
  const date = header.date instanceof Date ? header.date.getTime() : new Date(header.date).getTime();
  // The folder the message is in, also when a unified view shows it.
  const uses = folder.specialUse ?? [];
  return {
    id: header.id,
    accountId: folder.accountId,
    folder: { accountId: folder.accountId, path: folder.path },
    headerMessageId: header.headerMessageId ?? "",
    author: header.author ?? "",
    recipients: header.recipients ?? [],
    ccList: header.ccList ?? [],
    bccList: header.bccList ?? [],
    subject: header.subject ?? "",
    date: Number.isFinite(date) ? date : 0,
    size: header.size ?? 0,
    read: header.read === true,
    ...(uses.some((use) => OUTGOING_USES.includes(use)) ? { outgoing: true as const } : {}),
  };
}

function toFolderRef(folder: tb.MailFolder): FolderRef | null {
  if (folder.accountId === undefined || folder.isVirtual || folder.isUnified || folder.isTag) {
    return null;
  }
  return { accountId: folder.accountId, path: folder.path };
}

function emailsOf(mailboxes: tb.ParsedMailbox[]): string[] {
  const emails: string[] = [];
  for (const mailbox of mailboxes) {
    if (mailbox.group !== undefined) {
      emails.push(...emailsOf(mailbox.group));
    } else if (typeof mailbox.email === "string" && mailbox.email !== "") {
      emails.push(mailbox.email);
    }
  }
  return emails;
}

/** Pages of a message list. Stops the list on the server when the consumer stops early. */
export async function* messagePages(first: tb.MessageList): AsyncIterable<MessageInfo[]> {
  let page = first;
  try {
    for (;;) {
      yield page.messages.map(toMessageInfo).filter((info): info is MessageInfo => info !== null);
      if (page.id === null || page.id === undefined) {
        break;
      }
      page = await browser.messages.continueList(page.id);
    }
  } finally {
    if (page.id !== null && page.id !== undefined) {
      await browser.messages.abortList(page.id).catch(() => undefined);
    }
  }
}

/** How long the change of a read state may take before the message is moved without it. */
const SET_READ_MS = 2000;
/** How many messages are kept as read: a few more than are decided at once. */
const KEPT_READS = 8;

/** The read of a message that is kept, or a new one, which is kept instead of the oldest. */
function kept<T>(reads: Map<number, Promise<T>>, messageId: number, read: () => Promise<T>): Promise<T> {
  const known = reads.get(messageId);
  if (known !== undefined) {
    return known;
  }
  const fresh = read();
  reads.set(messageId, fresh);
  for (const oldest of reads.keys()) {
    if (reads.size <= KEPT_READS) {
      break;
    }
    reads.delete(oldest);
  }
  fresh.catch(() => {
    if (reads.get(messageId) === fresh) {
      reads.delete(messageId);
    }
  });
  return fresh;
}

export class ThunderbirdMail implements MailPort {
  /** Folder ids per account. Folder ids are only valid within a session, so they are never stored. */
  private folderIds = new Map<string, Promise<Map<string, string>>>();
  /** The inline text parts of the messages read last, so that the text of one and that of a wrapped forward are one read. */
  private readonly inline = new Map<number, Promise<tb.InlineTextPart[]>>();
  /** The messages read last in full, so that the headers and the structure of one are one read. */
  private readonly full = new Map<number, Promise<tb.MessagePart>>();

  /** Forgets cached folder ids, text parts and the messages read in full. Called when a job starts. */
  resetCache(): void {
    this.folderIds.clear();
    this.inline.clear();
    this.full.clear();
  }

  /**
   * The message in full as Thunderbird gives it without decrypting, kept while it is among those read last; a read
   * that fails is not kept. Its headers and its structure come from this one read (see headersOf and toMimePart).
   * The headers are asked for as the message carries them (`decodeHeaders: false`, see rawHeaders below): by default
   * Thunderbird decodes the RFC 2047 encoded words of every header value, wherever they stand.
   */
  private fullMessage(messageId: number): Promise<tb.MessagePart> {
    return kept(this.full, messageId, () =>
      browser.messages.getFull(messageId, { decrypt: false, decodeHeaders: false }).then((part) => {
        if (part.rawHeaders === undefined && part.headers !== undefined) {
          // A Thunderbird that decoded the headers although it was asked not to: such values are never read.
          throw new Error("Thunderbird gave the headers of the message decoded");
        }
        return part;
      }),
    );
  }

  /** The inline text parts of a message that hold text, kept while it is among those read last; a read that fails is not kept. */
  private inlineParts(messageId: number): Promise<tb.InlineTextPart[]> {
    return kept(this.inline, messageId, () => browser.messages.listInlineTextParts(messageId).then((list) => list.filter((part) => part.content.trim() !== "")));
  }

  async accounts(): Promise<AccountInfo[]> {
    const accounts = await browser.accounts.list(false);
    return accounts.map((account) => ({
      id: account.id,
      name: account.name,
      email: normalizeAddress(account.identities[0]?.email ?? ""),
    }));
  }

  async identities(): Promise<Identity[]> {
    const identities = await browser.identities.list();
    return identities
      .filter(
        (identity): identity is tb.MailIdentity & { accountId: string; email: string } =>
          typeof identity.accountId === "string" && typeof identity.email === "string" && identity.email !== "",
      )
      .map((identity) => ({ accountId: identity.accountId, email: identity.email }));
  }

  async specialFolders(use: SpecialUse): Promise<FolderRef[]> {
    const folders = await browser.folders.query({ specialUse: [use] });
    return folders.map(toFolderRef).filter((folder): folder is FolderRef => folder !== null);
  }

  private async folderId(folder: FolderRef): Promise<string> {
    let ids = this.folderIds.get(folder.accountId);
    if (ids === undefined) {
      // Only a real folder is found: a stored folder that is a saved search, a unified folder or a tag is not watched,
      // read or moved into or out of, so that its view never stands for the messages of other folders.
      ids = browser.folders
        .query({ accountId: folder.accountId })
        .then((folders) => new Map(folders.filter(physicalFolder).map((item) => [item.path, item.id])));
      this.folderIds.set(folder.accountId, ids);
    }
    const id = (await ids).get(folder.path);
    if (id === undefined) {
      this.folderIds.delete(folder.accountId);
      throw new FolderNotFound(folder);
    }
    return id;
  }

  async *messagesSince(folder: FolderRef, since: number, until?: number): AsyncIterable<MessageInfo[]> {
    const query: { folderId: string; fromDate: Date; toDate?: Date; messagesPerPage: number } = {
      folderId: await this.folderId(folder),
      fromDate: new Date(since),
      messagesPerPage: PAGE_SIZE,
    };
    if (until !== undefined) {
      query.toDate = new Date(until);
    }
    yield* messagePages(await browser.messages.query(query));
  }

  async *allMessages(folder: FolderRef): AsyncIterable<MessageInfo[]> {
    yield* messagePages(await browser.messages.list(await this.folderId(folder)));
  }

  async messageCount(folder: FolderRef): Promise<number | null> {
    const count = (await browser.folders.getFolderInfo(await this.folderId(folder))).totalMessageCount;
    return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : null;
  }

  async *newMessages(folder: FolderRef): AsyncIterable<MessageInfo[]> {
    const folderId = await this.folderId(folder);
    // Thunderbird has the number at hand, while a query looks at every message of the folder.
    if (((await browser.folders.getFolderInfo(folderId)).newMessageCount ?? 0) > 0) {
      yield* messagePages(await browser.messages.query({ folderId, new: true, messagesPerPage: PAGE_SIZE }));
    }
  }

  async parseAddresses(raw: string): Promise<string[]> {
    return emailsOf(await browser.messengerUtilities.parseMailboxString(raw));
  }

  async current(messageId: number): Promise<MessageInfo> {
    const message = toMessageInfo(await browser.messages.get(messageId));
    if (message === null) {
      throw new Error("The message is in no folder");
    }
    return message;
  }

  async headers(messageId: number, within?: number): Promise<Record<string, string[]>> {
    // Not from messages.getHeaders: Thunderbird never answers it for a message it has to fetch from an IMAP server in
    // chunks (one larger than about 160 KB, or smaller once it shrinks its chunks on a slow connection), while it gives
    // the same message in full at once. The full read gives the same headers.
    return headersOf(await withTimeout(this.fullMessage(messageId), "Timed out reading message headers", within));
  }

  async structure(messageId: number): Promise<MimePart> {
    // Without decrypting: an encrypted part keeps its type, and inline OpenPGP its armor.
    return toMimePart(await withTimeout(this.fullMessage(messageId), "Timed out reading the message"), 0);
  }

  async attachedMessageFrom(messageId: number, subject: string): Promise<string | null> {
    // Read on the same queue as every other message: a read that stalls must not hold the mail after it.
    const attachments = await withTimeout(browser.messages.listAttachments(messageId), "Timed out reading the attachments");
    const described = attachments.map((attachment) => ({
      message: attachment.message !== undefined && attachment.contentType.toLowerCase().startsWith("message/rfc822"),
      subject: attachment.message?.subject ?? "",
    }));
    const attached = attachments[0]?.message;
    if (!isForwardWrapper(subject, described) || attached === undefined) {
      return null;
    }
    // Thunderbird's author of the attached message keeps only the first mailbox of a From that names several: every
    // value of its From header is read, as for the message itself. A read that fails rejects, so that the sender is
    // not known now and the decision waits; only a From the attached message does not carry falls back to the author.
    if (typeof attached.id !== "number") {
      throw new Error("The attached message cannot be read");
    }
    const headers = await this.headers(attached.id);
    const values = (headers["from"] ?? []).filter((value) => value.trim() !== "");
    return values.length > 0 ? values.join(", ") : (attached.author ?? null);
  }

  async attachedMessages(messageId: number): Promise<number[]> {
    const attachments = await withTimeout(browser.messages.listAttachments(messageId), "Timed out reading the attachments");
    return attachments.flatMap(({ message }) => (typeof message?.id === "number" ? [message.id] : []));
  }

  async partSource(messageId: number, partName: string): Promise<string> {
    return withTimeout(browser.messages.getAttachmentFile(messageId, partName).then((file) => file.text()), "Timed out reading an attachment");
  }

  async bodyText(messageId: number): Promise<string> {
    // Like the headers, the text of a message still being downloaded can stay pending: the decision then waits.
    return withTimeout(this.shownText(messageId), "Timed out reading the text of the message");
  }

  async forwardText(messageId: number): Promise<string> {
    return withTimeout(this.forwarderText(messageId), "Timed out reading the text of the message");
  }

  async plainText(html: string): Promise<string> {
    return withTimeout(browser.messengerUtilities.convertToPlainText(html), "Timed out reading the text of the message");
  }

  /**
   * The plain part the forwarding mailbox wrote, otherwise its HTML part converted. Its header block stands there as
   * written, while the conversion of the HTML can quote it (Apple Mail puts it in a cited block).
   */
  private async forwarderText(messageId: number): Promise<string> {
    const parts = await this.inlineParts(messageId);
    const plain = parts.find((part) => part.contentType.toLowerCase().startsWith("text/plain"));
    if (plain !== undefined) {
      return plain.content;
    }
    const html = parts.find((part) => part.contentType.toLowerCase().startsWith("text/html"));
    return html === undefined ? "" : browser.messengerUtilities.convertToPlainText(html.content);
  }

  /**
   * The text the user sees: the HTML parts converted to plain text, in order, when the message has one, because
   * Thunderbird shows them, and a plain part next to them can say anything else; the plain parts only when it has
   * none. Remote content is never loaded: the conversion keeps the text alone.
   */
  private async shownText(messageId: number): Promise<string> {
    const parts = await this.inlineParts(messageId);
    const ofType = (type: string) => parts.filter((part) => part.contentType.toLowerCase().startsWith(type));
    const html = ofType("text/html");
    if (html.length > 0) {
      const texts: string[] = [];
      for (const part of html) {
        texts.push(await browser.messengerUtilities.convertToPlainText(part.content));
      }
      return texts.join("\n\n");
    }
    return ofType("text/plain")
      .map((part) => part.content)
      .join("\n\n");
  }

  async *findByMessageId(accountId: string, headerMessageId: string, folders?: readonly FolderRef[]): AsyncIterable<MessageInfo[]> {
    if (folders !== undefined) {
      for (const folder of folders) {
        yield* messagePages(await browser.messages.query({ folderId: await this.folderId(folder), headerMessageId, messagesPerPage: PAGE_SIZE }));
      }
      return;
    }
    // Every page: the sender writes the Message-ID, so any number of messages can carry it. The caller stops reading
    // once it knows enough, and the list is then stopped on the server.
    yield* messagePages(await browser.messages.query({ accountId, headerMessageId, messagesPerPage: PAGE_SIZE }));
  }

  async move(messageIds: number[], folder: FolderRef): Promise<void> {
    await browser.messages.move(messageIds, await this.folderId(folder));
  }

  async setRead(messageIds: number[], read: boolean): Promise<number[]> {
    // In time or not at all: a message whose read state does not come is moved all the same.
    const results = await Promise.allSettled(messageIds.map((id) => withTimeout(browser.messages.update(id, { read }), "the read state was not set in time", SET_READ_MS)));
    return messageIds.filter((_, index) => results[index]?.status === "fulfilled");
  }
}

/**
 * A native read that can stay pending for ever (a chunked IMAP fetch) rejects after `within` milliseconds (30 seconds
 * unless the caller wants less) with ReadTimedOut. The native request cannot be cancelled; what it gives later is dropped.
 */
async function withTimeout<T>(read: Promise<T>, message: string, within = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ReadTimedOut(message)), within);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parts nested deeper than this are not looked at: no real message has them, and one that does counts as unreadable. */
const MAX_PART_DEPTH = 32;

/**
 * The headers of a part by lowercase name, as the message carries them: Thunderbird's raw values, with the line breaks
 * of folded lines taken out and nothing decoded. Thunderbird's own decoding (the default of messages.getFull) turns
 * every RFC 2047 encoded word of a header value into its text, wherever it stands. Such a word is made of letters,
 * digits and "=?_" alone, so it passes as the local part of an envelope sender, as the name a sending host announces
 * and as the selector of a signature, and a mail server prints it as it is into its own headers. Decoded there, it
 * would put quotes, parentheses, semicolons and whole results of the sender's into the Authentication-Results header
 * of the server (see core/authResults.ts), a host into a Received hop, and an address into a header that names the
 * original sender of a forward. Read as written, it is one word that says nothing.
 * Only the Content- headers are decoded, as Thunderbird decoded them: a file name is often written in such words, and
 * the core reads the ending of every file name (see fileNames in core/decision.ts).
 */
function rawHeaders(part: tb.MessagePart): [string, string[]][] {
  return Object.entries(part.rawHeaders ?? {}).map(([name, values]) => {
    const key = name.toLowerCase();
    const list = (Array.isArray(values) ? values.map(String) : [String(values)]).map((value) => value.replace(/[\r\n]/g, ""));
    return [key, key.startsWith("content-") ? list.map(decodedWords) : list];
  });
}

/**
 * The headers of a message by lowercase name, every value of each, from the message in full (see rawHeaders).
 * Thunderbird gives a message as a message/rfc822 part whose headers are those of the message, and puts every
 * Content- header of the message (its Content-Type, Content-Disposition, Content-Transfer-Encoding) on the part
 * inside, the body of the message.
 */
export function headersOf(message: tb.MessagePart): Record<string, string[]> {
  const headers: Record<string, string[]> = {};
  const add = (part: tb.MessagePart, wanted: (name: string) => boolean): void => {
    for (const [key, values] of rawHeaders(part)) {
      if (wanted(key)) {
        (headers[key] ??= []).push(...values);
      }
    }
  };
  const wrapped = message.contentType?.toLowerCase() === "message/rfc822";
  add(message, (name) => !wrapped || name !== "content-type");
  const body = wrapped ? message.parts?.[0] : undefined;
  if (body !== undefined) {
    add(body, (name) => name.startsWith("content-"));
  }
  return headers;
}

/** Every value of a header of a part, whatever case its name is written in. */
function headerValues(part: tb.MessagePart, wanted: string): string[] {
  return rawHeaders(part)
    .filter(([name]) => name === wanted)
    .flatMap(([, values]) => values);
}

/**
 * The part as the core reads it: every Content-Type with its parameters (the values of its header and the type
 * Thunderbird parsed, so that the core can tell when they disagree), its file name and every Content-Disposition, the
 * text of a text part as the message carries it, not decrypted, the parts inside.
 */
function toMimePart(part: tb.MessagePart, depth = 0): MimePart {
  const declared = headerValues(part, "content-type").map((value) => value.toLowerCase());
  const parsed = typeof part.contentType === "string" ? part.contentType.toLowerCase() : null;
  const contentType = declared[0] ?? parsed ?? "";
  // Thunderbird's type adds something only when it is not the declared one or its media type.
  const adds = parsed !== null && declared.length > 0 && parsed !== contentType && parsed !== (contentType.split(";")[0] ?? "").trim();
  const others = [...declared.slice(1), ...(adds && parsed !== null ? [parsed] : [])];
  const inner = part.parts ?? [];
  const cut = depth >= MAX_PART_DEPTH && inner.length > 0;
  const result: MimePart = { contentType, parts: cut ? [] : inner.map((item) => toMimePart(item, depth + 1)) };
  if (others.length > 0) {
    result.otherTypes = others;
  }
  if (typeof part.name === "string" && part.name !== "") {
    result.filename = part.name;
  }
  // Every value: a later one can give the only name that says what the part is.
  const dispositions = headerValues(part, "content-disposition").map((value) => value.toLowerCase());
  if (dispositions.length > 0) {
    result.dispositions = dispositions;
  }
  if (depth > 0 && part.partName !== undefined && [contentType, ...others].some((type) => type.startsWith("message/"))) {
    result.partName = part.partName;
  }
  if (cut) {
    result.truncated = true;
  }
  if (typeof part.body === "string" && contentType.startsWith("text/")) {
    result.body = part.body;
  }
  if (typeof part.decryptionStatus === "string") {
    result.decryption = part.decryptionStatus;
  }
  return result;
}

/** The messages of a list, across its pages. Stops reading once there are more than the limit. */
export async function collect(list: tb.MessageList, limit = Number.POSITIVE_INFINITY): Promise<MessageInfo[]> {
  const messages: MessageInfo[] = [];
  for await (const page of messagePages(list)) {
    messages.push(...page);
    if (messages.length > limit) {
      break;
    }
  }
  return messages;
}

/**
 * The messages a command acts on: the selected messages of a mail tab, or the
 * message shown in a message tab or window. With a limit, the list is read only
 * until it is known to hold more than that.
 */
export async function messagesOfTab(tab: tb.Tab | undefined, limit = Number.POSITIVE_INFINITY): Promise<MessageInfo[]> {
  if (tab?.id === undefined) {
    return [];
  }
  if (tab.type === "mail") {
    return collect(await browser.mailTabs.getSelectedMessages(tab.id), limit);
  }
  if (tab.type === "messageDisplay") {
    return collect(await browser.messageDisplay.getDisplayedMessages(tab.id), limit);
  }
  return [];
}
