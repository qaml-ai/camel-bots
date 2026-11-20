/**
 * A page's tree (docs/design/pages.md §1–§3): the JSON a bot's `ui/*.tsx` compiles to, which the server prunes for a
 * viewer and the web app renders. Nothing here runs bot code: a tree is literals, references to data results and
 * settings, and components. No imports, so the web app uses this file as it is (web/vite.config.ts, `@shared`).
 */

/** The tree version. A renderer handles a fixed set; a new version means a new renderer case, never a rewrite. */
export const PAGE_TREE_VERSION = 1 as const;

/**
 * The kit this build knows (docs/design/pages.md, "Kit 2"). The version above stays 1: a tab left open never updates,
 * so a newer kit only adds component names and optional props an older renderer can skip. The compiler writes
 * `kit` on a tree only when the page uses something from that kit; a renderer that meets a higher number than its
 * own asks for a reload of the tab.
 */
export const PAGE_KIT = 5;

/** Fixed lucide names. A page chooses a name, never a URL or its own icon markup. */
export const PAGE_ICONS = [
  "users", "user", "user-plus", "user-minus", "user-check", "message-square", "messages-square", "hash", "at-sign",
  "shield", "shield-check", "shield-alert", "ban", "gavel", "ticket", "coins", "wallet", "gem", "gift", "party-popper",
  "trophy", "medal", "crown", "star", "heart", "flame", "zap", "sparkles", "target", "clock", "calendar", "timer",
  "hourglass", "trending-up", "trending-down", "activity", "server", "gamepad-2", "dice-5", "swords", "music", "mic",
  "bell", "megaphone", "mail", "book-open", "scroll-text", "circle-help", "info", "circle-check", "triangle-alert",
  "lock", "flag", "settings", "bot", "globe",
] as const;

/** Transport bounds (docs/design/pages.md §2), not product caps. */
export const PAGE_LIMITS = Object.freeze({
  /** One `ui/<id>.tsx` source. */
  sourceBytes: 64 * 1024,
  /** A compiled tree's JSON. */
  treeBytes: 64 * 1024,
  /** Components in one tree, row templates included. */
  nodes: 600,
  /** Component nesting, the root Page counting as 1. */
  depth: 24,
  /** Distinct `bot.data` fetches in one page. */
  fetches: 30,
  /** Pages in one bot (`ui/<id>.tsx`). */
  pages: 10,
  /** A Table or List's default and most rows. */
  rows: 200,
  rowsDefault: 50,
  /** A Chart's series. */
  series: 4,
  /** A Table's `progress` columns (kit 3): each is a bar in every row (security review b3, finding 1). */
  progressColumns: 4,
  /** Progress columns on one page, all its Tables together (each draws a bar a row, up to 200 rows a Table). */
  pageProgressColumns: 8,
  /** One data result, JSON characters (P2's v8-exec result budget). */
  resultCharacters: 64_000,
  /** Windows on one page. */
  windows: 8,
  /** Fields in one Button's confirm window. */
  windowFields: 8,
  /** A Table's or a List's filters, and the choices of one. */
  filters: 4,
  filterChoices: 25,
  /** What a person may type in a search box. */
  searchCharacters: 100,
  /** The words of a handler's refusal (`call.refuse`). */
  refusalCharacters: 200,
  /** Rows on one page of a paged Table or List, when `limit` isn't written. */
  pageRows: 25,
});

export type PageAccess = "owner" | "guildAdmin" | "member";
export type PageRefresh = "live" | "off";
export type PageFormat = "number" | "percent" | "date" | "datetime" | "relative" | "duration" | "user" |
  // Kit 4 (Text and Table columns only): Discord's markdown, and role or channel ids drawn as mentions.
  "markdown" | "role" | "channel";

/** JSON a page can carry: no `undefined`, no functions, no cycles. */
export type PageLiteral = string | number | boolean | null | PageLiteral[] | { [key: string]: PageLiteral };

/** A field path into a data result or a row: `bot.data("x").a.b[0]` is `["a", "b", 0]`. */
export type PagePath = ReadonlyArray<string | number>;

/**
 * A value (docs/design/pages.md's binding grammar): a literal, `config.KEY`, a data result and a field of it, or a
 * field of the row inside a List's or Table's template.
 */
export type PageValue =
  | { lit: PageLiteral }
  | { config: string }
  | { data: number; path: PagePath }
  | { row: PagePath };

/** A method's or a form's arguments: each a value, so `args={{ id: t.id }}` can hold the row. */
export interface PageArgs { args: Record<string, PageValue> }

/** A component's prop: a value, or (for a Button's or a Form's `args`) the arguments map. */
export type PageProp = PageValue | PageArgs;

export interface PageDataFetch {
  /** `ui.data`'s name. */
  name: string;
  args: Record<string, PageValue>;
}

export type PageNodeType = "Page" | "Section" | "Text" | "Stat" | "Table" | "List" | "Chart" | "Form" | "Field" |
  "Button" | "Tabs" | "Tab" | "Image" | "Settings" |
  // Kit 2. A renderer from before it draws nothing for these.
  "Person" | "Tag" | "DiscordLink" | "Window" |
  // Kit 3. Data-bound leaves use the same props and pruning as Stat.
  "Progress" | "Message" |
  // Kit 4. A list of rows inside a Form (its child Fields in `c`), and an on/off that saves when pressed.
  "FieldList" | "Switch" |
  // Kit 5. Another action that sends its Form's fields, and a Discord form preview.
  "Submit" | "Modal";

export interface PageNode {
  /** The component (`@camel/ui`'s name). */
  t: PageNodeType;
  /**
   * Its props: values, or `{ args: … }` for a Button's or a Form's arguments. A prop the component takes as a literal
   * (`format`, `columns`, `numbered`, a Tab's `title`) is a value too (`{ lit: … }`), so a renderer resolves every prop
   * the same way.
   */
  p?: Record<string, PageProp>;
  /** Its children: components, or (inside Text) values rendered as text. A Button's are its confirm window's parts. */
  c?: Array<PageNode | PageValue>;
  /** A List's or a Table's `(row) => <…>` template, or a Window's content for the row that opened it. */
  row?: PageNode;
}

/** One page, as `checkDraft` compiles it and as `bot_versions.pages` stores it. */
export interface PageTree {
  v: typeof PAGE_TREE_VERSION;
  /** The file's id: `ui/index.tsx` is `index`, the default page. */
  id: string;
  /** The Page's title, also on the root's props. */
  title: PageValue;
  access: PageAccess;
  refresh: PageRefresh;
  data: PageDataFetch[];
  /** The methods the page may call (pruned with the nodes that call them). */
  methods: string[];
  /** The `config.KEY`s the page reads. */
  configKeys: string[];
  /** Changes whenever the page's source does (not a cryptographic hash). */
  sourceHash: string;
  root: PageNode;
  /** The kit the page needs (PAGE_KIT), written only when it uses something newer than the first kit. */
  kit?: number;
  /** `<Page order={10}>`: where the page sits in the bot's list, low first. Left out when not written. */
  order?: number;
  /** `<Page activity>`: this page opens first when someone opens the bot inside Discord. At most one page per bot. Left out when not written. */
  activity?: true;
}

/** A component, as opposed to a value a Text renders. */
export function isPageNode(child: PageNode | PageValue): child is PageNode {
  return typeof (child as PageNode).t === "string";
}

/** What the renderer knows when it resolves a value: the load's data results, the settings, and the current row. */
export interface PageResolver {
  /** Results by `tree.data` index; a fetch that has not answered yet is absent. */
  data?: ReadonlyArray<unknown>;
  /** Settings by key (`manifest.config`). */
  config?: Readonly<Record<string, unknown>>;
  /** The row inside a List's or a Table's template. */
  row?: unknown;
}

/**
 * A field of a result, by path. A path that isn't there is `undefined`, which the renderer shows as "—"
 * (PAGE_MISSING_TEXT); it only reads own properties, so a path like `__proto__` finds nothing.
 */
export function resolvePath(root: unknown, path: PagePath): unknown {
  let value = root;
  for (const key of path) {
    if (Array.isArray(value)) {
      if (typeof key !== "number" || !Number.isInteger(key) || key < 0 || key >= value.length) return undefined;
      value = value[key];
      continue;
    }
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[String(key)];
  }
  return value;
}

/**
 * A value, as the renderer shows it: a literal, a setting, a data result's field, or the row's. A shape this build
 * does not know (a newer compiler's) is `undefined`, shown as "—" like any missing value: it never throws.
 */
export function resolveValue(value: PageValue, at: PageResolver): unknown {
  if (value === null || typeof value !== "object") return undefined;
  if ("lit" in value) return value.lit;
  if ("config" in value) return at.config?.[value.config];
  if ("data" in value) return at.data && Array.isArray(value.path) ? resolvePath(at.data[value.data], value.path) : undefined;
  if ("row" in value && Array.isArray(value.row)) return resolvePath(at.row, value.row);
  return undefined;
}

/** A prop: a value, or an args map whose values are resolved one by one. */
export function resolveProp(prop: PageProp, at: PageResolver): unknown {
  if (!("args" in prop)) return resolveValue(prop, at);
  const args: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(prop.args)) args[key] = resolveValue(value, at);
  return args;
}

/** Every prop of a node, resolved: what a renderer passes to its component. */
export function resolveProps(node: PageNode, at: PageResolver): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(node.p ?? {})) props[name] = resolveProp(prop, at);
  return props;
}

/** What a missing field shows (docs/design/pages.md §1, "What the viewer sees"). */
export const PAGE_MISSING_TEXT = "—";

/**
 * Who a page is pruned for. `guildAdmin` is someone with Manage Server in the server the page is opened in; `owner` is
 * the bot's owner. A person's level also lets them see everything a narrower one may (owner ⊃ guildAdmin ⊃ member).
 */
export type PageViewer = PageAccess;

/** What each `ui.data` and `ui.methods` entry declares (`access`, default "owner"), from `bot.ts`'s described export. */
export interface PageItemAccess {
  data?: Readonly<Record<string, PageAccess>>;
  methods?: Readonly<Record<string, PageAccess>>;
}

const MAY: Readonly<Record<PageViewer, readonly PageAccess[]>> = Object.freeze({
  owner: ["owner", "guildAdmin", "member"],
  guildAdmin: ["guildAdmin", "member"],
  member: ["member"],
});

/** Whether `viewer` may see or call something declared `access`. */
export function mayAccess(viewer: PageViewer, access: PageAccess): boolean {
  return MAY[viewer].includes(access);
}

interface Prune {
  viewer: PageViewer;
  /** Old `tree.data` index → new index, for the fetches this viewer may make. */
  data: ReadonlyMap<number, number>;
  methods: ReadonlySet<string>;
}

function pruneValue(value: PageValue, prune: Prune): PageValue | undefined {
  if (!("data" in value)) return value;
  const index = prune.data.get(value.data);
  return index === undefined ? undefined : { data: index, path: value.path };
}

function pruneProp(prop: PageProp, prune: Prune): PageProp | undefined {
  if (!("args" in prop)) return pruneValue(prop, prune);
  const args: Record<string, PageValue> = {};
  for (const [key, value] of Object.entries(prop.args)) {
    const kept = pruneValue(value, prune);
    // An argument read from a data result this viewer may not read would travel through the call: drop the node.
    if (!kept) return undefined;
    args[key] = kept;
  }
  return { args };
}

function pruneNode(node: PageNode, prune: Prune): PageNode | undefined {
  // Settings saves through the config APIs, which are a manager's: only a manager sees it.
  if (node.t === "Settings" && prune.viewer === "member") return undefined;
  const kept: PageNode = { t: node.t };
  // Progress and Message are data-bound leaves too. Every prop follows the same access check.
  if (node.p) {
    const props: Record<string, PageProp> = {};
    for (const [name, prop] of Object.entries(node.p)) {
      const value = pruneProp(prop, prune);
      // Decorations and a list's optional second action can disappear without hiding its contents.
      const list = node.t === "List" || node.t === "Table";
      if (node.t === "Tab" && name === "count" && !value) continue;
      if (list && (name === "reorder" || name === "reorderArgs")) {
        const action = node.p.reorder;
        const allowed = action && "lit" in action && typeof action.lit === "string" && prune.methods.has(action.lit);
        const args = node.p.reorderArgs;
        if (!allowed || (args && !pruneProp(args, prune))) continue;
      }
      if (!value) return undefined;
      // A Button's or a Form's action: the method's name isn't sent to someone who may not call it.
      if (name === "action" && !("args" in value) && "lit" in value && typeof value.lit === "string" && !prune.methods.has(value.lit)) return undefined;
      props[name] = value;
    }
    kept.p = props;
  }
  const hadChildren = (node.c?.length ?? 0) > 0;
  const children: Array<PageNode | PageValue> = [];
  for (const child of node.c ?? []) {
    if (isPageNode(child)) {
      const pruned = pruneNode(child, prune);
      if (node.t === "Form" && child.t === "FieldList" && !pruned) return undefined;
      if (pruned) children.push(pruned);
    } else {
      const value = pruneValue(child, prune);
      // A Text bound to forbidden data is one node: retaining its other text/config can reveal that node.
      if (!value) return undefined;
      children.push(value);
    }
  }
  if (node.t === "Form" || node.t === "Button" || node.t === "FieldList") {
    const names = new Set(children.filter(isPageNode).filter(child => child.t === "Field").flatMap(child => {
      const name = child.p?.name;
      return name && "lit" in name && typeof name.lit === "string" ? [name.lit] : [];
    }));
    // A dependent Field or display part cannot outlive its showIf controller.
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index]!;
      if (!isPageNode(child)) continue;
      const condition = child.p?.showIf;
      if (condition && "lit" in condition && condition.lit && typeof condition.lit === "object" && !Array.isArray(condition.lit)
        && typeof condition.lit.key === "string" && !names.has(condition.lit.key)) children.splice(index, 1);
    }
  }
  if (children.length || node.c?.length === 0) kept.c = children;
  if (node.t === "FieldList" && children.length !== node.c?.length) {
    const defaults = kept.p?.default;
    if (defaults && "lit" in defaults && Array.isArray(defaults.lit)) {
      const names = new Set(children.filter(isPageNode).flatMap(child => {
        const name = child.p?.name;
        return name && "lit" in name && typeof name.lit === "string" ? [name.lit] : [];
      }));
      kept.p!.default = { lit: defaults.lit.map(row => row && typeof row === "object" && !Array.isArray(row)
        ? Object.fromEntries(Object.entries(row).filter(([name]) => names.has(name))) : row) };
    }
  }
  if (node.row) {
    const row = pruneNode(node.row, prune);
    if (row) kept.row = row;
    // A Table's template is one actions column: without it the table keeps its data. A List is its template.
    else if (node.t !== "Table") return undefined;
  }
  // A Tab or a Section whose contents are all gone (or a Tabs whose Tabs are) is not shown at all. One a page made
  // empty (an authored <Section/>) stays: nothing was removed from it.
  if ((node.t === "Tab" || node.t === "Section" || node.t === "Tabs") && hadChildren && !children.length) return undefined;
  return kept;
}

/** A Form offers the same fields and args to its own action and each direct Submit. */
export function formActions(node: PageNode): string[] {
  return [node, ...(node.c ?? []).filter(isPageNode).filter(child => child.t === "Submit")].flatMap(part => {
    const action = part.p?.action;
    return action && "lit" in action && typeof action.lit === "string" ? [action.lit] : [];
  });
}

/** The Form's literal preview args and all names it owns, shared by compilation and pruning. */
export function formPreviewArgs(form: PageNode): { args: Record<string, PageValue>; names: Set<string> } {
  const args: Record<string, PageValue> = {};
  const names = new Set<string>();
  const base = form.p?.args;
  if (base && "args" in base) for (const [key, value] of Object.entries(base.args)) {
    names.add(key);
    if ("lit" in value) args[key] = value;
  }
  for (const field of (form.c ?? []).filter(isPageNode)) {
    if (field.t !== "Field" && field.t !== "FieldList") continue;
    const name = field.p?.name;
    const value = field.p?.default;
    if (name && "lit" in name && typeof name.lit === "string") {
      names.add(name.lit);
      if (value && "lit" in value) args[name.lit] = value;
    }
  }
  return { args, names };
}

/** Only a live part's own words re-read with its Form; conditions and Message time stay shared. */
export function livePartFetches(node: PageNode): Set<number> {
  const found = new Set<number>();
  if (!["Message", "Modal", "Text", "Tag"].includes(node.t) || !(node.p?.live && "lit" in node.p.live && node.p.live.lit === true)) return found;
  const keys = node.t === "Text" ? ["zone"] : node.t === "Tag" ? ["text", "tone"] : ["of"];
  for (const key of keys) { const value = node.p?.[key]; if (value && "data" in value) found.add(value.data); }
  if (node.t === "Text") for (const value of node.c ?? []) if (!isPageNode(value) && "data" in value) found.add(value.data);
  return found;
}

/** Live preview fetches carry copies of their Form's literals. Prune those copies with their source controls. */
function livePreviewArgs(root: PageNode): Map<number, ReturnType<typeof formPreviewArgs>> {
  const found = new Map<number, ReturnType<typeof formPreviewArgs>>();
  const visit = (node: PageNode): void => {
    if (node.t === "Form") {
      const fields = (node.c ?? []).filter(isPageNode);
      const args = formPreviewArgs(node);
      for (const preview of fields) {
        for (const index of livePartFetches(preview)) found.set(index, args);
      }
    }
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child);
    if (node.row) visit(node.row);
  };
  visit(root);
  return found;
}

function namedMethods(root: PageNode, props: readonly string[]): Set<string> {
  const names = new Set<string>();
  const visit = (node: PageNode): void => {
    for (const key of props) {
      const prop = node.p?.[key];
      if (prop && "lit" in prop && typeof prop.lit === "string") names.add(prop.lit);
    }
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child);
    if (node.row) visit(node.row);
  };
  visit(root);
  return names;
}

/**
 * The tree as one viewer may see it (docs/design/pages.md §3, "Pruning"): nodes bound to data or a method above their
 * access are removed, with any Tab or Section left empty and Settings for anyone who isn't a manager. `null` means the
 * page's own access is above theirs, so they may not open it at all. Each call is authorized again on the server.
 */
export function prunePage(tree: PageTree, viewer: PageViewer, access: PageItemAccess = {}): PageTree | null {
  if (!mayAccess(viewer, tree.access)) return null;
  const indexes = new Map<number, number>();
  let data: PageDataFetch[] = [];
  tree.data.forEach((fetch, index) => {
    if (!mayAccess(viewer, access.data?.[fetch.name] ?? "owner")) return;
    indexes.set(index, data.length);
    data.push(fetch);
  });
  let methods = tree.methods.filter(name => mayAccess(viewer, access.methods?.[name] ?? "owner"));
  const permitted = new Set(methods);
  let root = pruneNode(tree.root, { viewer, data: indexes, methods: permitted });
  if (!root || ((tree.root.c?.length ?? 0) > 0 && !root.c?.length)) return null;
  const live = new Map([...livePreviewArgs(tree.root)].flatMap(([index, form]) => indexes.has(index) ? [[indexes.get(index)!, form] as const] : []));
  if (live.size) {
    const surviving = livePreviewArgs(root);
    const remap = new Map<number, number>();
    const kept: PageDataFetch[] = [];
    data.forEach((fetch, index) => {
      if (live.has(index) && !surviving.has(index)) return;
      remap.set(index, kept.length);
      const original = live.get(index);
      const ownArgs = original ? Object.fromEntries(Object.entries(fetch.args).filter(([key, value]) => !original.names.has(key) || !("lit" in value))) : {};
      kept.push(original ? { ...fetch, args: { ...ownArgs, ...surviving.get(index)!.args } } : fetch);
    });
    data = kept;
    root = pruneNode(root, { viewer, data: remap, methods: permitted });
    if (!root) return null;
  }
  const reorders = namedMethods(tree.root, ["reorder"]);
  if (reorders.size) {
    const used = namedMethods(root, ["action", "reorder"]);
    methods = methods.filter(name => !reorders.has(name) || used.has(name));
  }
  // The title's own data index moved with the fetches that stayed: take it from the pruned root, not the old tree.
  const title = root.p?.title;
  return { ...tree, ...(title && !("args" in title) ? { title } : {}), data, methods, root };
}
