import { createContext, useContext, type ReactNode } from "react";
import { isPageNode, type PageNode, type PagePath, type PageProp, type PageTree, type PageValue } from "@shared/pages";
import type { PageError } from "@/api/pages";

export const isVersionChanged = (error: PageError) => error.code === "version_changed" || (error.status === 409 && error.code !== "config_conflict");

/** What a failed fetch or method says first (docs/design/pages.md §1, "What the viewer sees"): ours, translated. */
export function errorHeadline(error: PageError, t: PageHost["t"], failed: "load" | "do" = "load"): string {
  if (error.status === 403) return t("You no longer have access");
  if (isVersionChanged(error)) return t("This page was updated. Reload");
  if (error.status === 429) return t("Too many updates; trying again in {seconds} s", { seconds: Math.max(1, Math.ceil((error.retryAfterMs ?? 1000) / 1000)) });
  return failed === "load" ? t("Couldn't load this. Try again") : t("Couldn't do that. Try again");
}

/**
 * What the renderer needs from its surroundings (docs/design/pages.md §4): the tree and settings, how data is
 * fetched, how a method is called, and the app's own pieces (the settings form, the translation). The Page tab gives
 * it the real ones (use-page.ts); tests give it plain ones.
 */

export type DataState =
  | { status: "loading" }
  | { status: "error"; error: PageError }
  | { status: "ready"; value: unknown };

export interface PageHost {
  tree: PageTree;
  /** The settings the tree reads (`config.KEY`). */
  config: Readonly<Record<string, unknown>>;
  locale: string;
  t: (source: string, values?: Record<string, string | number>) => string;
  /**
   * A hook: the states of the given `tree.data` indexes (loading, failed or answered), the same on every render of a
   * component. A component shows as soon as its own data is in.
   */
  useData: (indexes: readonly number[]) => { states: ReadonlyMap<number, DataState>; retry: () => void };
  /**
   * Calls a method once. "failed" has already been shown (a toast); "unknown": the answer was lost, so whether it ran
   * isn't known and the next click reuses `callId`.
   */
  call: (method: string, args: Record<string, unknown>, callId: string) => Promise<"ok" | "failed" | "unknown">;
  /** `<Settings fields>`: the app's settings form for this server and build. */
  renderSettings: (fields?: readonly string[]) => ReactNode;
  /** The bot's owner: errors say what the bot said, and link to Activity. */
  isOwner: boolean;
  preview: boolean;
  /** Load the page again (after "This page was updated"). */
  reload?: () => void;
  /** Open the bot's Activity (a failed run's id). */
  openActivity?: () => void;
  /** Preview: a field the tree reads isn't in its data (a builder warning). */
  reportMissing?: (message: string) => void;
}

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
 * component reads its own, and a List's or Table's row template is read per row, so neither counts here.
 */
export function dataIndexes(node: PageNode): number[] {
  const into = new Set<number>();
  for (const prop of Object.values(node.p ?? {})) valueIndexes(prop, into);
  for (const child of node.c ?? []) {
    if (!isPageNode(child)) valueIndexes(child, into);
    else if (node.t === "Form" && child.t === "Field") for (const prop of Object.values(child.p ?? {})) valueIndexes(prop, into);
  }
  return [...into].sort((a, b) => a - b);
}

/** A description of a value for the builder: `bot.data("top").points` or the row's `title`. */
export function describeValue(value: PageValue, tree: PageTree): string {
  const path = (parts: PagePath) => parts.map(part => (typeof part === "number" ? `[${part}]` : `.${part}`)).join("");
  if ("data" in value) return `bot.data("${tree.data[value.data]?.name ?? value.data}")${path(value.path)}`;
  if ("row" in value) return `row${path(value.row)}`;
  if ("config" in value) return `config.${value.config}`;
  return "";
}
