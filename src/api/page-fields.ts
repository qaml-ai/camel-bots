import { pageColor, pageCustomEmoji, pageEmoji, pageTime, showIfMatches } from "../shared/pages/field-values.ts";
import { isPageNode, resolvePath, type PageNode, type PagePath, type PageProp, type PageTree } from "../shared/pages/tree.ts";

export interface PagePickerField {
  /** A top-level name, or a row cell's path, such as questions[].channel. */
  name: string;
  type: "channel" | "role" | "member" | "date" | "datetime" | "duration" | "select" | "text" | "number" | "boolean" | "color" | "emoji" | "time" | "list" | "reorder";
  multiple: boolean;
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
function methodFields(trees: readonly PageTree[], method: string, found: (node: PageNode, name: string, list?: string, key?: string) => void) {
  const visit = (node: PageNode, action?: string, list?: string) => {
    if (node.t === "Form" || node.t === "Button" || node.t === "Switch") {
      const value = literal(node.p?.action);
      action = typeof value === "string" ? value : undefined;
      list = undefined;
    }
    const name = node.t === "Switch" ? literal(node.p?.name) ?? "on" : literal(node.p?.name);
    if (action === method && typeof name === "string" && ["Field", "FieldList", "Switch"].includes(node.t)) {
      found(node, list ? `${list}[].${name}` : name, list, list ? name : undefined);
      if (node.t === "FieldList") list = name;
    }
    if ((node.t === "List" || node.t === "Table") && literal(node.p?.reorder) === method) found(node, "ids");
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, action, list);
    if (node.row) visit(node.row, action, list);
  };
  for (const tree of trees) visit(tree.root);
}

/** Checked fields merged across the method's forms. The compiler keeps their types alike, by path. */
export function pagePickerFields(trees: readonly PageTree[], method: string, checked?: ReadonlySet<string>): PagePickerField[] {
  const fields = new Map<string, PagePickerField>();
  const declarations: Array<{ node: PageNode; name: string; list?: string; key?: string }> = [];
  methodFields(trees, method, (node, name, list, key) => declarations.push({ node, name, list, key }));
  const checkedIds = new Set(checked);
  for (const { node, name, list, key } of declarations) {
    const type = literal(node.p?.type);
    if (list || node.t !== "Field" || ["channel", "role", "member", "date", "datetime", "duration", "color", "emoji", "time"].includes(String(type)) || literal(node.p?.multiple) === true) checkedIds.add(fieldId(name, list, key));
  }
  for (const { node, name, list, key } of declarations) {
    const id = fieldId(name, list, key);
    const type = node.t === "FieldList" ? "list" : node.t === "Switch" ? "boolean"
      : node.t === "List" || node.t === "Table" ? "reorder" : literal(node.p?.type);
    const multiple = literal(node.p?.multiple) === true;
    if (typeof type !== "string" || !checkedIds.has(id)) continue;
    const max = literal(node.p?.max), min = literal(node.p?.min), choices = literal(node.p?.choices);
    const field: PagePickerField = { name, type: type as PagePickerField["type"], multiple,
      max: type === "reorder" ? 200 : typeof max === "number" && Number.isFinite(max) ? Math.max(1, Math.min(type === "text" && multiple ? 500 : 25, Math.floor(max))) : 25,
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
    if (before) {
      if (before.conflict || before.type !== field.type || before.multiple !== field.multiple) field.conflict = true;
      field.max = Math.max(before.max, field.max);
      if (type === "channel") field.channelTypes = before.channelTypes && field.channelTypes ? [...new Set([...before.channelTypes, ...field.channelTypes])] : undefined;
      if (type === "select") field.choices = before.choices && field.choices ? [...new Set([...before.choices, ...field.choices])] : undefined;
      if (type === "list") field.children = [...new Set([...(before.children ?? []), ...(field.children ?? [])])];
      if (type === "duration" || type === "list") {
        if (before.min === undefined || field.min === undefined) delete field.min; else field.min = Math.min(before.min, field.min);
        if (before.maxMs === undefined || field.maxMs === undefined) delete field.maxMs; else field.maxMs = Math.max(before.maxMs, field.maxMs);
      }
    }
    fields.set(id, field);
  }
  return [...fields.values()];
}

/** Version trees decide which fields are checked; pruned trees alone decide what each may hold. */
export function offeredFields(all: readonly PageTree[], visible: readonly PageTree[], method: string): PagePickerField[] {
  const fields = pagePickerFields(all, method);
  // A Switch can make a plain boolean Field on another page checked too. That Field still offers the argument.
  const offered = new Map(pagePickerFields(visible, method, new Set(fields.map(identity))).map(field => [identity(field), field]));
  return fields.map(field => field.conflict ? field : offered.get(identity(field)) ?? { ...field, offered: false });
}

/**
 * Drop a field only when there is an offering on the caller's pages and every offering hides it. No defaults, data,
 * config or browser visibility decide this. All decisions use the original args (or row), never earlier deletions.
 */
export function pageVisibleArgs(trees: readonly PageTree[], method: string, args: Record<string, unknown>): Record<string, unknown> {
  const offers = new Map<string, { list?: string; key: string; conditions: unknown[] }>();
  methodFields(trees, method, (node, name, list, key) => {
    if (node.t !== "Field" && node.t !== "Switch") return;
    const id = fieldId(name, list, key);
    const entry = offers.get(id) ?? { list, key: key ?? name, conditions: [] };
    entry.conditions.push(literal(node.p?.showIf));
    offers.set(id, entry);
  });
  const hidden = (conditions: unknown[], values: Record<string, unknown>) => conditions.every(raw => {
    const condition = record(raw);
    if (typeof condition.key !== "string" || !Object.hasOwn(condition, "equals")) return false;
    const value = Object.hasOwn(values, condition.key) ? values[condition.key] : undefined;
    return !showIfMatches(value, condition.equals);
  });
  const result = { ...args };
  for (const { list, key, conditions } of offers.values()) {
    if (!list) { if (hidden(conditions, args)) delete result[key]; continue; }
    const rows = args[list];
    if (!Array.isArray(rows)) continue;
    result[list] = rows.map((row, index) => {
      if (!row || typeof row !== "object" || Array.isArray(row) || !hidden(conditions, record(row))) return (result[list] as unknown[])[index];
      const kept = { ...record((result[list] as unknown[])[index]) };
      delete kept[key];
      return kept;
    });
  }
  return result;
}

/** Expand checked row cells to their submitted paths. List shapes must be checked before using these cells. */
export function pageFieldValues(fields: readonly PagePickerField[], args: Record<string, unknown>): Array<{ field: PagePickerField; value: unknown }> {
  return fields.flatMap(field => {
    if (!field.list) return Object.hasOwn(args, field.name) || field.type === "list" || field.type === "reorder" ? [{ field, value: args[field.name] }] : [];
    const rows = args[field.list];
    return Array.isArray(rows) ? rows.flatMap((row, index) => Object.hasOwn(record(row), field.key!)
      ? [{ field: { ...field, name: `${field.list}.${index}.${field.key}` }, value: record(row)[field.key!] }] : []) : [];
  });
}

export interface PagePickerTargets {
  channels?: readonly { id: string; kind: string }[];
  roles?: readonly { id: string }[];
  members?: ReadonlySet<string>;
  emojis?: readonly { id: string; name: string }[];
}
const realDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
export const pageEmojiId = (value: unknown): string | undefined => pageCustomEmoji(value)?.id;

/** Convert old tabs' colour text, including row cells, without changing the caller's object. */
export function pageNormalizedArgs(fields: readonly PagePickerField[], args: Record<string, unknown>): Record<string, unknown> {
  const result = { ...args };
  for (const field of fields) {
    if (field.type !== "color") continue;
    if (!field.list) {
      const color = pageColor(result[field.name]);
      if (color !== undefined) result[field.name] = color;
    } else {
      const rows = result[field.list];
      if (Array.isArray(rows)) result[field.list] = rows.map(row => {
        const color = pageColor(record(row)[field.key!]);
        return color === undefined ? row : { ...record(row), [field.key!]: color };
      });
    }
  }
  return result;
}

/** A handler used by a live Message is charged for each new name it looks up, whichever fetch invokes it. */
export function pageLiveData(trees: readonly PageTree[], name: string): boolean {
  const visit = (node: PageNode, tree: PageTree): boolean => {
    const of = node.p?.of;
    return node.t === "Message" && literal(node.p?.live) === true && !!of && "data" in of && tree.data[of.data]?.name === name
      || (node.c ?? []).some(child => isPageNode(child) && visit(child, tree)) || !!node.row && visit(node.row, tree);
  };
  return trees.some(tree => visit(tree.root, tree));
}

/** Check shape before asking Discord. Supplied lists then decide which ids belong to this server. */
export function pagePickerProblem(field: PagePickerField, value: unknown, targets: PagePickerTargets = {}): string | null {
  if (field.conflict) return PAGE_CHANGED;
  const words = field.type === "duration" ? "Enter a length of time." : field.type === "date" ? "Pick a date."
    : field.type === "datetime" ? "Pick a date and time." : field.type === "color" ? "Pick a colour."
    : field.type === "emoji" ? "Pick an emoji from the list." : field.type === "time" ? "Pick a time."
    : field.type === "boolean" ? "Choose on or off." : field.type === "number" ? "Enter a number."
    : field.type === "text" ? (field.multiple ? "Enter words of 1 to 100 characters each." : "Enter text.")
    : field.type === "list" ? "Enter a list of rows using this form's fields." : field.type === "reorder" ? "Send up to 200 different row ids." : "Pick from the list.";
  if ((field.type === "list" && value === undefined) || (field.type === "text" && field.multiple && typeof value === "string")) return PAGE_CHANGED;
  if (field.offered === false) return words;
  if (field.type === "list") return Array.isArray(value) && value.length <= field.max && value.length >= (field.min ?? 0)
    && value.every(row => row !== null && typeof row === "object" && !Array.isArray(row) && Object.keys(row).every(key => field.children?.includes(key))) ? null : words;
  if (field.type === "reorder") return Array.isArray(value) && value.length <= 200 && new Set(value).size === value.length
    && value.every(id => typeof id === "string" || typeof id === "number" && Number.isFinite(id)) ? null : words;
  if (field.type === "boolean") return typeof value === "boolean" ? null : words;
  if (field.type === "number") return typeof value === "number" && Number.isFinite(value) ? null : words;
  if (field.type === "text" && !field.multiple) return typeof value === "string" ? null : words;
  if (field.type === "color") return pageColor(value) !== undefined ? null : words;
  if (field.type === "time") return pageTime(value) ? null : words;
  if (field.type === "emoji") {
    const custom = pageCustomEmoji(value);
    if (custom) return !targets.emojis || targets.emojis.some(emoji => emoji.id === custom.id && emoji.name === custom.name) ? null : words;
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
    if (field.type === "channel" && targets.channels && !targets.channels.some(channel => channel.id === entry && (!field.channelTypes || field.channelTypes.includes(channel.kind)))) return wrong;
    if (field.type === "role" && targets.roles && !targets.roles.some(role => role.id === entry)) return wrong;
    if (field.type === "member" && targets.members && !targets.members.has(entry)) return wrong;
  }
  return null;
}

/** Message paths keep their old array shape; formatted text only reads strings, never message object fields. */
export type PageMentionPath = PagePath | { path: PagePath; format: "markdown" | "role" };

/** Only values drawn as messages, markdown or roles supply ids. Window rows are read from their opening lists. */
export function pageMessagePaths(trees: readonly PageTree[], name: string): PageMentionPath[] {
  const paths: PageMentionPath[] = [];
  for (const tree of trees) {
    const windows = new Map<string, PageNode>();
    const openings: Array<{ id: string; row: PagePath; seen: ReadonlySet<string> }> = [];
    const visit = (node: PageNode, row?: PagePath, seen: ReadonlySet<string> = new Set()) => {
      const path = (value?: PageProp): PagePath | undefined => {
        if (!value) return;
        if ("data" in value && tree.data[value.data]?.name === name) return value.path;
        if ("row" in value && row) return [...row, "*", ...value.row];
      };
      const of = path(node.p?.of), format = literal(node.p?.format);
      if (node.t === "Message" && of) paths.push(of);
      if (node.t === "Text" && (format === "markdown" || format === "role")) {
        for (const child of node.c ?? []) if (!isPageNode(child)) {
          const found = path(child);
          if (found) paths.push({ path: found, format });
        }
      }
      const columns = literal(node.p?.columns);
      if (node.t === "Table" && of && Array.isArray(columns)) for (const column of columns) {
        const col = record(column);
        if (typeof col.key === "string" && (col.format === "markdown" || col.format === "role")) paths.push({ path: [...of, "*", ...col.key.split(".").map(key => /^\d+$/.test(key) ? Number(key) : key)], format: col.format });
      }
      const opens = literal(node.p?.opens);
      if ((node.t === "List" || node.t === "Table") && of && typeof opens === "string" && !seen.has(opens)) openings.push({ id: opens, row: of, seen });
      if (node.t === "Window") {
        const id = literal(node.p?.id);
        if (typeof id === "string") windows.set(id, node);
      }
      for (const child of node.c ?? []) if (isPageNode(child)) visit(child, row, seen);
      // Direct Window data reads work even if its opener belongs to another fetch.
      if (node.row) visit(node.row, node.t === "List" || node.t === "Table" ? of : undefined, seen);
    };
    visit(tree.root);
    for (const opening of openings) {
      const window = windows.get(opening.id);
      if (window?.row) visit(window.row, opening.row, new Set([...opening.seen, opening.id]));
    }
  }
  return paths;
}

export interface PageMentionIds { users: Set<string>; roles: Set<string>; channels: Set<string> }
export interface PageMentions { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string | null> }
/** Read only the text Discord draws, never urls, custom ids or arbitrary object fields. */
export function pageMentionIds(value: unknown, paths: readonly PageMentionPath[]): PageMentionIds {
  const ids: PageMentionIds = { users: new Set(), roles: new Set(), channels: new Set() };
  const text = (value: unknown) => {
    if (typeof value !== "string") return;
    for (const match of value.matchAll(/<(@[!&]?|#)(\d{15,21})>/g)) {
      const kind = match[1] === "#" ? "channels" : match[1] === "@&" ? "roles" : "users";
      if (ids[kind].size < 50) ids[kind].add(match[2]);
    }
  };
  const layout = (value: unknown) => {
    const component = record(value);
    if (component.type === "text") text(component.content);
    if (component.type === "section") for (const words of Array.isArray(component.text) ? component.text : [component.text]) text(words);
    if (component.type === "container" && Array.isArray(component.components)) component.components.forEach(layout);
  };
  const message = (value: unknown) => {
    text(value);
    const message = record(value);
    text(message.content);
    if (Array.isArray(message.embeds)) for (const raw of message.embeds) {
      const embed = record(raw);
      text(embed.title); text(embed.description); text(record(embed.footer).text); text(record(embed.author).name);
      if (Array.isArray(embed.fields)) for (const field of embed.fields) { text(record(field).name); text(record(field).value); }
    }
    if (Array.isArray(message.layout)) message.layout.forEach(layout);
  };
  const read = (value: unknown, path: PagePath, format?: "markdown" | "role"): void => {
    if (!path.length) {
      if (format === "role") {
        for (const entry of Array.isArray(value) ? value : [value]) {
          if (ids.roles.size >= 50) break;
          const value = typeof entry === "number" && Number.isSafeInteger(entry) ? String(entry) : typeof entry === "string" ? entry.trim() : "";
          const match = /^(?:<@&(\d{15,21})>|(\d{15,21}))$/.exec(value);
          const id = match?.[1] ?? match?.[2];
          if (id) ids.roles.add(id);
        }
      }
      else if (format === "markdown") text(value);
      else message(value);
      return;
    }
    const [key, ...rest] = path;
    if (key === "*" && Array.isArray(value)) value.forEach(entry => read(entry, rest, format));
    else read(resolvePath(value, [key]), rest, format);
  };
  for (const path of paths) {
    if ("path" in path) read(value, path.path, path.format);
    else read(value, path);
  }
  return ids;
}
