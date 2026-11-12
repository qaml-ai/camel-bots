import { prunePage, resolveValue, isPageNode, type PageDataFetch, type PageNode, type PageProp, type PageTree } from "../shared/pages/tree.ts";
import type { BotManifest, PageEvent, PageRights, EventOutcome } from "../types.ts";
import { pageEvent } from "../app/page-calls.ts";
import { sortPages } from "./pages.ts";
import { randomUUID } from "node:crypto";

export type PreviewUiStep =
  | { type: "click"; label: string }
  | { type: "type"; label: string; text: string }
  | { type: "viewport"; width: number; height: number }
  | { type: "assert"; text: string; visible?: boolean };
export interface PreviewUiInput { page?: string; as?: PageRights; steps?: PreviewUiStep[]; viewport?: { width: number; height: number } }

/**
 * Why a Window's fetch was not run. It takes the row that was pressed, and there was none to press: every list that
 * opens the Window was empty, or no list opens it.
 */
const NO_ROWS = "not run: no rows to open";
const NO_OPENER = "not run: no list opens its Window";

/** A Window of the page: the fetches its parts read, and the lists whose rows open it, in the page's order. */
interface PreviewOpener { list: PageNode; under?: PageProp; parent?: PreviewWindow }
interface PreviewWindow { node: PageNode; reads: Set<number>; openers: PreviewOpener[] }

function fetchesIn(value: unknown, into: Set<number>, skipWindows = false): Set<number> {
  if (!value || typeof value !== "object" || "lit" in value || skipWindows && "t" in value && value.t === "Window") return into;
  if ("data" in value && typeof value.data === "number") into.add(value.data);
  for (const child of Object.values(value)) fetchesIn(child, into, skipWindows);
  return into;
}

function pageWindows(tree: PageTree): PreviewWindow[] {
  const windows = new Map<string, PreviewWindow>();
  for (const child of tree.root.c ?? []) {
    const id = isPageNode(child) && child.t === "Window" ? child.p?.id : undefined;
    if (isPageNode(child) && id && "lit" in id && typeof id.lit === "string") windows.set(id.lit, { node: child, reads: fetchesIn(child, new Set()), openers: [] });
  }
  // `under` is the Tab or Section a list sits in: the outline names a Window's openers by it.
  const visit = (node: PageNode, under?: PageProp, parent?: PreviewWindow): void => {
    if (node.t === "Window") return;
    const here = (node.t === "Tab" || node.t === "Section" ? node.p?.title : undefined) ?? under;
    const opens = parent ? node.p?.opensOver : node.p?.opens;
    if ((node.t === "List" || node.t === "Table") && opens && "lit" in opens && typeof opens.lit === "string") windows.get(opens.lit)?.openers.push({ list: node, under: here, parent });
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, here, parent);
    if (node.row) visit(node.row, here, parent);
  };
  visit(tree.root);
  for (const window of windows.values()) if (window.node.row) visit(window.node.row, undefined, window);
  return [...windows.values()];
}

/**
 * The row the preview "presses" to open a Window: the first row of the first list that opens it and has a row. The
 * lists are tried in the page's order, so a first list that is empty (a "Needs review" with nothing in it) does not
 * leave the Window's data unrun while a later list has rows. `opened` with no row: every list that opens it is empty.
 */
function firstRow(window: PreviewWindow | undefined, config: Record<string, unknown>, data: unknown[], allowed: (opener: PreviewOpener) => boolean = () => true): { opened: boolean; row?: unknown } {
  const opened = !!window?.openers.length;
  for (const opener of window?.openers ?? []) {
    if (!allowed(opener)) continue;
    const { list } = opener;
    const of = list.p?.of;
    if (!of || "args" in of) continue;
    const rows = resolveValue(of, { config, data });
    if (Array.isArray(rows) && rows.length) return { opened, row: rows[0] };
  }
  return { opened };
}

/** Browserless evidence only: no method, browser, external effect or released data is used. */
export async function previewPage(input: PreviewUiInput, build: {
  pages: PageTree[]; manifest: BotManifest; config: Record<string, unknown>; guild: { id: string; name: string };
}, bot: string, user: { id: string; name: string }, run: (event: PageEvent) => Promise<EventOutcome>) {
  const persona = input.as ?? "owner";
  const level = persona === "manager" ? "guildAdmin" : persona;
  const access = {
    data: Object.fromEntries(Object.entries(build.manifest.ui?.data ?? {}).map(([name, spec]) => [name, spec.access])),
    methods: Object.fromEntries(Object.entries(build.manifest.ui?.methods ?? {}).map(([name, spec]) => [name, spec.access])),
  };
  const pages = sortPages(build.pages).map(page => prunePage(page, level, access)).filter((page): page is PageTree => page !== null);
  // With no page named, the first page of the list: the one a person's tab opens.
  const tree = input.page ? pages.find(page => page.id === input.page) : pages[0];
  // One entry per fetch, in the tree's order. `note` is on a fetch that was not run, with why.
  const data: Array<{ name: string; args: Record<string, unknown>; value?: unknown; error?: string; note?: string }> = [];
  const dataErrors: Array<{ name: string; message: string }> = [];
  const callErrors: Array<{ step: number; message: string }> = [];
  const stepErrors: Array<{ step: number; message: string }> = [];
  const assertions: Array<{ step: number; text: string; visible: boolean; passed: boolean }> = [];
  if (input.viewport) stepErrors.push({ step: -1, message: "Browserless preview does not type into fields or change the viewport." });
  // Pruning also removes stale config-key metadata; no hidden key names cross this boundary.
  if (tree) {
    const keys = new Set<string>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object" || "lit" in value) return;
      if ("config" in value && typeof value.config === "string") keys.add(value.config);
      for (const child of Object.values(value)) visit(child);
    };
    visit(tree.root); visit(tree.data);
    tree.configKeys = [...keys];
    const windows = pageWindows(tree);
    const values = (): unknown[] => tree.data.map((_, index) => data[index]?.value);
    const argsOf = (fetch: PageDataFetch, row?: unknown) => Object.fromEntries(Object.entries(fetch.args).map(([key, value]) => [key, resolveValue(value, { config: build.config, row })]));
    const fetchData = async (index: number, row?: unknown): Promise<void> => {
      const fetch = tree.data[index]!;
      const args = argsOf(fetch, row);
      try {
        const event = pageEvent({ bot, op: "data", name: fetch.name, args, callId: randomUUID() }, {
          user, rights: persona, guild: build.guild, surface: "web", preview: true,
        });
        const outcome = await run(event);
        if (!outcome.ok) throw new Error(outcome.error ?? outcome.reason ?? "Page data failed.");
        data[index] = { name: fetch.name, args, value: outcome.result ?? null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        data[index] = { name: fetch.name, args, error: message };
        dataErrors.push({ name: fetch.name, message });
      }
    };
    // Three passes, independent of declaration order: page, outer Windows, then inner Windows.
    const pageReads = fetchesIn(tree.root, new Set(), true);
    const owners = new Map<number, PreviewWindow>();
    for (const window of windows) for (const index of window.reads) owners.set(index, window);
    for (const [index, fetch] of tree.data.entries()) {
      const window = owners.get(index);
      if (window && !pageReads.has(index)) data[index] = { name: fetch.name, args: argsOf(fetch), note: window.openers.length ? NO_ROWS : NO_OPENER };
      else await fetchData(index);
    }
    const opened = new Set<PreviewWindow>();
    const openWindows = async (allowed: (opener: PreviewOpener) => boolean) => {
      for (const window of windows) {
        if (opened.has(window)) continue;
        const pressed = firstRow(window, build.config, values(), allowed);
        if (pressed.row === undefined) continue;
        opened.add(window);
        for (const index of window.reads) if (data[index]?.note) await fetchData(index, pressed.row);
      }
    };
    await openWindows(opener => !opener.parent);
    const outer = new Set(opened);
    await openWindows(opener => !!opener.parent && outer.has(opener.parent));
  }
  const outline = tree ? pageOutline(tree, build.config, data.map(entry => entry.value)) : "This page is not available to this persona.";
  for (const [step, request] of (input.steps ?? []).entries()) {
    if (request.type === "assert") {
      const visible = request.visible ?? true;
      assertions.push({ step, text: request.text, visible, passed: outline.includes(request.text) === visible });
    } else if (request.type === "click") callErrors.push({ step, message: "Browserless preview does not click buttons or run methods." });
    else stepErrors.push({ step, message: "Browserless preview does not type into fields or change the viewport." });
  }
  return { mode: "browserless" as const, as: persona, pages: pages.map(page => page.id), tree: tree ?? null, data, dataErrors, callErrors, stepErrors, assertions, outline };
}

/** The props whose words the outline shows on a part's line, and the ones only some parts have. */
const LABELS = ["title", "label", "description", "value", "hint", "alt", "submit"];
const OWN_LABELS: Partial<Record<PageNode["t"], string[]>> = { Person: ["name", "detail"], Tag: ["text"], DiscordLink: ["name"] };

/** A short structural outline, not a claim about browser layout or exact formatting. */
function pageOutline(tree: PageTree, config: Record<string, unknown>, data: unknown[]): string {
  const lines: string[] = [];
  const text = (value: unknown): string => value === undefined ? "—" : value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  const visit = (node: PageNode, depth: number, row?: unknown, more: string[] = []): void => {
    const values = { config, data, row };
    const prop = (key: string) => { const value = node.p?.[key]; return value && !("args" in value) ? resolveValue(value, values) : undefined; };
    // A Text's `title` is a flag (the Text is its window's title), not words. A Person, a Tag and a DiscordLink carry
    // their words in props of their own.
    const keys = node.t === "Text" ? LABELS.filter(key => key !== "title") : [...LABELS, ...(OWN_LABELS[node.t] ?? [])];
    // Message and Modal stay structural leaves. Their of values are fetched but never expanded into names here.
    const labels = keys.map(prop).filter(value => value !== undefined).map(text);
    if (node.t === "Text") for (const child of node.c ?? []) if (!isPageNode(child)) labels.push(text(resolveValue(child, values)));
    const list = node.t === "List" || node.t === "Table";
    const rows = list || node.t === "Chart" ? prop("of") : undefined;
    if (Array.isArray(rows)) labels.push(`${rows.length} rows`);
    if (list) {
      // What a person can do with the list: turn its pages, search it, filter it, open a row.
      if (prop("paged") === true) labels.push("paged");
      if (node.p?.search) labels.push("search");
      const filters = prop("filters");
      const names = (Array.isArray(filters) ? filters : []).map(filter => (filter as { name?: unknown } | null)?.name).filter(name => typeof name === "string");
      if (names.length) labels.push(`filters: ${names.join(", ")}`);
      const opens = prop("opensOver") ?? prop("opens");
      if (typeof opens === "string") labels.push(`opens: ${opens}`);
    }
    labels.push(...more);
    lines.push(`${"  ".repeat(depth)}${node.t}${labels.length ? `: ${labels.join(" | ")}` : ""}`);
    // A Window is listed after the page, with the lists that open it.
    for (const child of node.c ?? []) if (isPageNode(child) && child.t !== "Window") visit(child, depth + 1, row);
    // Keep the outline short even for a large table; all fetched rows remain available in data.
    if (node.row && Array.isArray(rows)) for (const item of rows.slice(0, 3)) visit(node.row, depth + 1, item);
  };
  visit(tree.root, 0);
  for (const window of pageWindows(tree)) {
    // An opener is named by the Tab or Section it sits in, or by its data when it sits in neither.
    const openers = window.openers.map(({ list, under, parent }) => {
      const of = list.p?.of;
      if (parent) {
        const title = parent.node.p?.title;
        const label = title && !("args" in title) ? resolveValue(title, { config, data }) : "Window";
        return `${of && "data" in of ? tree.data[of.data]?.name ?? "?" : list.t} in ${text(label)}`;
      }
      const name = under && !("args" in under) ? resolveValue(under, { config, data }) : undefined;
      return typeof name === "string" && name ? name : of && "data" in of ? `bot.data("${tree.data[of.data]?.name ?? "?"}")` : list.t;
    });
    const pressed = firstRow(window, config, data);
    visit(window.node, 0, pressed.row, [openers.length ? `opened by: ${openers.join(", ")}` : "opened by: nothing"]);
    // Its parts are shown for the row the preview pressed: the first row of the first list that opens it and has one.
    if (window.node.row) visit(window.node.row, 1, pressed.row);
  }
  return lines.join("\n");
}
