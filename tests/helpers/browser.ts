// A fake of the Thunderbird WebExtension API, enough to load the background page in a
// test and drive it through the requests of the settings page and the popup.

import { vi } from "vitest";
import type { FetchLike } from "../../src/ai/http";
import type { Reply, RequestName, Requests } from "../../src/tb/protocol";
import { fakeParseAddresses } from "./fakes";

type Listener = (...args: never[]) => unknown;

export class FakeEvent<L extends Listener = Listener> {
  readonly listeners: L[] = [];

  addListener(listener: L): void {
    this.listeners.push(listener);
  }

  removeListener(listener: L): void {
    const index = this.listeners.indexOf(listener);
    if (index !== -1) {
      this.listeners.splice(index, 1);
    }
  }

  hasListener(listener: L): boolean {
    return this.listeners.includes(listener);
  }
}

const ACCOUNT_ID = "account1";
const FOLDERS: tb.MailFolder[] = [
  { id: "f-root", accountId: ACCOUNT_ID, name: "Root", path: "/", specialUse: [], isRoot: true, isVirtual: false, isUnified: false, isTag: false },
  { id: "f-inbox", accountId: ACCOUNT_ID, name: "Inbox", path: "/INBOX", specialUse: ["inbox"], isRoot: false, isVirtual: false, isUnified: false, isTag: false },
  { id: "f-sent", accountId: ACCOUNT_ID, name: "Sent", path: "/Sent", specialUse: ["sent"], isRoot: false, isVirtual: false, isUnified: false, isTag: false },
  { id: "f-junk", accountId: ACCOUNT_ID, name: "Junk", path: "/Junk", specialUse: ["junk"], isRoot: false, isVirtual: false, isUnified: false, isTag: false },
  { id: "f-screening", accountId: ACCOUNT_ID, name: "Screening", path: "/Screening", specialUse: [], isRoot: false, isVirtual: false, isUnified: false, isTag: false },
];
const IDENTITY: tb.MailIdentity = { id: "identity1", accountId: ACCOUNT_ID, email: "me@mycompany.example", name: "Me" };
const PAGE_SIZE = 100;

/** One account (account1, me@mycompany.example) with an Inbox, Sent and Junk folder, and in-memory storage. */
export class FakeBrowser {
  storage: Record<string, unknown>;
  /** Granted host permission patterns. */
  readonly granted = new Set<string>();
  /** Granted optional API permissions, such as webRequest. */
  readonly grantedApis = new Set<string>();
  /** Granted data collection. Null where Thunderbird has no data collection permissions. */
  dataCollection: Set<string> | null = null;
  /** Every permissions.remove, in order. */
  readonly removedPermissions: tb.PermissionSet[] = [];
  /** Messages selected in the mail tab with id 1. */
  selected: tb.MessageHeader[] = [];
  /** All messages of a folder, by folder id, as messages.list returns them. */
  readonly folderMessages = new Map<string, tb.MessageHeader[]>();
  readonly moves: { ids: number[]; folderId: string }[] = [];
  /** Every messages.update, in order. */
  readonly updates: { id: number; read?: boolean; tags?: string[] }[] = [];
  /** Thunderbird's list of tags. */
  readonly tags = new Set<string>(["$label1", "$label2"]);
  /** The names of the alarms that are set. */
  readonly alarms = new Set<string>();
  readonly openedTabs: string[] = [];
  readonly closedTabs: number[] = [];
  readonly notifications: string[] = [];
  /** The ids of the notifications that were created with one. */
  readonly notificationIds: string[] = [];
  /** The toolbar button as the background last set it. */
  readonly badge: { text: string; title: string | null; color: string | null } = { text: "", title: null, color: null };
  /** Folders of account1 next to the Inbox, Sent, Junk and Screening, when a test wants more. */
  readonly extraFolders: tb.MailFolder[] = [];
  /** Messages opened in a tab, by their number. */
  readonly openedMessages: number[] = [];
  /** The drafts opened in a compose window: nothing of them is sent. */
  readonly drafts: Record<string, unknown>[] = [];
  /** Tabs brought to the front. */
  readonly activatedTabs: number[] = [];
  /** The settings page as an open tab, when a test wants one. */
  optionsTab: { id: number; windowId: number } | null = null;
  /** Whether that tab is the one in front. */
  optionsTabActive = false;
  optionsPageOpened = 0;
  /** The context menu items, as menus.create received them. */
  menuItems: { id?: string; parentId?: string; title?: string; type?: string; contexts?: string[] }[] = [];
  /** Messages the background sent to open pages. */
  readonly pageEvents: unknown[] = [];
  /** Thunderbird gives a moved message a new id. Here it keeps its own unless a test sets how far the new one is. */
  movedIdOffset = 0;
  /** Fired by messages.move. */
  readonly onMoved = new FakeEvent();
  readonly api: tb.Browser;

  private readonly lists = new Map<string, tb.MessageHeader[]>();
  private nextList = 1;
  private nextTab = 100;

  /** The other add-ons that are installed, by id, and how each answers a message. One that is missing makes the call fail. */
  readonly addons = new Map<string, (message: Record<string, unknown>) => unknown>();
  /** Messages the background sent to other add-ons. */
  readonly sentToAddons: { id: string; message: Record<string, unknown> }[] = [];
  /** Kept until Thunderbird is closed. */
  session: Record<string, unknown> = {};

  constructor(storage: Record<string, unknown> = {}) {
    this.storage = structuredClone(storage);
    const page = (messages: tb.MessageHeader[]): tb.MessageList => {
      if (messages.length <= PAGE_SIZE) {
        return { id: null, messages };
      }
      const id = `list-${this.nextList++}`;
      this.lists.set(id, messages.slice(PAGE_SIZE));
      return { id, messages: messages.slice(0, PAGE_SIZE) };
    };
    const empty: tb.MessageList = { id: null, messages: [] };
    const api = {
      accounts: {
        list: async () => [{ id: ACCOUNT_ID, name: "Work", type: "imap", identities: [IDENTITY], rootFolder: FOLDERS[0] }],
        get: async (id: string) => (id === ACCOUNT_ID ? { id, name: "Work", type: "imap", identities: [IDENTITY], rootFolder: FOLDERS[0] } : null),
      },
      identities: {
        list: async () => [IDENTITY],
        get: async (id: string) => (id === IDENTITY.id ? IDENTITY : null),
      },
      folders: {
        query: async (query: { accountId?: string; name?: string; specialUse?: string[] } = {}) =>
          [...FOLDERS, ...this.extraFolders].filter(
            (folder) =>
              (query.accountId === undefined || folder.accountId === query.accountId) &&
              (query.name === undefined || folder.name === query.name) &&
              (query.specialUse === undefined || query.specialUse.every((use) => folder.specialUse.includes(use))),
          ),
        getFolderInfo: async (folderId: string) => ({ totalMessageCount: (this.folderMessages.get(folderId) ?? []).length }),
      },
      messages: {
        // Only the lookups by Message-ID, by tag and by subject find messages: the date queries of a tick find none.
        query: async (query: { accountId?: string; folderId?: string; subject?: string; headerMessageId?: string; tags?: { tags: Record<string, boolean> } } = {}) =>
          query.tags !== undefined
            ? page([...this.folderMessages.values()].flat().filter((message) => Object.keys(query.tags?.tags ?? {}).some((tag) => message.tags?.includes(tag))))
            : query.subject !== undefined
            ? page((this.folderMessages.get(query.folderId ?? "") ?? []).filter((message) => message.subject.includes(query.subject ?? "")))
            : query.headerMessageId === undefined
            ? empty
            : page(
                [...this.folderMessages]
                  .filter(([folderId]) => query.folderId === undefined || folderId === query.folderId)
                  .flatMap(([, messages]) => messages)
                  .filter((message) => message.headerMessageId === query.headerMessageId && (query.accountId === undefined || message.folder?.accountId === query.accountId)),
              ),
        get: async (id: number) => {
          const found = [...this.folderMessages.values()].flat().find((message) => message.id === id);
          if (found === undefined) {
            throw new Error(`Message not found: ${id}.`);
          }
          return { ...found, tags: (found.tags ?? []).filter((tag) => this.tags.has(tag)) };
        },
        tags: {
          create: async (key: string) => {
            if (this.tags.has(key)) {
              throw new Error("Specified key already exists");
            }
            this.tags.add(key);
            return key;
          },
          update: async (key: string) => {
            if (!this.tags.has(key)) {
              throw new Error("Specified key does not exist");
            }
          },
          delete: async (key: string) => {
            if (!this.tags.delete(key)) {
              throw new Error("Specified key does not exist");
            }
          },
        },
        list: async (folderId: string) => page([...(this.folderMessages.get(folderId) ?? [])]),
        continueList: async (id: string) => {
          const rest = this.lists.get(id) ?? [];
          this.lists.delete(id);
          return page(rest);
        },
        abortList: async (id: string) => {
          this.lists.delete(id);
        },
        listAttachments: async () => [],
        listInlineTextParts: async () => [{ contentType: "text/plain", content: "Hello" }],
        getFull: async () => ({ contentType: "text/plain", rawHeaders: {}, body: "Hello", parts: [] }),
        update: async (id: number, properties: { read?: boolean; tags?: string[] }) => {
          this.updates.push({ id, ...properties });
          for (const [folderId, messages] of this.folderMessages) {
            this.folderMessages.set(
              folderId,
              messages.map((item) => (item.id === id ? { ...item, ...properties } : item)),
            );
          }
        },
        move: async (ids: number[], folderId: string) => {
          this.moves.push({ ids: [...ids], folderId });
          const target = FOLDERS.find((folder) => folder.id === folderId);
          for (const [source, messages] of this.folderMessages) {
            for (const message of messages.filter((item) => ids.includes(item.id))) {
              this.folderMessages.set(source, (this.folderMessages.get(source) ?? []).filter((item) => item !== message));
              const moved = { ...message, id: message.id + this.movedIdOffset, folder: target };
              this.folderMessages.set(folderId, [...(this.folderMessages.get(folderId) ?? []), moved]);
              for (const listener of this.onMoved.listeners) {
                (listener as (...lists: unknown[]) => void)({ id: null, messages: [message] }, { id: null, messages: [moved] });
              }
            }
          }
        },
        onNewMailReceived: new FakeEvent(),
        onUpdated: new FakeEvent(),
        onMoved: this.onMoved,
        onDeleted: new FakeEvent(),
      },
      messengerUtilities: {
        parseMailboxString: async (text: string) => fakeParseAddresses(text).map((email) => ({ email })),
        convertToPlainText: async (text: string) => text,
      },
      mailTabs: {
        getSelectedMessages: async () => page([...this.selected]),
      },
      messageDisplay: {
        getDisplayedMessages: async () => empty,
        open: async (properties: { messageId: number }) => {
          this.openedMessages.push(properties.messageId);
          return { id: this.nextTab++, active: true, type: "messageDisplay" };
        },
      },
      action: {
        setBadgeText: async (details: { text: string | null }) => {
          this.badge.text = details.text ?? "";
        },
        setBadgeBackgroundColor: async (details: { color: string | null }) => {
          this.badge.color = details.color;
        },
        setBadgeTextColor: async () => undefined,
        setTitle: async (details: { title: string | null }) => {
          this.badge.title = details.title;
        },
      },
      compose: {
        onAfterSend: new FakeEvent(),
        beginNew: async (details: Record<string, unknown>) => {
          this.drafts.push(details);
          return { id: this.nextTab++, active: true, type: "messageCompose" };
        },
      },
      commands: {
        getAll: async () => [],
        openShortcutSettings: async () => undefined,
        onCommand: new FakeEvent(),
        onChanged: new FakeEvent(),
      },
      tabs: {
        create: async (properties: { url: string }) => {
          this.openedTabs.push(properties.url);
          return { id: this.nextTab++, active: true, type: "content" };
        },
        query: async () => [
          { id: 1, type: "mail", active: true, windowId: 1 },
          ...(this.optionsTab === null ? [] : [{ ...this.optionsTab, type: "content", active: this.optionsTabActive, url: "moz-extension://test/options/options.html#log" }]),
        ],
        get: async (id: number) => ({ id, type: "mail", active: true, windowId: 1 }),
        update: async (id: number) => {
          this.activatedTabs.push(id);
          return { id, active: true };
        },
        remove: async (id: number | number[]) => {
          this.closedTabs.push(...(Array.isArray(id) ? id : [id]));
        },
      },
      windows: { openDefaultBrowser: async () => undefined, update: async () => undefined },
      alarms: {
        create: (name: string) => {
          this.alarms.add(name);
        },
        get: async (name: string) => (this.alarms.has(name) ? { name } : undefined),
        clear: async (name: string) => this.alarms.delete(name),
        onAlarm: new FakeEvent(),
      },
      menus: {
        create: (properties: { id?: string }) => {
          this.menuItems.push(properties);
          return properties.id ?? "";
        },
        removeAll: async () => {
          this.menuItems = [];
        },
        onClicked: new FakeEvent(),
      },
      notifications: {
        create: async (first: string | { message: string }, second?: { message: string }) => {
          const options = typeof first === "string" ? second : first;
          this.notifications.push(options?.message ?? "");
          if (typeof first === "string") {
            this.notificationIds.push(first);
          }
          return typeof first === "string" ? first : "notification";
        },
        onClicked: new FakeEvent(),
      },
      permissions: {
        request: async (set: tb.PermissionSet) => {
          for (const origin of set.origins ?? []) {
            this.granted.add(origin);
          }
          for (const name of set.permissions ?? []) {
            this.grantedApis.add(name);
          }
          for (const name of set.data_collection ?? []) {
            this.dataCollection?.add(name);
          }
          return true;
        },
        contains: async (set: tb.PermissionSet) =>
          (set.origins ?? []).every((origin) => this.granted.has(origin)) &&
          (set.permissions ?? []).every((name) => this.grantedApis.has(name)) &&
          (set.data_collection ?? []).every((name) => this.dataCollection?.has(name) === true),
        remove: async (set: tb.PermissionSet) => {
          this.removedPermissions.push(set);
          for (const origin of set.origins ?? []) {
            this.granted.delete(origin);
          }
          for (const name of set.permissions ?? []) {
            this.grantedApis.delete(name);
          }
          for (const name of set.data_collection ?? []) {
            this.dataCollection?.delete(name);
          }
          return true;
        },
        getAll: async () => ({
          origins: [...this.granted],
          permissions: [...this.grantedApis],
          ...(this.dataCollection === null ? {} : { data_collection: [...this.dataCollection] }),
        }),
        onAdded: new FakeEvent(),
        onRemoved: new FakeEvent(),
      },
      webRequest: undefined,
      storage: {
        local: {
          get: async (keys?: string | string[] | null) => {
            if (keys === null || keys === undefined) {
              return structuredClone(this.storage);
            }
            const wanted = Array.isArray(keys) ? keys : [keys];
            return structuredClone(Object.fromEntries(wanted.filter((key) => key in this.storage).map((key) => [key, this.storage[key]])));
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(this.storage, structuredClone(items));
          },
          remove: async (keys: string | string[]) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
              delete this.storage[key];
            }
          },
          clear: async () => {
            this.storage = {};
          },
        },
        session: {
          get: async (key: string) => (key in this.session ? { [key]: this.session[key] } : {}),
          set: async (items: Record<string, unknown>) => {
            Object.assign(this.session, items);
          },
        },
        onChanged: new FakeEvent(),
      },
      runtime: {
        id: "block-spam@thunderbird-block-spam",
        getURL: (path: string) => `moz-extension://test/${path}`,
        getManifest: () => ({ version: "1.0.0", name: "Block Spam", optional_permissions: ["accountsFolders", "webRequest"] }),
        getPlatformInfo: async () => ({ os: "linux" }),
        openOptionsPage: async () => {
          this.optionsPageOpened += 1;
        },
        sendMessage: async (...args: unknown[]) => {
          if (args.length === 1) {
            this.pageEvents.push(args[0]);
            return undefined;
          }
          const [id, message] = args as [string, Record<string, unknown>];
          this.sentToAddons.push({ id, message });
          const answer = this.addons.get(id);
          if (answer === undefined) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          return answer(message);
        },
        onMessage: new FakeEvent(),
        onMessageExternal: new FakeEvent(),
        onInstalled: new FakeEvent(),
        onStartup: new FakeEvent(),
      },
      i18n: {
        getMessage: (name: string, substitutions: string[] = []) =>
          substitutions.length === 0 ? name : `${name}(${substitutions.join(", ")})`,
        getUILanguage: () => "en",
      },
    };
    this.api = api as unknown as tb.Browser;
  }

  /** A plain folder of account1 without a role in Thunderbird. */
  static folder(path: string): tb.MailFolder {
    return { id: `f${path}`, accountId: ACCOUNT_ID, name: path.slice(path.lastIndexOf("/") + 1), path, specialUse: [], isRoot: false, isVirtual: false, isUnified: false, isTag: false };
  }

  /** A message header in a folder of account1, the Inbox unless another folder id is given. */
  static header(id: number, author: string, folderId = "f-inbox"): tb.MessageHeader {
    return {
      id,
      author,
      recipients: ["me@mycompany.example"],
      ccList: [],
      bccList: [],
      subject: `Subject ${id}`,
      date: new Date(Date.UTC(2026, 10, 21, 12)),
      headerMessageId: `msg-${id}@test`,
      size: 1000,
      external: false,
      folder: FOLDERS.find((folder) => folder.id === folderId),
    };
  }
}

export interface Background {
  /** Sends a request as the settings page or the popup does. */
  send<Name extends RequestName>(name: Name, args: Requests[Name]["request"]): Promise<Reply<Requests[Name]["result"]>>;
  /** Fires a browser event the background listens to. */
  fire(event: FakeEvent, ...args: unknown[]): unknown;
}

/** Loads a fresh copy of the background page against the fake. */
export async function loadBackground(fake: FakeBrowser, fetch: FetchLike): Promise<Background> {
  vi.resetModules();
  vi.stubGlobal("browser", fake.api);
  vi.stubGlobal("fetch", fetch);
  await import("../../src/background");
  const onMessage = fake.api.runtime.onMessage as unknown as FakeEvent<(message: unknown, sender: tb.MessageSender) => Promise<unknown>>;
  return {
    async send(name, args) {
      const listener = onMessage.listeners[0];
      if (listener === undefined) {
        throw new Error("the background registered no message listener");
      }
      return (await listener({ blockSpam: name, args }, { id: fake.api.runtime.id })) as never;
    },
    fire(event, ...args) {
      let result: unknown;
      for (const listener of event.listeners) {
        result = (listener as (...values: unknown[]) => unknown)(...args);
      }
      return result;
    },
  };
}
