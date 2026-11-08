import { renderToStaticMarkup } from "react-dom/server";
import type { PageDataFetch, PageNode, PageTree, PageValue } from "@shared/pages";
import { formatMessage } from "@/i18n";
import { PageView } from "./render";
import type { DataState, PageHost } from "./host";

/** A host for tests: data answers from a table, nothing is fetched, and the settings form is a marker. */

export const lit = (value: unknown): PageValue => ({ lit: value as never });
export function treeOf(children: PageNode[], data: PageDataFetch[] = [], extra: Partial<PageTree> = {}): PageTree {
  return { v: 1, id: "index", title: lit("T"), access: "owner", refresh: "live", data, methods: [], configKeys: [], sourceHash: "t", root: { t: "Page", p: { title: lit("T") }, c: children }, ...extra };
}

export interface TestHostOptions {
  tree: PageTree;
  /** State by `tree.data` index; an index not here is loading. */
  data?: Record<number, DataState>;
  config?: Record<string, unknown>;
  isOwner?: boolean;
  preview?: boolean;
  catalog?: Record<string, string>;
  calls?: Array<{ method: string; args: Record<string, unknown>; callId: string }>;
  asked?: number[][];
}

export function testHost(options: TestHostOptions): PageHost {
  const { tree, data = {}, config = {}, isOwner = true, preview = false, catalog = {}, calls = [], asked = [] } = options;
  return {
    tree, config, locale: "en", isOwner, preview,
    t: (source, values) => formatMessage(source, values, catalog),
    useData: indexes => {
      asked.push([...indexes]);
      return { states: new Map(indexes.map(index => [index, data[index] ?? { status: "loading" as const }])), retry: () => {} };
    },
    call: async (method, args, callId) => { calls.push({ method, args, callId }); return "ok"; },
    renderSettings: fields => <div data-settings={fields ? fields.join(",") : "all"}>settings form</div>,
    reload: () => {}, openActivity: () => {},
  };
}

export const html = (options: TestHostOptions) => renderToStaticMarkup(<PageView host={testHost(options)} />);
export const ready = (value: unknown): DataState => ({ status: "ready", value });
