import { createContext, useContext, type ReactNode } from "react";
import { isPageNode, resolveValue, type PageDataFetch, type PageNode, type PagePath, type PageProp, type PageTree, type PageValue } from "@shared/pages";
import type { PageError, PageMentions, PagePicture, PagePictureLinks, PagePictureList } from "@/api/pages";
import type { ConfigChannel, ConfigRole, ConfigThread, ServerEmoji, ServerMember } from "@/api/types";

export const isVersionChanged = (error: PageError) => error.code === "version_changed" || (error.status === 409 && error.code !== "config_conflict");

/**
 * The bot's own no (`call.refuse("…")`, docs/design/pages.md "Saying no"): its words, which the server sends to whoever
 * pressed. Told apart by the code alone, never by the status or the words. Anything else is a failure of ours or the
 * bot's, said in our words.
 */
export const refusalOf = (error: PageError): string | null => (error.code === "refused" && error.message.trim() ? error.message : null);

/** What a failed fetch or method says first (docs/design/pages.md §1, "What the viewer sees"): ours, translated, or the bot's own no. */
export function errorHeadline(error: PageError, t: PageHost["t"], failed: "load" | "do" | "preview" = "load"): string {
  const refused = refusalOf(error);
  if (refused !== null) return refused;
  if (error.status === 403) return t("You no longer have access");
  if (isVersionChanged(error)) return t("This page was updated. Reload");
  // A fetch shows this only after its one more try by itself failed too (use-page.ts pageDataRetry), and a method never
  // tries again by itself: neither promises another. A fetch says when the person may try again.
  if (error.status === 429) return failed === "do" ? t("The bot is busy. Try again in a moment.") : t("Too many updates. Try again in {seconds} s.", { seconds: Math.max(1, Math.ceil((error.retryAfterMs ?? 1000) / 1000)) });
  // A form's live preview says its own words above its own "Try again" button (form-preview.tsx).
  if (failed === "preview") return t("Couldn't show the preview.");
  return failed === "load" ? t("Couldn't load this. Try again.") : t("Couldn't do that. Try again.");
}

/**
 * What the renderer needs from its surroundings (docs/design/pages.md §4): the tree and settings, how data is
 * fetched, how a method is called, and the app's own pieces (the settings form, the translation). The Page tab gives
 * it the real ones (use-page.ts); tests give it plain ones.
 */

/**
 * A method's done words (docs/design/pages.md, "Done words"): the `done` of a result `{ done: "Banned. Told them by
 * DM." }`, as plain text cut at 200 characters. Nothing else in a result is ever shown; anything else is no words.
 */
export function doneWords(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const done = (result as { done?: unknown }).done;
  if (typeof done !== "string" || !done.trim()) return undefined;
  const words = [...done.trim()];
  return words.length > 200 ? `${words.slice(0, 199).join("")}…` : words.join("");
}

export type DataState =
  | { status: "loading" }
  | { status: "error"; error: PageError }
  /**
   * `stale`: an earlier answer, kept on screen while a newer one loads (a list with a search, filters or pages).
   * `mentions` (kit 3): the names the server sent for the ids in it, for a Message's mentions (mentions.tsx).
   */
  | { status: "ready"; value: unknown; stale?: boolean; mentions?: PageMentions; pictures?: PagePictureLinks };

/** How a set of fetches is asked for, besides their compiled args. */
export interface FetchOptions {
  /**
   * The row of the Window these parts are in (docs/design/pages.md, Kit 2): a Window's fetch may take a field of it.
   * A fetch whose row field is missing is not sent, and what reads it shows "—".
   */
  row?: unknown;
  /** A list's search, filters and page, by `tree.data` index: written over the compiled args in their places (5.4). */
  args?: ReadonlyMap<number, Readonly<Record<string, unknown>>>;
  /** Keep the last answer on screen, marked stale, while a newer one loads: a list's next page or search. */
  keep?: boolean;
}

/** How a method call ended, for the control that made it to show (docs/design/pages.md, "Saying no"). */
export type CallResult =
  /** It worked. `done` (kit 3): the method's own words for what it did, shown where it was pressed. */
  | { outcome: "ok"; done?: string }
  /** The bot said no: its words, shown in place to whoever pressed. Nothing changed. */
  | { outcome: "refused"; words: string }
  /**
   * Kit 3: the server found a field's value wrong (400 `field_invalid`, docs/design/pages.md kit 3 §1), so the method
   * never ran. Its words are for the person, on the field it names, or over the buttons when it names none we have.
   */
  | { outcome: "invalid"; words: string; field?: string }
  /** It failed (said in our words), or the answer was lost ("unknown": the next press reuses the call id). */
  | { outcome: "failed" | "unknown"; error: PageError };

/** What a list's controls hold (docs/design/pages.md 5.4): kept in the host, so a tab change inside the page keeps them. */
export interface ListState {
  /** What is in the search box. */
  typed: string;
  /** What was sent as `q`: the words once the typing stopped. */
  q: string;
  /** Each filter's picked choice, as its value's text, by the filter's name. */
  filters: Readonly<Record<string, string>>;
  /** The page asked for, from 1. */
  page: number;
  /** Next stays off on this page: it led to an empty one (a list with no `total` that ended on a full page). */
  endsAt?: number;
}
export interface ListStore {
  get(key: string): ListState | undefined;
  set(key: string, state: ListState): void;
}
/** A store for one page's lists, in memory only: never the URL, never the browser's storage. */
export function listStore(): ListStore {
  const states = new Map<string, ListState>();
  return { get: key => states.get(key), set: (key, state) => void states.set(key, state) };
}

export interface PageHost {
  imageHost?: string;
  /** Kit 5: the host a picture's signed link loads from (pictures.tsx), and the only one. */
  pictureHost?: string;
  /**
   * Kit 5: the server's pictures, for a picture field (field-picture.tsx). Not there (a public dashboard, a test):
   * the field says upload isn't on.
   */
  pictures?: PictureSource;
  tree: PageTree;
  /** The settings the tree reads (`config.KEY`). */
  config: Readonly<Record<string, unknown>>;
  /**
   * The server the page is open in, which a link into Discord goes to. Never from the bot's data. null in the
   * preview, whose test server is not a Discord server: links there are plain words.
   */
  guild: string | null;
  locale: string;
  t: (source: string, values?: Record<string, string | number>) => string;
  /**
   * A hook: the states of the given `tree.data` indexes (loading, failed or answered), the same on every render of a
   * component. A component shows as soon as its own data is in.
   */
  useData: (indexes: readonly number[], options?: FetchOptions) => { states: ReadonlyMap<number, DataState>; retry: () => void };
  /** Calls a method once, and says how it went. It shows nothing itself: the control that called says it in place. */
  call: (method: string, args: Record<string, unknown>, callId: string) => Promise<CallResult>;
  /** The page's lists' searches, filters and pages. */
  lists: ListStore;
  /** `<Settings fields>`: the app's settings form for this server and build. */
  renderSettings: (fields?: readonly string[]) => ReactNode;
  /**
   * The bot's name, as the dashboard shows it. The one toast a page shows for the bot (its no, when the button that
   * asked has gone) is titled with it, so the bot's words never read as the app's own (spec 9.2).
   */
  botName: string;
  /**
   * The bot's picture, for a Message drawn as the bot sent it (kit 3): its Discord picture or uploaded one, else its
   * emoji on its colour. Our own data, never the bot's. Without it the Message shows the name's first letter.
   */
  botFace?: { picture?: string | null; emoji?: string | null; color?: string | null };
  /**
   * Kit 4: the server the page is open in (the preview's: the server its test channel copies), as the frame names it:
   * an emoji field's picker heads the server's own emojis with it, as Discord's does. Not there: "Server emojis".
   */
  server?: { name: string; iconUrl?: string | null };
  /** The bot's owner: errors say what the bot said,. */
  isOwner: boolean;
  preview: boolean;
  /** Load the page again (after "This page was updated"). */
  reload?: () => void;
  /** Preview: a field the tree reads isn't in its data (a builder warning). */
  reportMissing?: (message: string) => void;
  /**
   * Kit 3: a hook, the server's lists for a picker field (a channel, a role, a person), the same on every render of a
   * component. Live: the routes Settings' pickers use, and the member search; with `threads` (a channel field whose
   * `channelTypes` names "thread"), the server's active threads too. Preview: the test server's. Not there (an older
   * host, a test): no list, and the field takes a pasted id or mention.
   */
  usePickList?: (kind: PickKind, q: string, ids?: readonly string[], threads?: boolean) => PickList;
  /**
   * Kit 4: a hook, the server's own emojis for an emoji field's picker, asked for once `wanted` (the picker opened),
   * the same on every render of a component. Live: `GET /api/servers/:guild/bots/:bot/emojis` (managers); preview: the
   * test server's. Not there (a public dashboard, a test): unicode emojis only.
   */
  useServerEmojis?: (wanted: boolean) => ServerEmojiList;
}

/**
 * Kit 5 (spec-pictures.md, "The route"): a page's pictures, in its server or the owner's test server. `on` false:
 * the server keeps uploads off (`pictures: false`), and a picture field has no button.
 */
export interface PictureSource {
  on: boolean;
  /** A hook: the server's pictures, asked for once `wanted` (a list opens, or a field holds one it has no link for). */
  useList: (wanted: boolean) => PictureList;
  /** Sends one picture (already shrunk), saying how much has gone; the server's answer, or its refusal thrown. */
  upload: (picture: Blob, onProgress: (fraction: number) => void) => Promise<PagePicture>;
  remove: (id: string) => Promise<void>;
}
export interface PictureList { list?: PagePictureList; loading: boolean; error: unknown; retry: () => void }

/** Kit 4: a server's emojis as an emoji field lists them, or why there are none yet. */
export interface ServerEmojiList { emojis?: ServerEmoji[]; loading: boolean; error: unknown }

/** What a picker field lists (kit 3). */
export type PickKind = "channel" | "role" | "member";
/**
 * A picker field's list, as the server gave it: channels, roles or people, or why there are none yet (loading) or at
 * all (an error: 403 `not_in_server`, Discord down). `search`: the people are a search the server runs, so `members`
 * holds only who matches `q`, and nothing while nothing is typed.
 */
export interface PickList {
  channels?: ConfigChannel[];
  /** A channel field that takes threads: the server's active threads, each under its channel. */
  threads?: ConfigThread[];
  roles?: ConfigRole[];
  members?: ServerMember[];
  loading: boolean;
  error: unknown;
  search?: boolean;
  /**
   * A search the server runs: the people chosen already (`ids`: a default, or one picked before), each asked for by
   * their id (`?q=<id>`), so the field shows their name and picture; `naming` while they are on their way.
   */
  named?: ServerMember[];
  naming?: boolean;
  /** Ask again for a list that didn't come. */
  retry?: () => void;
}

/**
 * The row of the Window being drawn (window.tsx): what its fetches take, at any depth, while a list inside it gives its
 * own template another row. null outside a Window.
 */
export const WindowRowContext = createContext<{ row: unknown } | null>(null);
/**
 * Whether what is drawn sits in a row's window (window.tsx): a confirm opened from there is stacked over it, a button
 * there is sized for a window, and a Discord form shown there has no cross of its own (modal.tsx).
 */
export const InWindowContext = createContext(false);
/** The fetch options of a part: in a Window, its row. */
export function useFetchRow(): FetchOptions {
  const at = useContext(WindowRowContext);
  return at ? { row: at.row } : NO_OPTIONS;
}
const NO_OPTIONS: FetchOptions = {};

const HostContext = createContext<PageHost | null>(null);
export const PageHostProvider = HostContext.Provider;
export function usePageHost(): PageHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("usePageHost must be used inside PageView");
  return host;
}

/** The `tree.data` indexes a value reads. */
function valueIndexes(prop: PageProp | undefined, into: Set<number>) {
  if (!prop) return;
  if ("args" in prop) {
    for (const value of Object.values(prop.args)) valueIndexes(value, into);
    return;
  }
  if ("data" in prop) into.add(prop.data);
}

/**
 * The data a node itself reads: its props and the values it shows as text, and (a Form) its fields' props. A child
 * component reads its own, and a List's or Table's row template is read per row, so neither counts here. `when` is
 * read before the node is (render.tsx), so it is not the node's own data either.
 */
export function dataIndexes(node: PageNode): number[] {
  const into = new Set<number>();
  for (const [name, prop] of Object.entries(node.p ?? {})) if (name !== "when" && name !== "unless") valueIndexes(prop, into);
  for (const child of node.c ?? []) {
    if (!isPageNode(child)) valueIndexes(child, into);
    else if (node.t === "Form" && child.t === "Field") for (const prop of Object.values(child.p ?? {})) valueIndexes(prop, into);
    // Kit 4: a FieldList's props and its Fields' (a field's choices from data); never a live Message's, which fetches by itself.
    else if (node.t === "Form" && (child.t as string) === "FieldList") {
      for (const [name, prop] of Object.entries(child.p ?? {})) if (name !== "when" && name !== "unless") valueIndexes(prop, into);
      for (const field of child.c ?? []) if (isPageNode(field) && field.t === "Field") for (const prop of Object.values(field.p ?? {})) valueIndexes(prop, into);
    }
  }
  return [...into].sort((a, b) => a - b);
}

/** The data a value reads, if it reads one: its `tree.data` index. */
export const dataIndexOf = (value: PageProp | undefined): number | undefined => (value && !("args" in value) && "data" in value ? value.data : undefined);

/**
 * A fetch's args as they are sent: the compiled ones resolved (settings, and in a Window its row), then a list's
 * controls written over them in their places, with what the compiler did not write (`q`) after. `null`: a row field it
 * needs is missing, so it is not sent at all.
 */
export function fetchArgs(fetch: PageDataFetch | undefined, at: { config: Readonly<Record<string, unknown>>; row?: unknown }, over?: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
  const args: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fetch?.args ?? {})) {
    const resolved = over && Object.hasOwn(over, name) ? over[name] : resolveValue(value, { config: at.config, row: at.row });
    if (value && typeof value === "object" && "row" in value && resolved === undefined) return null;
    if (resolved !== undefined) args[name] = resolved;
  }
  for (const [name, value] of Object.entries(over ?? {})) if (!Object.hasOwn(args, name) && value !== undefined) args[name] = value;
  return args;
}

/** A description of a value for the builder: `bot.data("top").points` or the row's `title`. */
export function describeValue(value: PageValue, tree: PageTree): string {
  const path = (parts: PagePath) => parts.map(part => (typeof part === "number" ? `[${part}]` : `.${part}`)).join("");
  if ("data" in value) return `bot.data("${tree.data[value.data]?.name ?? value.data}")${path(value.path)}`;
  if ("row" in value) return `row${path(value.row)}`;
  if ("config" in value) return `config.${value.config}`;
  return "";
}
