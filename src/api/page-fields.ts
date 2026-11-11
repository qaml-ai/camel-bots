import { isPageNode, resolvePath, type PageNode, type PagePath, type PageProp, type PageTree } from "../shared/pages/tree.ts";

export interface PagePickerField {
  name: string;
  type: "channel" | "role" | "member" | "date" | "datetime" | "duration" | "select";
  multiple: boolean;
  max: number;
  channelTypes?: string[];
  /** select only: its choices' values, text or numbers as the page sends them. */
  choices?: Array<string | number>;
  /** duration only: the Field's limits in whole milliseconds. */
  min?: number;
  maxMs?: number;
  /**
   * false: the method takes this field (it is in the version's trees), but none of the Forms or Buttons this caller can
   * see offers it (`offeredFields`), so it takes nothing from them.
   */
  offered?: false;
}
const literal = (prop?: PageProp) => prop && "lit" in prop ? prop.lit : undefined;
const strings = (value: unknown): string[] | undefined => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
export const serverPicker = (field: PagePickerField) => ["channel", "role", "member"].includes(field.type);

/**
 * A method's checked fields in `trees`, each merged across the Forms and Buttons for it: what any of them would take.
 * Read the full build to know which arguments are checked (a hidden page or window still declares them), and the
 * caller's pruned pages for what they may send (`offeredFields`).
 */
export function pagePickerFields(trees: readonly PageTree[], method: string): PagePickerField[] {
  const fields = new Map<string, PagePickerField>();
  const visit = (node: PageNode, action?: string) => {
    if (node.t === "Form" || node.t === "Button") {
      const value = literal(node.p?.action);
      action = typeof value === "string" ? value : undefined;
    }
    const type = literal(node.p?.type), name = literal(node.p?.name), multiple = literal(node.p?.multiple) === true;
    if (node.t === "Field" && action === method && typeof name === "string" && typeof type === "string"
      && (["channel", "role", "member", "date", "datetime", "duration"].includes(type) || type === "select" && multiple)) {
      const max = literal(node.p?.max), choices = literal(node.p?.choices);
      const field: PagePickerField = { name, type: type as PagePickerField["type"], multiple,
        max: typeof max === "number" && Number.isFinite(max) ? Math.max(1, Math.min(25, Math.floor(max))) : 25,
        ...(type === "duration" ? { ...(typeof literal(node.p?.min) === "number" ? { min: literal(node.p?.min) as number } : {}), ...(typeof max === "number" ? { maxMs: max } : {}) } : {}),
        ...(type === "channel" ? { channelTypes: strings(literal(node.p?.channelTypes)) } : {}),
        ...(type === "select" ? { choices: Array.isArray(choices) ? choices.flatMap(choice => choice && typeof choice === "object" && !Array.isArray(choice) && (typeof choice.value === "string" || typeof choice.value === "number") ? [choice.value] : []) : [] } : {}),
      };
      const before = fields.get(name);
      // The compiler keeps type and multiple alike. Accept a choice offered by any form for this method.
      if (before) {
        field.max = Math.max(before.max, field.max);
        if (field.type === "channel") field.channelTypes = before.channelTypes && field.channelTypes ? [...new Set([...before.channelTypes, ...field.channelTypes])] : undefined;
        if (field.type === "select") field.choices = [...new Set([...(before.choices ?? []), ...(field.choices ?? [])])];
        // The widest range: a bound only when every form has one.
        if (field.type === "duration") {
          if (before.min === undefined || field.min === undefined) delete field.min; else field.min = Math.min(before.min, field.min);
          if (before.maxMs === undefined || field.maxMs === undefined) delete field.maxMs; else field.maxMs = Math.max(before.maxMs, field.maxMs);
        }
      }
      fields.set(name, field);
    }
    for (const child of node.c ?? []) if (isPageNode(child)) visit(child, action);
    if (node.row) visit(node.row, action);
  };
  for (const tree of trees) visit(tree.root);
  return [...fields.values()];
}

/**
 * A call's checked fields as this caller may fill them: which arguments are checked comes from the version's full trees
 * (`all`), what each takes only from the Forms and Buttons on the caller's own pages (`visible`, pruned for their rights),
 * so a choice, a channel kind or a range only an admin's form offers is not a member's to send.
 */
export function offeredFields(all: readonly PageTree[], visible: readonly PageTree[], method: string): PagePickerField[] {
  const offered = new Map(pagePickerFields(visible, method).map(field => [field.name, field]));
  return pagePickerFields(all, method).map(field => offered.get(field.name) ?? { ...field, offered: false });
}

export interface PagePickerTargets {
  channels?: readonly { id: string; kind: string }[];
  roles?: readonly { id: string }[];
  members?: ReadonlySet<string>;
}
const realDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

/** Check shape before asking Discord. Supplied lists then decide which ids belong to this server. */
export function pagePickerProblem(field: PagePickerField, value: unknown, targets: PagePickerTargets = {}): string | null {
  if (field.offered === false) return field.type === "duration" ? "Enter a length of time." : field.type === "date" ? "Pick a date."
    : field.type === "datetime" ? "Pick a date and time." : "Pick from the list.";
  if (field.type === "duration") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    && (field.min === undefined || value >= field.min) && (field.maxMs === undefined || value <= field.maxMs) ? null : "Enter a length of time.";
  if (field.type === "date") return typeof value === "string" && realDate(value) ? null : "Pick a date.";
  if (field.type === "datetime") return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/.test(value)
    && realDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value)) ? null : "Pick a date and time.";
  const wrong = field.type === "channel" ? "That channel isn't in this server. Pick another."
    : field.type === "role" ? "That role isn't in this server. Pick another."
    : field.type === "member" ? "That person isn't in this server. Pick another." : "Pick from the list.";
  if (field.multiple) {
    if (!Array.isArray(value) || value.length > field.max) return `Pick up to ${field.max}.`;
    if (new Set(value).size !== value.length) return "Pick each only once.";
  }
  for (const entry of field.multiple ? value as unknown[] : [value]) {
    // A choice's own value, of its own type: 1 is not "1".
    if (field.type === "select") { if (!(field.choices as unknown[] | undefined)?.includes(entry)) return wrong; continue; }
    if (typeof entry !== "string" || serverPicker(field) && !/^\d{15,21}$/.test(entry)) return wrong;
    if (field.type === "channel" && targets.channels && !targets.channels.some(channel => channel.id === entry && (!field.channelTypes || field.channelTypes.includes(channel.kind)))) return wrong;
    if (field.type === "role" && targets.roles && !targets.roles.some(role => role.id === entry)) return wrong;
    if (field.type === "member" && targets.members && !targets.members.has(entry)) return wrong;
  }
  return null;
}

/** Only fetch paths a Message draws may supply mention ids. Window rows belong to their opening list, not a fetch. */
export function pageMessagePaths(trees: readonly PageTree[], name: string): PagePath[] {
  const paths: PagePath[] = [];
  for (const tree of trees) {
    const visit = (node: PageNode, row?: PagePath) => {
      const path = (value?: PageProp): PagePath | undefined => {
        if (!value) return;
        if ("data" in value && tree.data[value.data]?.name === name) return value.path;
        if ("row" in value && row) return [...row, "*", ...value.row];
      };
      const of = path(node.p?.of);
      if (String(node.t) === "Message" && of) paths.push(of);
      for (const child of node.c ?? []) if (isPageNode(child)) visit(child, row);
      if (node.row) visit(node.row, node.t === "List" || node.t === "Table" ? of : undefined);
    };
    visit(tree.root);
  }
  return paths;
}

export interface PageMentionIds { users: Set<string>; roles: Set<string>; channels: Set<string> }
export interface PageMentions { users?: Record<string, string>; roles?: Record<string, { name: string; color: number }>; channels?: Record<string, string | null> }
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Read only the text Discord draws, never urls, custom ids or arbitrary object fields. */
export function pageMentionIds(value: unknown, paths: readonly PagePath[]): PageMentionIds {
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
  const read = (value: unknown, path: PagePath): void => {
    if (!path.length) { message(value); return; }
    const [key, ...rest] = path;
    if (key === "*" && Array.isArray(value)) value.forEach(entry => read(entry, rest));
    else read(resolvePath(value, [key]), rest);
  };
  for (const path of paths) read(value, path);
  return ids;
}
