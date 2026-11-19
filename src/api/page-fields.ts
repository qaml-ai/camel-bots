import { checkPictureField, type PagePictures, type PictureScope } from "./page-pictures.ts";
import { pageNames, type PageNameField, type PageNameFormat } from "../shared/pages/name-paths.ts";
import { pageNameBudget, pageNameStep, walkPagePaths, type PageNameBudget, type PageNamePath } from "./page-paths.ts";
import { pageColor, pageCustomEmoji, pageEmoji, pageTime, showIfMatches } from "../shared/pages/field-values.ts";
import { formActions, formPreviewArgs, livePartFetches, isPageNode, type PageNode, type PageProp, type PageTree } from "../shared/pages/tree.ts";

export interface PagePickerField {
  /** A top-level name, or a row cell's path, such as questions[].channel. */
  name: string;
  type: "channel" | "role" | "member" | "date" | "datetime" | "duration" | "select" | "text" | "number" | "boolean" | "color" | "emoji" | "time" | "picture" | "list" | "reorder";
  multiple: boolean;
  controller?: boolean;
  max: number;
  channelTypes?: string[];
  /** select only: undefined means some offering form resolves its choices at runtime. */
  choices?: Array<string | number>;
  /** duration's limits in milliseconds, or a FieldList's minimum rows. */
  min?: number;
  maxMs?: number;
  /** A FieldList's allowed keys; cells carry their list and key separately from their printable name. */
  children?: string[];
  list?: string;
  key?: string;
  /** The version declares it, but none of the caller's pruned Forms or Buttons offers it. */
  offered?: false;
  /** Conflicting stored declarations must never be checked as the last type seen. */
  conflict?: true;
}
const literal = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
const strings = (value: unknown): string[] | undefined => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const serverPicker = (field: PagePickerField) => ["channel", "role", "member"].includes(field.type);
export const PAGE_CHANGED = "This page changed. Reload it to save.";
// A literal field name can contain dots and brackets. Printable paths are never identities for merging checks.
const fieldId = (name: string, list?: string, key?: string) => JSON.stringify(list === undefined ? [name] : [list, key]);
const identity = (field: PagePickerField) => fieldId(field.name, field.list, field.key);

/** Each field as declared, before merging. A FieldList's children never become top-level arguments. */
type Declaration = { node: PageNode; name: string; list?: string; key?: string };
const declarationCache = new WeakMap<readonly PageTree[], Map<string, Declaration[]>>();
function methodFields(trees: readonly PageTree[], method: string, found: (node: PageNode, name: string, list?: string, key?: string) => void) {
  const cached = declarationCache.get(trees)?.get(method);
  if (cached) { for (const field of cached) found(field.node, field.name, field.list, field.key); return; }
  const declarations: Declaration[] = [];
  const collect = (node: PageNode, name: string, list?: string, key?: string) => declarations.push({ node, name, list, key });
  const visit = (node: PageNode, actions: readonly string[] = [], list?: string) => {
    if (node.t === "Form" || node.t === "Button" || node.t === "Switch") {
      const value = literal(node.p?.action);
      actions = node.t === "Form" ? formActions(node) : typeof value === "string" ? [value] : [];
      list = undefined;
    }
    const name = node.t === "Switch" ? literal(node.p?.name) ?? "on" : literal(node.p?.name);
    if (actions.includes(method) && typeof name === "string" && ["Field", "FieldList", "Switch"].includes(node.t)) {
      collect(node, list ? `${list}[].${name}` : name, list, list ? name : undefined);
      if (node.t === "FieldList") list = name;
    }
    if ((node.t === "List" || node.t === "Table") && literal(node.p?.reorder) === method) collect(node, "ids");
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, actions, list);
    if (node.row) visit(node.row, actions, list);
  };
  for (const tree of trees) visit(tree.root);
  const cache = declarationCache.get(trees) ?? new Map<string, Declaration[]>();
  cache.set(method, declarations); declarationCache.set(trees, cache);
  for (const field of declarations) found(field.node, field.name, field.list, field.key);
}

/** Checked fields merged across the method's forms. The compiler keeps their types alike, by path. */
export function pagePickerFields(trees: readonly PageTree[], method: string, checked?: ReadonlySet<string>): PagePickerField[] {
  const fields = new Map<string, PagePickerField>();
  const declarations: Array<{ node: PageNode; name: string; list?: string; key?: string }> = [];
  methodFields(trees, method, (node, name, list, key) => declarations.push({ node, name, list, key }));
  const checkedIds = new Set(checked), controllers = new Set<string>();
  const merged = new Map<string, { children: Set<string>; choices?: Set<string | number>; channelTypes?: Set<string> }>();
  for (const { node, list } of declarations) {
    const condition = record(literal(node.p?.showIf));
    if (typeof condition.key === "string") controllers.add(fieldId(condition.key, list, list ? condition.key : undefined));
  }
  for (const id of controllers) checkedIds.add(id);
  for (const { node, name, list, key } of declarations) {
    const type = literal(node.p?.type);
    if (list || node.t !== "Field" || ["channel", "role", "member", "date", "datetime", "duration", "color", "emoji", "time", "picture"].includes(String(type)) || literal(node.p?.multiple) === true) checkedIds.add(fieldId(name, list, key));
  }
  for (const { node, name, list, key } of declarations) {
    const id = fieldId(name, list, key);
    const type = node.t === "FieldList" ? "list" : node.t === "Switch" ? "boolean"
      : node.t === "List" || node.t === "Table" ? "reorder" : literal(node.p?.type);
    const multiple = literal(node.p?.multiple) === true;
    if (typeof type !== "string" || !checkedIds.has(id)) continue;
    const max = literal(node.p?.max), min = literal(node.p?.min), choices = literal(node.p?.choices);
    const field: PagePickerField = { name, type: type as PagePickerField["type"], multiple, ...(controllers.has(id) ? { controller: true } : {}),
      max: type === "text" && !multiple ? typeof max === "number" ? max : 4000 : type === "reorder" ? 200 : typeof max === "number" && Number.isFinite(max) ? Math.max(1, Math.min(type === "text" && multiple ? 500 : 25, Math.floor(max))) : 25,
      ...(list ? { list, key } : {}),
      ...(type === "list" ? { min: typeof min === "number" ? min : 0, children: (node.c ?? []).flatMap(child => {
        const name = isPageNode(child) && child.t === "Field" ? literal(child.p?.name) : undefined;
        return typeof name === "string" ? [name] : [];
      }) } : {}),
      ...(type === "duration" ? { ...(typeof min === "number" ? { min } : {}), ...(typeof max === "number" ? { maxMs: max } : {}) } : {}),
      ...(type === "channel" ? { channelTypes: strings(literal(node.p?.channelTypes)) } : {}),
      ...(type === "select" && (!node.p?.choices || "lit" in node.p.choices) ? { choices: Array.isArray(choices) ? choices.flatMap(choice => choice && typeof choice === "object" && !Array.isArray(choice) && (typeof choice.value === "string" || typeof choice.value === "number") ? [choice.value] : []) : [] } : {}),
    };
    const before = fields.get(id);
    const sets = merged.get(id) ?? { children: new Set<string>(), choices: field.choices ? new Set<string | number>() : undefined, channelTypes: field.channelTypes ? new Set<string>() : undefined };
    for (const child of field.children ?? []) sets.children.add(child);
    if (field.choices) for (const choice of field.choices) sets.choices?.add(choice); else sets.choices = undefined;
    if (field.channelTypes) for (const kind of field.channelTypes) sets.channelTypes?.add(kind); else sets.channelTypes = undefined;
    merged.set(id, sets);
    if (before) {
      if (before.conflict || before.type !== field.type || before.multiple !== field.multiple) field.conflict = true;
      field.max = Math.max(before.max, field.max);
      if (before.controller) field.controller = true;
      if (type === "duration" || type === "list") {
        if (before.min === undefined || field.min === undefined) delete field.min; else field.min = Math.min(before.min, field.min);
        if (before.maxMs === undefined || field.maxMs === undefined) delete field.maxMs; else field.maxMs = Math.max(before.maxMs, field.maxMs);
      }
    }
    fields.set(id, field);
  }
  for (const [id, field] of fields) {
    const sets = merged.get(id)!;
    if (field.type === "list") field.children = [...sets.children];
    if (field.type === "select") field.choices = sets.choices ? [...sets.choices] : undefined;
    if (field.type === "channel") field.channelTypes = sets.channelTypes ? [...sets.channelTypes] : undefined;
  }
  return [...fields.values()];
}

const offeredCache = new WeakMap<readonly PageTree[], WeakMap<readonly PageTree[], Map<string, PagePickerField[]>>>();
/** Version trees decide which fields are checked; pruned trees alone decide what each may hold. */
export function offeredFields(all: readonly PageTree[], visible: readonly PageTree[], method: string): PagePickerField[] {
  let viewers = offeredCache.get(all);
  if (!viewers) { viewers = new WeakMap(); offeredCache.set(all, viewers); }
  let cache = viewers.get(visible);
  if (!cache) { cache = new Map(); viewers.set(visible, cache); }
  const cached = cache.get(method);
  if (cached) return cached;
  const fields = pagePickerFields(all, method);
  // A Switch can make a plain boolean Field on another page checked too. That Field still offers the argument.
  const offered = new Map(pagePickerFields(visible, method, new Set(fields.map(identity))).map(field => [identity(field), field]));
  const result: PagePickerField[] = fields.map(field => field.conflict ? field : offered.get(identity(field)) ?? { ...field, offered: false });
  cache.set(method, result);
  return result;
}

const argsCache = new WeakMap<readonly PageTree[], Map<string, ReadonlySet<string>>>();
/**
 * Every top-level argument name an offering of the handler sends, in any of `trees`, as the web sends them
 * (web/src/pages/discord/bot/page: actions.tsx, switch.tsx, reorder.tsx, controls.tsx, form-preview.tsx): a call
 * carrying any other is refused (prepareInvocation). Names only; values stay the call's. A FieldList's row keys are its
 * own check (pagePickerProblem).
 * - A method: its Fields, FieldLists and Switches (methodFields, a Switch's name "on" unless given), a reorder's `ids`,
 *   and the `args` of each Button, Form (for its Submits too), Switch and reorder (`reorderArgs`) that calls it.
 * - Data: the args of each of its fetches; over one a Table or List shows, its filters' names, `page`, `limit` and `q`;
 *   over one a live part of a Form reads for its own words (livePartFetches), every name that Form sends.
 */
export function pageOfferedArgs(trees: readonly PageTree[], op: "data" | "method", name: string): ReadonlySet<string> {
  const key = JSON.stringify([op, name]);
  const cached = argsCache.get(trees)?.get(key);
  if (cached) return cached;
  const names = new Set<string>();
  const keys = (prop?: PageProp) => { if (prop && "args" in prop) for (const arg of Object.keys(prop.args)) names.add(arg); };
  if (op === "method") {
    methodFields(trees, name, (_node, field, list) => { if (list === undefined) names.add(field); });
    const visit = (node: PageNode): void => {
      if (node.t === "Form" ? formActions(node).includes(name) : (node.t === "Button" || node.t === "Switch") && literal(node.p?.action) === name) keys(node.p?.args);
      if ((node.t === "List" || node.t === "Table") && literal(node.p?.reorder) === name) keys(node.p?.reorderArgs);
      for (const child of node.c ?? []) if (isPageNode(child)) visit(child);
      if (node.row) visit(node.row);
    };
    for (const tree of trees) visit(tree.root);
  } else for (const tree of trees) {
    const reads = new Set(tree.data.flatMap((fetch, index) => fetch.name === name ? [index] : []));
    if (!reads.size) continue;
    for (const index of reads) for (const arg of Object.keys(tree.data[index]!.args)) names.add(arg);
    // A live part (a Message, Modal, Text or Tag) takes its Form's names over its own words' fetches only, the ones the
    // web sends them to and the live Field checks cover (livePartFetches): never a `when`'s, an `unless`'s or a time's.
    const liveReads = (node: PageNode) => [...livePartFetches(node)].some(index => reads.has(index));
    const visit = (node: PageNode, form?: PageNode): void => {
      if (node.t === "Form") form = node;
      const of = node.p?.of;
      if ((node.t === "List" || node.t === "Table") && of && "data" in of && reads.has(of.data)) {
        const filters = literal(node.p?.filters);
        for (const filter of Array.isArray(filters) ? filters : []) { const named = record(filter).name; if (typeof named === "string") names.add(named); }
        if (node.p?.paged) { names.add("page"); names.add("limit"); }
        if (node.p?.search) names.add("q");
      }
      if (form && liveReads(node)) for (const sent of formPreviewArgs(form).names) names.add(sent);
      for (const child of node.c ?? []) if (isPageNode(child)) visit(child, form);
      if (node.row) visit(node.row, form);
    };
    visit(tree.root);
  }
  const cache = argsCache.get(trees) ?? new Map<string, ReadonlySet<string>>();
  cache.set(key, names); argsCache.set(trees, cache);
  return names;
}
/** For tests: the names the arg and Field caches hold for these trees. A name a caller made up must never be one. */
export function pageCachedNames(trees: readonly PageTree[]): string[] {
  return [...argsCache.get(trees)?.keys() ?? [], ...[...declarationCache.get(trees)?.keys() ?? []].map(method => JSON.stringify(["fields", method]))];
}

/**
 * Drop a field only when there is an offering on the caller's pages and every offering hides it. No defaults, data,
 * config or browser visibility decide this. All decisions use the original args (or row), never earlier deletions.
 */
type VisibilityIndex = Map<string, Map<string, unknown[]>>;
const visibilityCache = new WeakMap<readonly PageTree[], Map<string, VisibilityIndex>>();
function visibilityIndex(trees: readonly PageTree[], method: string): VisibilityIndex {
  const cached = visibilityCache.get(trees)?.get(method);
  if (cached) return cached;
  const offers = new Map<string, { list?: string; key: string; conditions: unknown[] }>();
  methodFields(trees, method, (node, name, list, key) => {
    if (node.t !== "Field" && node.t !== "Switch") return;
    const id = fieldId(name, list, key);
    const entry = offers.get(id) ?? { list, key: key ?? name, conditions: [] };
    entry.conditions.push(literal(node.p?.showIf)); offers.set(id, entry);
  });
  const index: VisibilityIndex = new Map();
  for (const { list, key, conditions } of offers.values()) {
    const group = index.get(list ?? "") ?? new Map<string, unknown[]>();
    group.set(key, conditions); index.set(list ?? "", group);
  }
  const cache = visibilityCache.get(trees) ?? new Map();
  cache.set(method, index); visibilityCache.set(trees, cache);
  return index;
}
export function pageVisibleArgs(trees: readonly PageTree[], method: string, args: Record<string, unknown>): Record<string, unknown> {
  const hidden = (conditions: unknown[], values: Record<string, unknown>) => conditions.every(raw => {
    const condition = record(raw);
    if (typeof condition.key !== "string" || !Object.hasOwn(condition, "equals")) return false;
    const value = Object.hasOwn(values, condition.key) ? values[condition.key] : undefined;
    return !showIfMatches(value, condition.equals);
  });
  const index = visibilityIndex(trees, method);
  const filter = (values: Record<string, unknown>, list = "") => Object.fromEntries(Object.entries(values).filter(([key]) => {
    const conditions = index.get(list)?.get(key);
    return !conditions || !hidden(conditions, values);
  }));
  const result = filter(args);
  for (const [list, rows] of Object.entries(result)) if (index.has(list) && Array.isArray(rows)) {
    result[list] = rows.map(row => row && typeof row === "object" && !Array.isArray(row) ? filter(record(row), list) : row);
  }
  return result;
}

type FieldIndex = { top: Map<string, PagePickerField>; rows: Map<string, Map<string, PagePickerField>>; required: PagePickerField[] };
const fieldIndexes = new WeakMap<readonly PagePickerField[], FieldIndex>();
function fieldIndex(fields: readonly PagePickerField[]): FieldIndex {
  const cached = fieldIndexes.get(fields);
  if (cached) return cached;
  const index: FieldIndex = { top: new Map(), rows: new Map(), required: [] };
  for (const field of fields) {
    if (field.list === undefined) {
      index.top.set(field.name, field);
      if (field.type === "list" || field.type === "reorder") index.required.push(field);
    } else {
      const row = index.rows.get(field.list) ?? new Map();
      row.set(field.key!, field); index.rows.set(field.list, row);
    }
  }
  fieldIndexes.set(fields, index);
  return index;
}

/** Refuse unbounded input before visibility, normalization or expansion. Only sent cells are visited. */
export function pageBoundedArgs(fields: readonly PagePickerField[], args: Record<string, unknown>): { field?: string; message: string } | null {
  const index = fieldIndex(fields);
  const check = (field: PagePickerField, value: unknown): string | null => {
    if (field.type === "list") return pagePickerProblem(field, value);
    if (field.multiple && (!Array.isArray(value) || value.length > field.max)) return pagePickerProblem(field, value);
    if (field.controller) {
      if (field.type === "text" && typeof value === "string" && value.length > field.max) return "Enter text.";
      return pagePickerProblem(field, value);
    }
    return null;
  };
  for (const [key, value] of Object.entries(args)) {
    const field = index.top.get(key);
    if (field) {
      const message = check(field, value);
      if (message) return { field: key, message };
    }
    const cells = index.rows.get(key);
    if (cells && Array.isArray(value)) for (let i = 0; i < value.length; i++) {
      for (const [key, entry] of Object.entries(record(value[i]))) {
        const cell = cells.get(key);
        const message = cell && check(cell, entry);
        if (message) return { field: `${field!.name}.${i}.${key}`, message };
      }
    }
  }
  return null;
}

/** Expand only submitted fields and cells. The preflight has already bounded every list. */
export function pageFieldValues(fields: readonly PagePickerField[], args: Record<string, unknown>): Array<{ field: PagePickerField; value: unknown }> {
  const index = fieldIndex(fields), result: Array<{ field: PagePickerField; value: unknown }> = [];
  for (const field of index.required) result.push({ field, value: args[field.name] });
  for (const [key, value] of Object.entries(args)) {
    const field = index.top.get(key);
    if (field && field.type !== "list" && field.type !== "reorder") result.push({ field, value });
    const cells = index.rows.get(key);
    if (cells && Array.isArray(value)) value.forEach((row, i) => {
      for (const [key, value] of Object.entries(record(row))) {
        const field = cells.get(key);
        if (field) result.push({ field: { ...field, name: `${field.list}.${i}.${key}` }, value });
      }
    });
  }
  return result;
}

export interface PagePickerTargets {
  channels?: readonly { id: string; kind: string }[];
  roles?: readonly { id: string }[];
  members?: ReadonlySet<string>;
  emojis?: readonly { id: string; name: string; animated?: boolean }[];
}
const realDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const pageEmojiId = (value: unknown): string | undefined => pageCustomEmoji(value)?.id;

/** Convert old tabs' colour text, including row cells, without changing the caller's object. */
export function pageNormalizedArgs(fields: readonly PagePickerField[], args: Record<string, unknown>): Record<string, unknown> {
  const index = fieldIndex(fields);
  const normalize = (values: Record<string, unknown>, fields?: Map<string, PagePickerField>) => Object.fromEntries(Object.entries(values).map(([key, value]) =>
    [key, fields?.get(key)?.type === "color" ? pageColor(value) ?? value : value]));
  const result = normalize(args, index.top);
  for (const [key, value] of Object.entries(args)) if (index.rows.has(key) && Array.isArray(value)) {
    result[key] = value.map(row => row && typeof row === "object" && !Array.isArray(row) ? normalize(record(row), index.rows.get(key)) : row);
  }
  return result;
}

const liveMethods = new WeakMap<readonly PageTree[], Map<string, string[]>>();
/** A live fetch gets each Form's own action's checks. A pruned Submit must not prevent previews. */
export function pageLiveMethods(trees: readonly PageTree[], name: string): readonly string[] {
  let cache = liveMethods.get(trees);
  if (!cache) {
    const methods = new Map<string, Set<string>>();
    for (const tree of trees) {
      const visit = (node: PageNode, actions: readonly string[] = []): void => {
        if (node.t === "Form") { const action = literal(node.p?.action); actions = typeof action === "string" ? [action] : []; }
        for (const index of actions.length ? livePartFetches(node) : []) {
          const name = tree.data[index]?.name;
          if (name) { const found = methods.get(name) ?? new Set<string>(); for (const method of actions) found.add(method); methods.set(name, found); }
        }
        for (const child of node.c ?? []) if (isPageNode(child)) visit(child, actions);
        if (node.row) visit(node.row, actions);
      };
      visit(tree.root);
    }
    cache = new Map([...methods].map(([name, methods]) => [name, [...methods]]));
    liveMethods.set(trees, cache);
  }
  return cache.get(name) ?? [];
}
export const pageLiveData = (trees: readonly PageTree[], name: string): boolean => pageLiveMethods(trees, name).length > 0;

/** Kit 5's picture picker check; kept separate so the compiler/renderer branch can replace its stub. */
export async function pagePictureProblem(field: PagePickerField, value: unknown, pictures: PagePictures | undefined, scope: PictureScope): Promise<void> {
  if (field.type === "picture") await checkPictureField(pictures?.db, scope, value, field.name);
}

const childKeys = new WeakMap<PagePickerField, Set<string>>();

/** Check shape before asking Discord. Supplied lists then decide which ids belong to this server. */
export function pagePickerProblem(field: PagePickerField, value: unknown, targets: PagePickerTargets = {}): string | null {
  if (field.conflict) return PAGE_CHANGED;
  const words = field.type === "duration" ? "Enter a length of time." : field.type === "date" ? "Pick a date."
    : field.type === "datetime" ? "Pick a date and time." : field.type === "color" ? "Pick a colour."
    : field.type === "emoji" ? "Pick an emoji from the list." : field.type === "time" ? "Pick a time."
    : field.type === "picture" ? "Pick a picture again."
    : field.type === "boolean" ? "Choose on or off." : field.type === "number" ? "Enter a number."
    : field.type === "text" ? (field.multiple ? "Enter words of 1 to 100 characters each." : "Enter text.")
    : field.type === "list" ? "Enter a list of rows using this form's fields." : field.type === "reorder" ? "Send up to 200 different row ids." : "Pick from the list.";
  if ((field.type === "list" && value === undefined) || (field.type === "text" && field.multiple && typeof value === "string")) return PAGE_CHANGED;
  if (field.offered === false) return words;
  if (field.type === "list" && !childKeys.has(field)) childKeys.set(field, new Set(field.children));
  if (field.type === "list") return Array.isArray(value) && value.length <= field.max && value.length >= (field.min ?? 0)
    && value.every(row => row !== null && typeof row === "object" && !Array.isArray(row) && Object.keys(row).every(key => childKeys.get(field)!.has(key))) ? null : words;
  if (field.type === "reorder") return Array.isArray(value) && value.length <= 200 && new Set(value).size === value.length
    && value.every(id => typeof id === "string" || typeof id === "number" && Number.isFinite(id)) ? null : words;
  if (field.type === "picture") return value === undefined || value === null || typeof value === "string" ? null : words;
  if (field.type === "boolean") return typeof value === "boolean" ? null : words;
  if (field.type === "number") return typeof value === "number" && Number.isFinite(value) ? null : words;
  if (field.type === "text" && !field.multiple) return typeof value === "string" ? null : words;
  if (field.type === "color") return pageColor(value) !== undefined ? null : words;
  if (field.type === "time") return pageTime(value) ? null : words;
  if (field.type === "emoji") {
    const custom = pageCustomEmoji(value);
    if (custom) return !targets.emojis || targets.emojis.some(emoji => emoji.id === custom.id && emoji.name === custom.name && (emoji.animated === true) === custom.animated) ? null : words;
    return pageEmoji(value) ? null : words;
  }
  if (field.type === "duration") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    && (field.min === undefined || value >= field.min) && (field.maxMs === undefined || value <= field.maxMs) ? null : words;
  if (field.type === "date") return typeof value === "string" && realDate(value) ? null : words;
  if (field.type === "datetime") return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/.test(value)
    && realDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value)) ? null : words;
  const wrong = field.type === "channel" ? "That channel isn't in this server. Pick another."
    : field.type === "role" ? "That role isn't in this server. Pick another."
    : field.type === "member" ? "That person isn't in this server. Pick another." : words;
  if (field.multiple) {
    if (!Array.isArray(value) || value.length > field.max) return `Pick up to ${field.max}.`;
    if (new Set(value).size !== value.length) return "Pick each only once.";
  }
  for (const entry of field.multiple ? value as unknown[] : [value]) {
    if (field.type === "text") { if (typeof entry !== "string" || entry.length < 1 || [...entry].length > 100) return words; continue; }
    // A dynamic select checks shape only. Its handler checks membership, as a single select's does.
    if (field.type === "select") {
      if (!(typeof entry === "string" || typeof entry === "number" && Number.isFinite(entry)) || field.multiple && field.choices && !field.choices.includes(entry as string | number)) return wrong;
      continue;
    }
    if (typeof entry !== "string" || serverPicker(field) && !/^\d{15,21}$/.test(entry)) return wrong;
    // A thread only where `channelTypes` names "thread": a Field without channelTypes takes every kind but threads.
    if (field.type === "channel" && targets.channels && !targets.channels.some(channel => channel.id === entry && (field.channelTypes ? field.channelTypes.includes(channel.kind) : channel.kind !== "thread"))) return wrong;
    if (field.type === "role" && targets.roles && !targets.roles.some(role => role.id === entry)) return wrong;
    if (field.type === "member" && targets.members && !targets.members.has(entry)) return wrong;
  }
  return null;
}

/** Only drawn values supply ids. Paths are prepared with the view, under the page's shared name budget. */
export type PageMentionPath = PageNamePath | { path: PageNamePath; format: Exclude<PageNameFormat, "user"> };
export function pageMessagePaths(trees: readonly PageTree[], name: string): PageMentionPath[] {
  return messageNamePaths(pageNames(trees), name);
}
export function messageNamePaths(fields: readonly PageNameField[], name: string): PageMentionPath[] {
  return fields.flatMap(field => field.name === name && field.format !== "user" ? [{ path: field.path, format: field.format }] : []);
}

export interface PageMentionIds { users: Set<string>; roles: Set<string>; channels: Set<string> }
export interface PageMentions { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string | null> }
/** Read only the text Discord draws, never urls, custom ids or arbitrary object fields. */
export function pageMentionIds(value: unknown, paths: readonly PageMentionPath[], budget: PageNameBudget = pageNameBudget()): PageMentionIds {
  const ids: PageMentionIds = { users: new Set(), roles: new Set(), channels: new Set() };
  const idsFull = () => ids.users.size >= 50 && ids.roles.size >= 50 && ids.channels.size >= 50;
  const full = () => budget.remaining <= 0 || idsFull();
  const text = (value: unknown) => {
    if (full() || !pageNameStep(budget) || typeof value !== "string") return;
    // Scanning repeated long strings also spends steps; only a complete mention within the kept prefix is named.
    const words = value.slice(0, budget.remaining);
    budget.remaining -= words.length;
    for (const match of words.matchAll(/<(@[!&]?|#)(\d{15,21})>/g)) {
      const kind = match[1] === "#" ? "channels" : match[1] === "@&" ? "roles" : "users";
      if (ids[kind].size < 50) ids[kind].add(match[2]);
      if (idsFull()) break;
    }
  };
  const layout = (value: unknown) => {
    const pending = [{ values: [value], index: 0 }];
    while (pending.length && !full()) {
      const frame = pending[pending.length - 1]!;
      if (frame.index >= frame.values.length) { pending.pop(); continue; }
      if (!pageNameStep(budget)) break;
      const component = record(frame.values[frame.index++]);
      if (component.type === "text") text(component.content);
      if (component.type === "section") for (const words of Array.isArray(component.text) ? component.text : [component.text]) { if (full()) break; text(words); }
      if (component.type === "container" && Array.isArray(component.components)) pending.push({ values: component.components, index: 0 });
    }
  };
  const message = (value: unknown) => {
    if (!pageNameStep(budget)) return;
    text(value);
    const message = record(value);
    text(message.content);
    if (Array.isArray(message.embeds)) for (const raw of message.embeds) {
      if (full()) break;
      const embed = record(raw);
      text(embed.title); text(embed.description); text(record(embed.footer).text); text(record(embed.author).name);
      if (Array.isArray(embed.fields)) for (const field of embed.fields) { if (full()) break; text(record(field).name); text(record(field).value); }
    }
    if (Array.isArray(message.layout)) for (const child of message.layout) { if (full()) break; layout(child); }
  };
  const mention = (value: unknown, kind: "roles" | "channels", pattern: RegExp) => {
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (ids[kind].size >= 50 || !pageNameStep(budget)) break;
      if (typeof entry === "string") {
        if (entry.length > budget.remaining) { budget.remaining = 0; break; }
        budget.remaining -= entry.length;
      }
      const words = typeof entry === "number" && Number.isSafeInteger(entry) ? String(entry) : typeof entry === "string" ? entry.trim() : "";
      const match = pattern.exec(words);
      const id = match?.[1] ?? match?.[2];
      if (id) ids[kind].add(id);
    }
  };
  for (const entry of paths) {
    if (full()) break;
    const path = "path" in entry ? entry.path : entry;
    const format = "path" in entry ? entry.format : "message";
    walkPagePaths(value, path, budget, value => {
      if (format === "role") mention(value, "roles", /^(?:<@&(\d{15,21})>|(\d{15,21}))$/);
      if (format === "channel") mention(value, "channels", /^(?:<#(\d{15,21})>|(\d{15,21}))$/);
      if (format === "message") message(value);
      if (format === "markdown") text(value);
    }, full);
  }
  return ids;
}
