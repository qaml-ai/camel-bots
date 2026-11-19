import { renderToStaticMarkup } from "react-dom/server";
import type { PageDataFetch, PageNode, PageTree, PageValue } from "@shared/pages";
import { formatMessage } from "@/i18n";
import { PageView } from "./render";
import { fetchArgs, listStore, type CallResult, type DataState, type FetchOptions, type ListStore, type PageHost, type PickKind, type PickList, type PictureSource } from "./host";

/** A host for tests: data answers from a table, nothing is fetched, and the settings form is a marker. */

export const lit = (value: unknown): PageValue => ({ lit: value as never });
export function treeOf(children: PageNode[], data: PageDataFetch[] = [], extra: Partial<PageTree> = {}): PageTree {
  return { v: 1, id: "index", title: lit("T"), access: "owner", refresh: "live", data, methods: [], configKeys: [], sourceHash: "t", root: { t: "Page", p: { title: lit("T") }, c: children }, ...extra };
}

export interface TestHostOptions {
  tree: PageTree;
  /** State by `tree.data` index; an index not here is loading. */
  data?: Record<number, DataState>;
  /** State by a fetch's args as sent (`fetchArgs`, as JSON), over `data`: a list's other pages, a Window's row. */
  byArgs?: Record<string, DataState>;
  config?: Record<string, unknown>;
  guild?: string | null;
  /** The bot's name: "mochi" unless given. */
  botName?: string;
  isOwner?: boolean;
  preview?: boolean;
  catalog?: Record<string, string>;
  calls?: Array<{ method: string; args: Record<string, unknown>; callId: string }>;
  /** Each `useData` call's indexes. */
  asked?: number[][];
  /** Each fetch as it would be sent: its name and args (null: not sent). */
  sent?: Array<{ name: string; args: Record<string, unknown> | null }>;
  answer?: CallResult;
  lists?: ListStore;
  /** Kit 3: what picker fields list, by kind (leave out for a host with no lists, as an older one). */
  pick?: (kind: PickKind, q: string, ids?: readonly string[], threads?: boolean) => PickList;
  /** Kit 5: the server's pictures (leave out for a host with none: picture fields say upload isn't on). */
  pictures?: PictureSource;
  pictureHost?: string;
}

export function testHost(options: TestHostOptions): PageHost {
  const { tree, data = {}, byArgs = {}, config = {}, guild = "100000000000000001", botName = "mochi", isOwner = true, preview = false, catalog = {}, calls = [], asked = [], sent = [], answer = { outcome: "ok" }, lists = listStore(), pick, pictures, pictureHost } = options;
  return {
    ...(pick ? { usePickList: pick } : {}),
    ...(pictures ? { pictures } : {}),
    ...(pictureHost ? { pictureHost } : {}),
    tree, config, guild, locale: "en", botName, isOwner, preview, lists,
    t: (source, values) => formatMessage(source, values, catalog),
    useData: (indexes, fetchOptions: FetchOptions = {}) => {
      asked.push([...indexes]);
      return {
        states: new Map(indexes.map(index => {
          const fetch = tree.data[index];
          const args = fetchArgs(fetch, { config, row: fetchOptions.row }, fetchOptions.args?.get(index));
          sent.push({ name: fetch?.name ?? "", args });
          if (args === null) return [index, { status: "ready" as const, value: undefined }];
          return [index, byArgs[JSON.stringify(args)] ?? data[index] ?? { status: "loading" as const }];
        })),
        retry: () => {},
      };
    },
    call: async (method, args, callId) => { calls.push({ method, args, callId }); return answer; },
    renderSettings: fields => <div data-settings={fields ? fields.join(",") : "all"}>settings form</div>,
    reload: () => {},
  };
}

export const html = (options: TestHostOptions) => renderToStaticMarkup(<PageView host={testHost(options)} />);
export const ready = (value: unknown): DataState => ({ status: "ready", value });

/**
 * A line's markup split by direction box (spec 9.2): the words in each `<bdi>`, and the words outside every `<bdi>`,
 * with each box marked "[bdi]" where it sits. The browser isolates a `<bdi>`: a direction character in it (U+202E)
 * stops at its edge, so it cannot reorder the words outside it.
 */
export function bidiParts(markup: string): { boxes: string[]; outside: string } {
  const boxes = [...markup.matchAll(/<bdi[^>]*>(.*?)<\/bdi>/gs)].map(match => match[1]!);
  const outside = markup.replace(/<bdi[^>]*>.*?<\/bdi>/gs, "[bdi]").replace(/<[^>]*>/g, "");
  return { boxes, outside };
}
