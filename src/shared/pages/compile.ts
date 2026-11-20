/**
 * The pages compiler (docs/design/pages.md §2): `ui/<id>.tsx` in, a page's JSON tree out, never executing the file.
 * It walks the TypeScript syntax tree, accepts only `@camel/ui`'s components with their declared props and the binding
 * grammar (`config.KEY`, `bot.data(...)` and its fields, the row inside a List's or Table's template, `bot.method`),
 * and rejects the rest with a problem that says what to do instead. Pure: no I/O, no typechecking, no bot code run.
 *
 * The tree's value union is the doc's; additions it needs are noted where they are:
 * - a Button's or a Form's `action` is a method's name as `{lit: name}`, with `tree.methods` the list a viewer may call
 *   (the doc's value union has no method case, and a page has no other use for the name);
 * - an `args` prop is `{args: {key: value}}`, because an argument can be the row (`args={{ id: t.id }}`), which a plain
 *   literal can't hold;
 * - a fetch's arg can be `{row: path}`, inside a Window only: a field of the row that was pressed. Such a fetch is that
 *   Window's own, and a tab from before kit 2 never runs it, because it never draws the Window.
 *
 * It skips a refused element and continues with its siblings, reporting independent problems together.
 * `sourceHash` is a local FNV-1a hash of the page's source (no `node:crypto` in `src/shared`), enough to tell
 * one version of a page from another.
 */
import ts from "typescript";
import { PAGE_EACH, PAGE_NAME_LIMIT, pageNameFields } from "./name-paths.ts";
import { pageEmoji, pageTime } from "./field-values.ts";
import { canonicalTimeZone, CONFIG_CHANNEL_KINDS } from "../bot-config.ts";
import { DEFAULT_INPUT, jsonValueProblem, type JsonSchema } from "../bot-ui.ts";
import {
  PAGE_ICONS, PAGE_LIMITS, PAGE_TREE_VERSION, isPageNode, formActions, formPreviewArgs, livePartFetches, type PageAccess, type PageDataFetch, type PageFormat, type PageLiteral, type PageNode,
  type PagePath, type PageProp, type PageRefresh, type PageTree, type PageValue,
} from "./tree.ts";

/** `ui/<id>.tsx`: the id names the page, `index` the default one. */
export const PAGE_ID = /^ui\/([a-z][a-z0-9-]{0,31})\.tsx$/;

/** A page's id from its path, or null when the path isn't a page's. */
export function pageIdOf(path: string): string | null {
  return PAGE_ID.exec(path)?.[1] ?? null;
}

/** `manifest.config` and the described `ui` export, as `bot.ts` declares them (the described export is P2's). */
export type PageSchema = Record<string, unknown>;
export interface PageDataItem { access?: PageAccess; input?: PageSchema; output?: PageSchema }
export interface PageMethodItem { access?: PageAccess; input?: PageSchema; output?: PageSchema }
export interface PageContext {
  /** `manifest.config`'s keys: what `config.KEY` may name. */
  config?: readonly string[];
  /** Setting types, when the manifest is available, for time zones. */
  configTypes?: Readonly<Record<string, string>>;
  /** `ui.data`: what `bot.data` may name, and the fields its `output` declares. */
  data?: Readonly<Record<string, PageDataItem>>;
  /** `ui.methods`: what `bot.method` may name. */
  methods?: Readonly<Record<string, PageMethodItem>>;
}

/** A problem in a page: where (1-based line and column) and what to do instead. */
export interface PageProblem {
  path: string; line: number; column: number; message: string;
  /** Stable categories for refusal counts. Never source, values or paths. */
  code: string;
  part: string;
  prop?: string;
}
/** Something to check in a preview or in a handler; does not stop compilation. */
export type PageWarning = PageProblem;

export type PageCompileResult =
  | { ok: true; tree: PageTree; warnings: PageWarning[]; shownUsers: PageDataPath[]; sentValues: PageSentPath[]; openerSends: PageOpenerSends[]; methodFields: PageMethodField[]; methodArgs: PageMethodArg[]; methodCallers: PageMethodCaller[] }
  | { ok: false; problems: PageProblem[]; warnings: PageWarning[] };

/** At most this many problems in one check, then the `more_problems` line. Across pages (`compilePages`) too. */
export const MAX_PAGE_PROBLEMS = 20;
/**
 * Refusals one check may make, repeats of a reported problem included. Past it the check stops with the
 * `more_problems` line, so no page can make one problem cost work without end.
 */
export const PAGE_REFUSAL_BUDGET = 200;
export const MORE_PROBLEMS = "There are more problems. Fix these first.";

/** A method's field declaration, with its source for checks across all of the bot's pages. Not stored in the tree. */
export interface PageMethodField {
  method: string;
  name: string;
  type: string;
  multiple: boolean;
  /** Switches and FieldList paths must agree even with ordinary Fields. */
  checked?: boolean;
  hides?: boolean;
  part?: "Field" | "FieldList" | "Switch" | "List" | "Table";
  source: { path: string; line: number; column: number };
}

/** Every way to call a method, including callers with no Fields or args. Not stored in the tree. */
export interface PageMethodCaller {
  method: string;
  part: string;
  lists: string[];
  reorder: boolean;
  source: { path: string; line: number; column: number };
}

/** A name a Form's or Button's `args` sends to a method: the server must never check it as one of that method's Fields. */
export interface PageMethodArg {
  overwritten?: boolean;
  method: string;
  name: string;
  /** Form or Button. */
  part: string;
  source: { path: string; line: number; column: number };
}

/** An absolute path under a data name. `*` is each row, as in the server's user-name rewrite. */
export interface PageDataPath { name: string; path: PagePath }
/** A value a handler will receive, with the source of the send (never part of the stored tree). */
export interface PageSentPath extends PageDataPath {
  value: string;
  source: { path: string; line: number; column: number; start: number };
}

/** The compiler's walk of fields displayed as user names; guarded against page-users.ts's walk by fixture tests. */
export function shownPageUserPaths(tree: PageTree): PageDataPath[] {
  return pageNameFields(tree).flatMap(field => field.format === "user" && field.name ? [{ name: field.name,
    path: field.path.map(part => part === PAGE_EACH ? "*" : part),
  }] : []);
}

/** A field shown with format="user", and its file when that is another page (the refusal names it). */
export interface PageShownPath extends PageDataPath { file?: string }
/** A Window's send of its row (`row.user_id` in a Button's args or in a fetch's), with where it is written. */
export interface PageRowSent { path: PagePath; value: string; source: PageSentPath["source"] }
/** A list that opens a Window, by the rows it reads (once per Window and rows), with what that Window sends of its row. */
export interface PageOpenerSends extends PageDataPath { sent: readonly PageRowSent[] }
/** What a page sends: its own values, and each Window's sends for the rows of every list that opens it. */
export interface PageSends { sentValues: readonly PageSentPath[]; openerSends: readonly PageOpenerSends[] }

/** Shown paths of one data name as a trie. `first` is the first shown path through the node, for the refusal's file. */
interface ShownNode { readonly kids: Map<string | number, ShownNode>; readonly indexed: ShownNode[]; readonly first: number }

/** The nodes a path reaches. A key meets itself, an explicit index meets an each-row `*`, and `*` meets any index. */
function reach(from: readonly ShownNode[], path: PagePath): ShownNode[] {
  let nodes = from;
  for (const key of path) {
    const next = new Set<ShownNode>();
    for (const node of nodes) {
      const same = node.kids.get(key);
      if (same) next.add(same);
      if (typeof key === "number") {
        const each = node.kids.get("*");
        if (each) next.add(each);
      } else if (key === "*") for (const indexed of node.indexed) next.add(indexed);
    }
    if (!next.size) return [];
    nodes = [...next];
  }
  return [...nodes];
}

/**
 * One refusal per place that sends a field shown with format="user" on this or another page: the page gets "@name"
 * there, not the id. A Window's sends are checked against the rows of each list that opens it without listing every
 * pair, so the work follows the sizes of the page's lists, not their product.
 */
export function checkPageUserPaths(shown: readonly PageShownPath[], sends: PageSends, fail: (sent: PageSentPath, message: string) => void): void {
  if (!shown.length) return;
  const roots = new Map<string, ShownNode>();
  shown.forEach((user, first) => {
    let node: ShownNode = roots.get(user.name) ?? { kids: new Map(), indexed: [], first };
    roots.set(user.name, node);
    for (const key of user.path) {
      let next: ShownNode | undefined = node.kids.get(key);
      if (!next) {
        next = { kids: new Map(), indexed: [], first };
        node.kids.set(key, next);
        if (typeof key === "number") node.indexed.push(next);
      }
      node = next;
    }
  });
  // A place is refused once: the later sends written there are not checked.
  const refused = new Set<number>();
  const refuse = (sent: PageSentPath, reached: readonly ShownNode[]) => {
    refused.add(sent.source.start);
    let first = reached[0]!.first;
    for (const node of reached) first = Math.min(first, node.first);
    const file = shown[first]!.file;
    fail(sent, `${sent.value} is shown with format="user"${file ? ` on ${file}` : ""}, so the page gets "@name" in it, not the id, and this would send the name. Return the name in its own field and show that, or show the person with <Person name={row.name} avatar={row.avatar} />.`);
  };
  for (const sent of sends.sentValues) {
    const root = roots.get(sent.name);
    if (!root || refused.has(sent.source.start)) continue;
    const reached = reach([root], sent.path);
    if (reached.length) refuse(sent, reached);
  }
  // Each Window's sends are walked once from each part of the trie its openers' rows reach. A send that a part
  // reached before already refuses its place, so only the new parts are walked.
  const walked = new Map<readonly PageRowSent[], Set<ShownNode>>();
  for (const opener of sends.openerSends) {
    const root = roots.get(opener.name);
    if (!root) continue;
    let seen = walked.get(opener.sent);
    if (!seen) walked.set(opener.sent, seen = new Set());
    const fresh = reach([root], [...opener.path, "*"]).filter(node => !seen.has(node));
    if (!fresh.length) continue;
    for (const node of fresh) seen.add(node);
    for (const sent of opener.sent) {
      if (refused.has(sent.source.start)) continue;
      const reached = reach(fresh, sent.path);
      if (reached.length) refuse({ name: opener.name, path: [...opener.path, "*", ...sent.path], value: sent.value, source: sent.source }, reached);
    }
  }
}

const COMPONENTS = ["Page", "Section", "Text", "Stat", "Table", "List", "Chart", "Form", "Field", "Button", "Tabs", "Tab",
  "Image", "Settings", "Person", "Tag", "DiscordLink", "Window", "Progress", "Message", "Modal", "FieldList", "Switch", "Submit"] as const;
const PART_SUGGESTIONS: Readonly<Record<string, string>> = {
  ProgressBar: 'Write <Progress value={bot.data("stats").points} max={100} />.',
  Meter: 'Write <Progress value={bot.data("stats").points} max={100} />.',
  Accordion: 'Write <Section title="Rules" fold><Text>Rules go here.</Text></Section>.',
  Collapsible: 'Write <Section title="Rules" fold><Text>Rules go here.</Text></Section>.',
  Details: 'Write <Section title="Rules" fold><Text>Rules go here.</Text></Section>.',
  Embed: 'Write <Message of={bot.data("welcome")} />.',
  MessagePreview: 'Write <Message of={bot.data("welcome")} />.',
  Badge: 'Write <Tag text="Ready" tone="success" />.',
  Icon: 'Write icon="users" on a Stat, Progress or Section with a title. For example, <Stat label="Members" value={10} icon="users" />.',
  PieChart: 'Write <Chart of={bot.data("entries")} kind="donut" x="name" y="count" />.',
  Select: 'Write <Field name="choice" label="Choice" type="select" choices={[{ label: "First", value: "first" }]} /> inside a Form or Button.',
  Input: 'Write <Field name="name" label="Name" type="text" /> inside a Form or Button.',
  Grid: 'Write <Section columns={2}> instead. Put the cards inside the Section.',
  Card: 'Write <Section title="Details"> instead. For many cards, write <List of={bot.data("items")} columns={3}>{(row) => <Text>{row.name}</Text>}</List>.',
  ...Object.fromEntries(["Alert", "Callout", "Notice"].map(name => [name, 'Write <Section tone="warning" title="Check this"><Text>Details</Text></Section> instead.'])),
  ...Object.fromEntries(["Countdown", "Timer"].map(name => [name, 'Write <Text format="relative">{row.ends_at}</Text> instead.'])),
  Timeline: 'Write a List whose rows start with <Person time> instead. For example, write <List of={bot.data("events")}>{(row) => <Section><Person name={row.name} time={row.at} /><Text>{row.text}</Text></Section>}</List>.',
  Avatar: 'Write <Person name={row.name} avatar={row.avatar} /> instead.',
  ...Object.fromEntries(["Divider", "Separator", "Hr"].map(name => [name, 'Start a new Section instead. Write <Section title="More"><Text>Details</Text></Section>.'])),
  ...Object.fromEntries(["Toggle", "Checkbox"].map(name => [name, 'Write <Switch label="Enabled" value={config.enabled} action={bot.method("setEnabled")} /> instead.'])),
  Repeater: 'Write <FieldList name="questions" label="Questions"><Field name="label" label="Question" type="text" /></FieldList> inside a Form.',
  ...Object.fromEntries(["ColorPicker", "EmojiPicker", "TimePicker"].map((name, index) => [name, `Write <Field name="value" label="Value" type="${["color", "emoji", "time"][index]}" /> inside a Form.`])),
  Code: 'Write <Text>Words to copy</Text> instead.',
  ...Object.fromEntries(["Heading", "Title", "H1", "H2", "H3", "H4", "H5", "H6"].map(name => [name, 'Write <Section title="Details"><Text>Details go here.</Text></Section> instead.'])),
  ...Object.fromEntries(["Link", "A"].map(name => [name, 'A page can\'t hold web addresses. Write <DiscordLink channel={row.channel_id} label="Open" /> instead.'])),
};
type Component = (typeof COMPONENTS)[number];
const isComponent = (name: string): name is Component => (COMPONENTS as readonly string[]).includes(name);

interface Refusal { code: string; message: string }
const refusal = (code: string, message: string): Refusal => ({ code, message });
type Check = (value: PageLiteral) => Refusal | null;
interface PropRule {
  /** `bare` is a prop written with no value (`<Text quote>`): it is `{ lit: true }` in the tree. */
  form: "value" | "data" | "method" | "literal" | "args" | "bare";
  required?: boolean;
  /** What to say when a required prop is left out, when the part has better words than "<X> needs prop=…". */
  needs?: string;
  /** Checks a literal. On a `value` it runs only when the value is fixed words or a fixed number. */
  check?: Check;
  /** The first kit that knows this prop. An older tab ignores it. */
  kit?: 2 | 3 | 4 | 5;
  /** A `bare` prop as it is written, for the message when it is given a value: `<Text quote>`. */
  write?: string;
  /** A `value` that must come from data, config or the row: what to say when it is fixed words. */
  notFixed?: string;
  /** A `literal` that is fixed words: what to say when it is written as a value from data or the row. */
  fixed?: string;
}
/**
 * What a component's children are: components, Text's text and values, a Form's Fields, a Tabs' Tabs, a template,
 * a Button's window (what it asks before it acts), or a Window's one template for the row that was pressed (`row`).
 */
type Children = "content" | "text" | "fields" | "tabs" | "none" | "list" | "table" | "window" | "row";

const ACCESSES = ["owner", "guildAdmin", "member"] as const;
const REFRESHES = ["live", "off"] as const;
const FORMATS: readonly PageFormat[] = ["number", "percent", "date", "datetime", "relative", "duration", "user"];
const TEXT_FORMATS: readonly PageFormat[] = [...FORMATS, "markdown", "role", "channel"];
const TONES = ["default", "muted", "success", "warning", "danger"] as const;
const SIZES = ["sm", "md", "lg"] as const;
const ALIGNS = ["start", "end"] as const;
const FIELD_TYPES = ["text", "number", "boolean", "select", "channel", "role", "member", "date", "datetime", "duration", "color", "emoji", "time", "picture"] as const;
const CHART_KINDS = ["line", "bar", "donut"] as const;
const BUTTON_TONES = ["default", "danger"] as const;

const list = (values: readonly string[]) => values.map(value => JSON.stringify(value)).join(", ");
const show = (value: unknown) => JSON.stringify(value) ?? String(value);

const oneOf = (what: string, values: readonly string[]): Check => value =>
  typeof value === "string" && (values as readonly string[]).includes(value) ? null : refusal(what === "type" ? "field_type" : what === "kind" ? "chart_kind" : what === "icon" ? "icon_name" : `${what}_value`, `${what} is one of ${list(values)}, not ${show(value)}. Write ${what}="${values[0]}".`);
const textOf = (what: string): Check => value => typeof value === "string" ? null : refusal("prop_text", `${what} is text, in quotes, not ${show(value)}. Write it in quotes, like "Name".`);
const numberOf = (what: string, min?: number, max?: number): Check => value => {
  if (typeof value !== "number" || !Number.isFinite(value)) return refusal("prop_number", `${what} is a number, not ${show(value)}. Write a number in braces, like {10}.`);
  if (min !== undefined && value < min) return refusal("prop_min", `${what} is ${min} or more, not ${show(value)}. Write it in braces, like {${min}}.`);
  if (max !== undefined && value > max) return refusal("prop_max", `${what} is ${max} or less, not ${show(value)}. Write it in braces, like {${max}}.`);
  return null;
};
const integerOf = (what: string, min: number, max: number): Check => value =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? null : refusal("prop_integer", `${what} is a whole number from ${min} to ${max}, not ${show(value)}. Write it in braces, like {${min}}.`);
/** A page's place among the bot's pages: low first. Written as a number, so `order="10"` is refused. */
const ORDER: Check = value =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999 ? null : refusal("page_order", `order is a whole number from 0 to 999, written as order={10}, not ${show(value)}.`);
const ACTIVITY: Check = value =>
  value === true ? null : refusal("page_activity", `activity is written alone, <Page activity>, to open this page first in Discord. Take it out of the Page to leave it off, not ${show(value)}.`);

const UNIT_WORDS = 'unit is fixed words, 1 to 16 characters. Write unit="coins".';
const UNIT: Check = value => typeof value === "string" && value.trim().length > 0 && value.length <= 16
  ? null : refusal("unit_words", UNIT_WORDS);
const UNIT_FORMATS: readonly PageLiteral[] = ["duration", "date", "datetime", "relative", "user", "markdown", "role", "channel"];
const LIST_COLUMNS = 'A List has 2 or 3 columns. Write columns={2}, or leave columns out for one column.';

/** A column's kit 2 keys. Each names another field of the row; beside each, an example of one for the messages. */
const COLUMN_FIELDS = { avatar: "avatar", tag: "tone", channel: "channel_id", message: "message_id", progress: "goal" } as const;
const COLUMN_KINDS = ["avatar", "tag", "channel", "progress"] as const;
const COLUMN_SHAPE = "{ key, label, format?, align?, avatar?, tag?, channel?, message?, progress?, unit? }";
const isFieldName = (value: PageLiteral | undefined): value is string => typeof value === "string" && !!value && value.split(".").every(part => part);

const COLUMNS: Check = value => {
  if (!Array.isArray(value) || !value.length) return refusal("columns_list", "columns is a list like [{ key: \"points\", label: \"Points\" }].");
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return refusal("column_shape", `each column is ${COLUMN_SHAPE}. Write columns={[{ key: "points", label: "Points" }]}.`);
    const extra = Object.keys(entry).find(key => !["key", "label", "format", "align", "unit"].includes(key) && !Object.hasOwn(COLUMN_FIELDS, key));
    if (extra === "width" || extra === "truncate") return refusal("column_prop", `The table sizes itself. Leave ${extra} out. Write columns={[{ key: "points", label: "Points" }]}.`);
    if (extra === "currency") return refusal("column_prop", 'Write unit instead of currency. For example, write columns={[{ key: "coins", label: "Balance", unit: "coins" }]}.');
    if (extra) return refusal("column_prop", `a column is ${COLUMN_SHAPE}, not "${extra}". Write columns={[{ key: "points", label: "Points" }]}.`);
    const column = entry as Record<string, PageLiteral>;
    if (column.unit !== undefined) {
      const problem = UNIT(column.unit);
      if (problem) return problem;
      if (["avatar", "tag", "channel", "message"].some(kind => column[kind] !== undefined)) return refusal("column_unit", 'A column with avatar, tag, channel or message has no unit. Put the number in another column. Write { key: "points", label: "Points", unit: "XP" }.');
      if (UNIT_FORMATS.includes(column.format)) return refusal("unit_format", 'unit goes with a number. Leave format out, or write { key: "points", label: "Points", format: "number", unit: "XP" }.');
    }
    if (typeof column.key !== "string" || !column.key) return refusal("column_key", "a column's key is a field's name, in quotes. Write { key: \"points\", label: \"Points\" }.");
    if (!column.key.split(".").every(part => part && part !== "*")) return refusal("column_key", "a column's key is a field's name, like \"points\" or \"user.id\".");
    if (typeof column.label !== "string") return refusal("column_label", "a column's label is text, in quotes. Write { key: \"points\", label: \"Points\" }.");
    for (const [name, example] of Object.entries(COLUMN_FIELDS)) {
      if (column[name] !== undefined && !isFieldName(column[name])) return refusal("column_field", `a column's ${name} is a field's name, in quotes, like "${example}", not ${show(column[name])}.`);
    }
    if (COLUMN_KINDS.filter(kind => column[kind] !== undefined).length > 1) return refusal("column_kind", "A column draws one of avatar, tag, channel or progress. Make a second column. Write { key: \"points\", label: \"Progress\", progress: \"goal\" }.");
    if (column.format !== undefined && COLUMN_KINDS.some(kind => column[kind] !== undefined)) return refusal("column_format", "a column with avatar, tag, channel or progress has no format. Take format out. Write { key: \"points\", label: \"Progress\", progress: \"goal\" }.");
    if (column.message !== undefined && column.channel === undefined) return refusal("column_message", "a column's message needs its channel. Write { key: \"name\", label: \"Message\", channel: \"channel_id\", message: \"message_id\" }.");
    if (column.format !== undefined && (typeof column.format !== "string" || !(TEXT_FORMATS as readonly string[]).includes(column.format))) {
      return refusal("column_format_value", `a column's format is one of ${list(TEXT_FORMATS)}, not ${show(column.format)}. Write { key: "points", label: "Points", format: "number" }.`);
    }
    if (column.align !== undefined && (typeof column.align !== "string" || !(ALIGNS as readonly string[]).includes(column.align))) {
      return refusal("column_align", `a column's align is one of ${list(ALIGNS)}, not ${show(column.align)}. Write { key: "points", label: "Points", align: "end" }.`);
    }
  }
  // Only kit 3's progress columns are counted: a Table without them has no new limit.
  const bars = value.filter(entry => (entry as Record<string, PageLiteral>).progress !== undefined).length;
  if (bars > PAGE_LIMITS.progressColumns) {
    return refusal("progress_columns", `a Table has ${PAGE_LIMITS.progressColumns} progress columns at most, not ${bars}. Show the others as numbers, like { key: "wins", label: "Wins", unit: "wins" }, or put them in a second Table.`);
  }
  return null;
};

const CHOICES: Check = value => {
  if (!Array.isArray(value)) return refusal("choices_list", "choices is a list like [{ label: \"First\", value: \"first\" }].");
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return refusal("choice_shape", "each choice is { label, value }. Write { label: \"First\", value: \"first\" }.");
    const extra = Object.keys(entry).find(key => key !== "label" && key !== "value");
    if (extra) return refusal("choice_prop", `a choice is { label, value }, not "${extra}". Write { label: "First", value: "first" }.`);
    const choice = entry as Record<string, PageLiteral>;
    if (typeof choice.value === "string" && choice.value.trim() !== choice.value) return refusal("choice_spaces", 'A choice value has no spaces at its ends. Write value: "pick", not value: " pick ".');
    if (typeof choice.label !== "string") return refusal("choice_label", "a choice's label is text, in quotes. Write { label: \"First\", value: \"first\" }.");
    if (typeof choice.value !== "string" && typeof choice.value !== "number") return refusal("choice_value", "a choice's value is text or a number. Write { label: \"First\", value: \"first\" }.");
  }
  return null;
};

/** What the page sends by itself with a list's own args: what a person typed, the page asked for and its size. */
const SENT_NAMES: readonly string[] = ["q", "page", "limit"];
/** The props that put controls on a Table or a List. Such a list keeps a fetch of its own. */
const CONTROL_PROPS: readonly string[] = ["paged", "search", "filters"];
const SEARCH_WORDS = "search is fixed words, in quotes. Write search=\"Search by name\". They are the box's grey hint.";
const SEARCH_MOST = 60;
const SEARCH: Check = value => {
  if (typeof value !== "string") return refusal("search_type", SEARCH_WORDS);
  if (!value.trim()) return refusal("search_empty", "search needs its words. They are the box's grey hint, like search=\"Search by name\". For no search box, leave search out.");
  if (value.length > SEARCH_MOST) return refusal("search_length", `search is the box's grey hint, 1 to ${SEARCH_MOST} characters. This is ${value.length}. Write a short one, like search="Search by name".`);
  return null;
};

const FILTERS_LIST = "filters is a list like [{ name: \"kind\", label: \"Kind\", choices: [{ label: \"All\", value: \"all\" }, { label: \"Mine\", value: \"mine\" }] }].";
const FILTERS_FIXED = `${FILTERS_LIST} Write it out on the page. It can't come from data, config or the row.`;
const FILTERS: Check = value => {
  if (!Array.isArray(value) || !value.length) return refusal("filters_list", FILTERS_LIST);
  if (value.length > PAGE_LIMITS.filters) return refusal("filters_limit", `a list has ${PAGE_LIMITS.filters} filters at most, not ${value.length}. Take one out, or make two of them one filter. For example, keep a filter named "kind".`);
  const names = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return refusal("filter_shape", "each filter is { name, label, choices }. Write { name: \"kind\", label: \"Kind\", choices: [{ label: \"All\", value: \"all\" }, { label: \"Mine\", value: \"mine\" }] }.");
    const extra = Object.keys(entry).find(key => key !== "name" && key !== "label" && key !== "choices");
    if (extra) return refusal("filter_prop", `a filter is { name, label, choices }, not "${extra}". Write { name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }.`);
    const filter = entry as Record<string, PageLiteral>;
    const name = filter.name;
    if (name === undefined) return refusal("filter_name", "each filter needs a name, like { name: \"kind\" }. The data handler gets the pick under it.");
    if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(name)) {
      return refusal("filter_name", `a filter's name is a plain name, like "kind". Use letters, digits and _ (up to 32, starting with a letter), not ${show(name)}.`);
    }
    if (SENT_NAMES.includes(name)) return refusal("filter_reserved", `a filter can't be named "${name}". The page sends q, page and limit itself. Give it another name, like "kind".`);
    if (RESERVED.has(name)) return refusal("filter_reserved", `a filter can't be named "${name}". Give it another name, like "kind".`);
    if (names.has(name)) return refusal("duplicate_filter", `two filters are named "${name}". Give each its own name. For example, name one "kind" and the other "status".`);
    names.add(name);
    if (typeof filter.label !== "string" || !filter.label.trim()) return refusal("filter_label", "a filter's label is text, in quotes, like \"Kind\".");
    const choices = filter.choices;
    if (typeof choices === "string" && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(choices) && !RESERVED.has(choices)) continue;
    if (!Array.isArray(choices)) return refusal("filter_choices", "a filter's choices is a list like [{ label: \"All\", value: \"all\" }, { label: \"Mine\", value: \"mine\" }].");
    const problem = CHOICES(choices);
    if (problem) return problem;
    if (choices.length < 2) {
      return refusal("filter_choices_count", `a filter has 2 to ${PAGE_LIMITS.filterChoices} choices. "${name}" has ${choices.length}. Write at least two, like [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }], or take the filter out.`);
    }
    if (choices.length > PAGE_LIMITS.filterChoices) {
      return refusal("filter_choices_count", `a filter has 2 to ${PAGE_LIMITS.filterChoices} choices. "${name}" has ${choices.length}. Keep the main ones, and let search find the rest. For example, keep "all" and "mine".`);
    }
  }
  return null;
};

/** A Window's id, as `opens` names it: a plain name, fixed on the page. */
const PLAIN_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const WINDOW_ID: Check = value => {
  if (typeof value !== "string" || !PLAIN_ID.test(value)) {
    return refusal("window_id", `a Window's id is a plain name, like "member". Use letters, digits, _ and - (up to 32, starting with a letter), not ${show(value)}.`);
  }
  return RESERVED.has(value) ? refusal("window_id", `a Window can't have the id "${value}". Give it another, like "member".`) : null;
};
const WINDOW_NEEDS_ID = "<Window> needs an id. <Window id=\"member\" title=\"Member\">. A Table or List opens it with opens=\"member\".";
const WINDOW_NEEDS_TITLE = "<Window> needs a title, in quotes. <Window id=\"member\" title=\"Member\">. It is the window's name.";
const WINDOW_TITLE: Check = value =>
  typeof value === "string" && value.trim() ? null : refusal("window_title", `a Window's title is its name, in quotes, like title="Member", not ${show(value)}.`);
const OPENS: Check = value =>
  typeof value === "string" && PLAIN_ID.test(value) ? null : refusal("opens_id", `opens is a Window's id, in quotes, like opens="member", not ${show(value)}.`);

const FIELD_LIST: Check = value => {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || !entry)) return refusal("settings_fields", "fields is a list of config keys, in quotes, like [\"welcome\", \"channel\"].");
  return null;
};

const SERIES: Check = value => {
  const series = typeof value === "string" ? [value] : value;
  if (!Array.isArray(series) || !series.length || series.some(entry => typeof entry !== "string" || !entry || !entry.split(".").every(part => part))) return refusal("chart_series", "y is a field's name or a list of them. Write y=\"points\" or y={[\"joined\", \"left\"]}.");
  if (series.length > PAGE_LIMITS.series) return refusal("chart_series_limit", `a chart has ${PAGE_LIMITS.series} series at most, not ${series.length}. Write y={["joined", "left"]}.`);
  return null;
};

const ACCESS_RULE: PropRule = { form: "literal", check: oneOf("access", ACCESSES) };
const REFRESH_RULE: PropRule = { form: "literal", check: oneOf("refresh", REFRESHES) };
const FORMAT_RULE: PropRule = { form: "literal", check: oneOf("format", FORMATS) };
const TEXT_RULE: PropRule = { form: "literal", check: textOf("it") };
const FLAG_RULE: PropRule = { form: "literal", check: value => typeof value === "boolean" ? null : refusal("prop_boolean", `it is true or false, not ${show(value)}. For example, write required={true}.`) };
/** `opens="id"` on a Table or a List: a press on a row opens that Window. An old tab ignores it, and its rows don't open. */
const OPENS_RULE: PropRule = {
  // Check a string after Windows are read, so a refused id is not reported again at each opener.
  form: "literal", kit: 2, check: value => typeof value === "string" ? null : OPENS(value),
  fixed: "opens is a Window's id, in quotes. Write opens=\"member\". It can't come from data, config or the row. Every row of the list opens the same Window.",
};

const ICON_RULE: PropRule = { form: "literal", kit: 3, check: oneOf("icon", PAGE_ICONS),
  fixed: 'icon is a fixed name. Write icon="users".' };
const UNIT_RULE: PropRule = { form: "value", kit: 3, check: UNIT };
/** A page Field's channel kinds: a setting's, and threads (a setting's own kinds stay without them). */
const PAGE_CHANNEL_KINDS: readonly string[] = [...CONFIG_CHANNEL_KINDS, "thread"];
const CHANNEL_TYPES: Check = value => Array.isArray(value) && value.length > 0 && value.every(kind =>
  typeof kind === "string" && PAGE_CHANNEL_KINDS.includes(kind)) ? null
  : refusal("channel_types", `channelTypes is a list of ${list(PAGE_CHANNEL_KINDS)}. Write channelTypes={["text", "announcement"]}.`);
const PICKER_TYPES: readonly string[] = ["channel", "role", "member"];
const KIT3_FIELD_TYPES: readonly string[] = [...PICKER_TYPES, "date", "datetime", "duration"];
const ADMIN_FIELD_TYPES: readonly string[] = [...PICKER_TYPES, "picture"];

const SECTION_TONE = "A Section's tone is \"danger\" or \"warning\". Write <Section tone=\"warning\"><Text>Check this.</Text></Section>.";
const SUBMIT_LABEL = 'A Submit needs 1 to 40 characters of fixed words. Write <Submit action={bot.method("post")} label="Save and post" />.';
const SUBMIT_CONFIRM = 'A Submit confirm is a sentence that says what happens. Write confirm="Save and post these changes?".';

const RULES: Readonly<Record<Component, { children: Children; props: Readonly<Record<string, PropRule>> }>> = {
  Page: {
    children: "content",
    // `order` alone is not kit 2: it only moves the page in the list, and an old tab shows the list in the order it gets.
    props: {
      title: { form: "value", required: true }, access: ACCESS_RULE, refresh: REFRESH_RULE,
      order: { form: "literal", check: ORDER }, activity: { form: "literal", check: ACTIVITY },
    },
  },
  Section: {
    children: "content",
    props: {
      title: { form: "value" }, description: { form: "value" }, columns: { form: "literal", check: value => value === 1 || value === 2 || value === 3 || value === 4 ? null : refusal("section_columns", `columns is 1, 2, 3 or 4, not ${show(value)}. Write columns={2}.`) },
      tone: { form: "literal", fixed: SECTION_TONE, check: value => value === "danger" || value === "warning" ? null : refusal("section_tone", SECTION_TONE), kit: 2 },
      fact: { form: "bare", write: "<Section title=\"Joined\" fact>", kit: 2 },
      fold: { form: "bare", write: '<Section title="Rules" fold>', kit: 3 },
      icon: ICON_RULE,
    },
  },
  Text: {
    children: "text",
    props: {
      tone: { form: "literal", check: oneOf("tone", TONES) }, size: { form: "literal", check: oneOf("size", SIZES) }, format: { form: "literal", check: oneOf("format", TEXT_FORMATS) },
      quote: { form: "bare", write: "<Text quote>", kit: 2 },
      title: { form: "bare", write: "<Text title>", kit: 2 },
      // Kit 3: words hidden until pressed, as Discord's ||spoiler||. An old tab shows them.
      spoiler: { form: "bare", write: "<Text spoiler>", kit: 3 },
      zone: { form: "value", kit: 5 }, showIf: { form: "literal", kit: 5 },
      live: { form: "bare", kit: 5, write: '<Text live>{bot.data("preview").answer}</Text>' },
    },
  },
  Stat: {
    children: "none",
    props: { label: { form: "value", required: true }, value: { form: "value", required: true }, format: FORMAT_RULE, hint: { form: "value" }, icon: ICON_RULE, unit: UNIT_RULE, zone: { form: "value", kit: 5 } },
  },
  Progress: {
    children: "none",
    props: {
      value: { form: "value", required: true, check: numberOf("value") }, max: { form: "value", check: numberOf("max") }, label: { form: "value" },
      hint: { form: "value" }, tone: { form: "value", check: oneOf("tone", TONES) }, format: FORMAT_RULE, icon: ICON_RULE, unit: UNIT_RULE,
    },
  },
  // `time` is when the message is (or was) posted, shown in its head as Discord does; without it, now.
  Message: { children: "none", props: { showIf: { form: "literal", kit: 5 }, live: { form: "bare", kit: 4, write: '<Message of={bot.data("preview")} live />' }, of: { form: "value", required: true }, time: { form: "value", notFixed: "time needs a date from data or the row. Write time={row.at}." } } },
  Modal: { children: "none", props: { of: { form: "value", required: true }, live: { form: "bare", write: '<Modal of={bot.data("preview")} live />' }, showIf: { form: "literal", kit: 5 } } },
  Table: {
    children: "table",
    props: {
      of: { form: "data", required: true },
      columns: { form: "literal", required: true, check: COLUMNS },
      numbered: FLAG_RULE,
      empty: { form: "value", check: textOf("empty") },
      limit: { form: "literal", check: integerOf("limit", 1, PAGE_LIMITS.rows) },
      paged: { form: "bare", write: "<Table paged>", kit: 2 },
      search: { form: "literal", fixed: SEARCH_WORDS, check: SEARCH, kit: 2 },
      filters: { form: "literal", fixed: FILTERS_FIXED, check: FILTERS, kit: 2 },
      opens: OPENS_RULE,
      highlight: { form: "literal", kit: 5, check: value => isFieldName(value) && !value.split(".").includes("*") ? null : refusal("highlight_field", 'highlight names a field of each row. Write highlight="isMe" and return isMe from the data handler.') },
      reorder: { form: "method", kit: 4 }, reorderArgs: { form: "args", kit: 4 },
    },
  },
  List: {
    children: "list",
    props: {
      of: { form: "data", required: true }, empty: { form: "value", check: textOf("empty") }, limit: { form: "literal", check: integerOf("limit", 1, PAGE_LIMITS.rows) },
      columns: { form: "literal", kit: 3, fixed: LIST_COLUMNS, check: value => value === 2 || value === 3 ? null : refusal("list_columns", LIST_COLUMNS) },
      paged: { form: "bare", write: "<List paged>", kit: 2 },
      search: { form: "literal", fixed: SEARCH_WORDS, check: SEARCH, kit: 2 },
      filters: { form: "literal", fixed: FILTERS_FIXED, check: FILTERS, kit: 2 },
      opens: OPENS_RULE,
      highlight: { form: "literal", kit: 5, check: value => isFieldName(value) && !value.split(".").includes("*") ? null : refusal("highlight_field", 'highlight names a field of each row. Write highlight="isMe" and return isMe from the data handler.') },
      reorder: { form: "method", kit: 4 }, reorderArgs: { form: "args", kit: 4 },
    },
  },
  Chart: {
    children: "none",
    props: {
      of: { form: "data", required: true },
      kind: { form: "literal", required: true, check: value => value === "pie" ? refusal("chart_kind", 'Write kind="donut" with one value field, like <Chart of={bot.data("entries")} kind="donut" x="name" y="count" />.') : value === "area" ? refusal("chart_kind", 'Write kind="line" instead. For example, write <Chart of={bot.data("days")} kind="line" x="day" y="points" />.') : oneOf("kind", CHART_KINDS)(value) },
      x: { form: "literal", required: true, check: textOf("x") },
      y: { form: "literal", required: true, check: SERIES },
      // Fixed words for y fields. An older tab ignores these and shows the field names.
      names: { form: "literal", kit: 3 },
      label: TEXT_RULE,
      format: FORMAT_RULE,
      stacked: { form: "bare", write: '<Chart kind="bar" y={["joined", "left"]} stacked>', kit: 3 },
    },
  },
  Form: {
    children: "fields",
    props: { action: { form: "method", required: true }, submit: TEXT_RULE, confirm: TEXT_RULE, args: { form: "args" } },
  },
  Submit: {
    children: "none",
    props: {
      action: { form: "method", required: true },
      label: { form: "literal", required: true, fixed: SUBMIT_LABEL, check: value => typeof value === "string" && value.trim() && value.length <= 40 ? null : refusal("submit_label", SUBMIT_LABEL) },
      confirm: { form: "literal", fixed: SUBMIT_CONFIRM, check: value => typeof value === "string" && value.trim().split(/\s+/).length > 2 ? null : refusal("submit_confirm_words", SUBMIT_CONFIRM) },
      keep: { form: "bare", write: '<Submit action={bot.method("test")} label="Send a test" keep />' },
    },
  },
  Field: {
    children: "none",
    props: {
      name: { form: "literal", required: true, check: textOf("name") },
      label: { form: "literal", required: true, check: textOf("label") },
      type: { form: "literal", required: true, check: value => {
        if (value === "list" || value === "array") return refusal("field_type", 'Write <FieldList name="questions" label="Questions"><Field name="label" label="Question" type="text" /></FieldList> instead.');
        const suggestion = value === "user" ? "member" : value === "colour" || value === "hex" ? "color" : value === "emojis" ? "emoji" : undefined;
        return suggestion ? refusal("field_type", `Write <Field name="value" label="Value" type="${suggestion}" /> instead.`) : oneOf("type", FIELD_TYPES)(value);
      } },
      default: { form: "value" },
      choices: { form: "value", check: CHOICES },
      hint: { form: "value", check: textOf("hint"), kit: 4 },
      zone: { form: "value", kit: 4 },
      showIf: { form: "literal", kit: 4 },
      min: { form: "literal", check: numberOf("min") },
      max: { form: "literal", check: numberOf("max") },
      multiple: { form: "bare", write: '<Field name="roles" label="Roles" type="role" multiple />', kit: 3 },
      channelTypes: { form: "literal", check: CHANNEL_TYPES, kit: 3 },
      multiline: FLAG_RULE,
      required: FLAG_RULE,
    },
  },
  FieldList: {
    children: "fields",
    props: {
      name: { form: "literal", required: true, check: textOf("name") },
      label: { form: "literal", required: true, check: textOf("label") }, add: TEXT_RULE,
      min: { form: "literal", check: integerOf("min", 0, 25) },
      max: { form: "literal", check: value => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 25 ? null
        : refusal("prop_integer", 'A FieldList holds at most 25 rows. Write max={25}, or leave max out for 25.') },
      hint: { form: "value", check: textOf("hint") }, default: { form: "value" },
    },
  },
  Switch: {
    children: "none",
    props: {
      value: { form: "value", required: true }, label: { form: "value", required: true },
      action: { form: "method", required: true }, args: { form: "args" }, name: TEXT_RULE,
      hint: { form: "value" }, disabled: { form: "value" },
    },
  },
  Button: {
    children: "window",
    props: {
      action: { form: "method", required: true },
      label: { form: "value", required: true, check: textOf("label") },
      submit: { ...TEXT_RULE, kit: 4 },
      args: { form: "args" },
      confirm: TEXT_RULE,
      tone: { form: "literal", check: oneOf("tone", BUTTON_TONES) },
      // Kit 3: the button stays in its place, faded, and can't be pressed while the value is true (a full giveaway's
      // Enter). For looks, as `when`: the handler still checks. An old tab: a button that can be pressed.
      disabled: { form: "value", kit: 3 },
    },
  },
  Tabs: { children: "tabs", props: {} },
  Tab: { children: "content", props: { title: { form: "literal", required: true, check: textOf("title") }, count: { form: "value", kit: 4 } } },
  Image: {
    children: "none",
    props: {
      src: { form: "value", required: true },
      alt: { form: "literal", required: true, check: textOf("alt") },
      width: { form: "literal", check: numberOf("width", 1) },
      height: { form: "literal", check: numberOf("height", 1) },
    },
  },
  Settings: {
    children: "none",
    props: { fields: { form: "literal", check: FIELD_LIST } },
  },
  Person: {
    children: "none",
    props: {
      name: { form: "value", required: true },
      avatar: { form: "value" },
      detail: { form: "value" },
      time: { form: "value", notFixed: "time needs a date from data or the row. Write time={row.at}." },
    },
  },
  Tag: {
    children: "none",
    props: { text: { form: "value", required: true }, tone: { form: "value", check: oneOf("tone", TONES) },
      live: { form: "bare", kit: 5, write: '<Tag live text={bot.data("preview").label} />' }, showIf: { form: "literal", kit: 5 } },
  },
  DiscordLink: {
    children: "none",
    props: {
      channel: { form: "value" },
      message: { form: "value" },
      user: { form: "value" },
      label: { form: "literal", check: textOf("label"), fixed: "a DiscordLink's label is fixed words, in quotes. Write label=\"Open the message\". For a name from data or the row, write name={row.channel_name}." },
      name: { form: "value", check: textOf("name") },
    },
  },
  // Its id and title are a must, said with an example of the whole tag.
  Window: {
    children: "row",
    props: {
      id: { form: "literal", required: true, needs: WINDOW_NEEDS_ID, check: WINDOW_ID, fixed: "a Window's id is fixed words, in quotes. Write id=\"member\". A Table or List opens it with opens=\"member\"." },
      title: { form: "literal", required: true, needs: WINDOW_NEEDS_TITLE, check: WINDOW_TITLE, fixed: "a Window's title is fixed words, in quotes. Write title=\"Member\". For a title from the row, write <Text title>{row.name}</Text> first in the Window." },
    },
  },
};

/** The parts kit 2 added: an old tab draws nothing for one, and the tree that holds one says `kit: 2`. */
const KIT_PARTS: ReadonlySet<Component> = new Set<Component>(["Person", "Tag", "DiscordLink", "Window"]);
/** A Section with a tone is Discord's info box, and one with `fact` is a small label over one value: each holds only what it can draw. */
const TONED_PARTS: ReadonlySet<string> = new Set(["Text", "DiscordLink", "Button"]);
const FACT_PARTS: ReadonlySet<string> = new Set(["Text", "Tag", "DiscordLink", "Person"]);
/** What a Button's window may hold. Kit 4 raises its bounds to eight Fields and twelve parts. */
const WINDOW_PARTS: ReadonlySet<Component> = new Set<Component>(["Field", "Person", "Text"]);
const WINDOW_PART_LIMIT = 12;
const TEXT_FIELD_MAX = 4000;
const TITLE_PLACE = "title is for a Text inside a Button, or first in a Window. It is the window's title. For a heading on the page, write <Section title=\"…\">.";
/** A Window's head (its first part, and the small Texts right after it) is whole the moment the window opens. */
const WINDOW_HEAD = "the first part of a Window reads the row. It is the window's head, shown the moment the window opens. Small Texts right after it are part of the head. Read row.field here (return the field in the list's rows), or move this part further down.";
const WINDOW_TITLE_FIRST = "a Window's title Text is its first part. Put it first, right inside the Window's Section (one with no title), or make it a plain <Text>.";
const ROW_ARG = "bot.data's args can't use the row. A page fetches its data once when it loads, so fetch everything one handler needs, and put the row's fields inside the List's or Table's template. For more about one row, open a Window from the list (opens=\"id\"). Inside a Window, bot.data's args can use the Window's row.";
const ROW_ARG_INNER = "bot.data's args can't use this row. Inside a Window only the Window's own row can go in bot.data's args, and this is a List's or Table's row. Return what each row needs in the list's rows. For example, return a name field and show <Text>{row.name}</Text>.";
/**
 * `format="user"` shows a name by rewriting the field in the rows of the list that holds it. A Window's row is the row
 * of the list that opened it, and the Window's fetch sends that same field as an arg: a name there would reach the
 * handler where it wants the id. So the Window's own row is not read with it; a list inside the Window still is.
 */
const WINDOW_ROW_USER = "format=\"user\" can't read a Window's row. Show the person with <Person name={row.name} avatar={row.avatar} />, or return the name from the list's handler.";
/** A page holds ids, never an address: these are the props a builder reaches for first. */
const ADDRESS_PROPS = ["href", "url", "to", "link"];
const NO_ADDRESS = "a page can't hold a web address. Use <DiscordLink> with ids. <DiscordLink channel={row.channel_id} message={row.message_id} label=\"Open the message\" />.";

const IMPORT_ONLY = "pages import only from \"@camel/ui\". Put what else it needs in bot.ts (or a data handler)";
const TOP_LEVEL = "a page's top level is imports from \"@camel/ui\" and export default (<Page>…</Page>). Move anything else into bot.ts.";
const COMPUTE = "expressions can't compute. Return the value from a data handler in bot.ts (and format it with format=\"…\"), or show the row inside a List's or Table's template. For example, write <Stat label=\"Total\" value={bot.data(\"stats\").total} />.";
const TEMPLATES = "template strings aren't allowed. Write plain text, or return the text from a data handler. Write <Text>Hello</Text>.";
const TEMPLATE_ONLY = "a (row) => <…> template is only a List's or Table's child. Put the row inside <List of={bot.data(\"name\")}>…</List> or a Table's child.";
const NO_SPREAD = "spread (…) isn't allowed. Write each prop or item out. For example, write args={{ id: row.id }}.";
const CONFIG_ONE_KEY = "config.KEY names one setting from manifest.config, not a field of one. Write config.welcomeChannel.";
const OPTIONAL = "optional chaining (?.) isn't allowed. A field that isn't there shows —. Write the value out, as bot.data(\"name\").field.";
const OPTIONAL_CALL = "an optional call (?.()) isn't allowed. Fetch the page's data with bot.data(\"name\"); a field that isn't there shows —. Write bot.data(\"name\").field.";
const TYPE_ARGUMENTS = "type arguments (<any>) aren't allowed. A page has no types, and bot.data(\"name\") returns what ui.data declares. Write bot.data(\"name\").";
/** The keys a page may not name: an object's own prototype, not a bot's data. */
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_KEY = (name: string) => `a key can't be "${name}". Name a field of the data's output instead. For example, write { name: "Ada" }.`;
const RESERVED_FIELD = (name: string) => `"${name}" isn't a field a page can read. Name a field of the data's output instead. For example, write row.name.`;
/** `when` shows a part only while its value is something: it reads data, config or the row, never fixed words. */
const WHEN_VALUE = "when needs a value from data, config or the row. Write when={bot.data(\"name\").field} or when={row.field}. To always show the part, leave when out.";
/** The parts that always show, and what to do instead of a `when` on them. */
const NO_WHEN: Partial<Record<Component, string>> = {
  Submit: 'A Submit takes no when. Write <Submit action={bot.method("post")} label="Save and post" /> and check access in its method.',
  FieldList: 'A FieldList takes no when. Put showIf on its child Fields. For example, write showIf={{ key: "enabled", equals: true }} after a boolean Field named "enabled".',
  Page: "<Page> takes no when. A page always shows. Put when on the parts inside, like <Text when={config.show}>Hello</Text>.",
  Tab: "a Tab takes no when. Tabs always show. Put when on the parts inside the Tab, like <Text when={config.show}>Hello</Text>.",
  Window: "a Window takes no when. It shows when a row is pressed. Put when on the parts inside, like <Text when={row.visible}>{row.name}</Text>.",
};
const TOO_COMPLEX = "this page is too complex to compile (its nesting is too deep). Split it into more pages (ui/<id>.tsx), with Sections at the top. For example, move a Section to ui/details.tsx.";

/** A Window as it is read: what it reads of its row (checked against each list that opens it) and its title Texts. */
interface WindowScope {
  id: string;
  reads: Array<{ param: string; path: PagePath; node: ts.Node }>;
  sent: Array<{ path: PagePath; node: ts.Node }>;
  titles: PageNode[];
}

/** A field a Window reads, and each read of it (indexes into `WindowScope.reads`); `missing` once it is refused. */
interface ReadGroup { path: PagePath; reads: number[]; missing?: { missing: string; fields: string[] } }
/** A Window as checked against the lists that open them: the rows and schemas done, and its sends. */
interface WindowRead { groups: ReadGroup[]; rows: Set<string>; schemas: Set<PageSchema>; sent: PageRowSent[] }

interface RowScope {
  /** The template's parameter (usually `row`). */
  param: string;
  /** The data it is a row of, for messages, and that data's declared row schema when known. */
  name: string;
  output?: PageSchema;
  /** Set on a Window's row, the row that was pressed: the one row that may go in `bot.data`'s args. */
  window?: WindowScope;
  of?: DataRef;
}

/** What a data reference names: the fetch's index, its `ui.data` name and the path into its result. */
interface DataRef { index: number; path: PagePath }

class PageFailure {
  /** Where it was found. Its part and prop are worked out only for a problem not reported yet (`recordProblem`). */
  readonly at: ts.Node | number;
  readonly start: number;
  readonly code: string;
  readonly message: string;
  constructor(at: ts.Node | number, start: number, code: string, message: string) {
    this.at = at; this.start = start; this.code = code; this.message = message;
  }
}

/** A refused import already explains this use. A full report stops the walk, not the process. */
class SkippedElement {}
class ProblemLimit {}
/** Fields an `unchecked_output` warning names at most. */
const UNCHECKED_FIELDS = 5;

/** JSX text as written, without the indentation of the lines around it; newlines are kept (Text keeps them). */
function cleanText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  const kept = lines.map((line, index) => {
    let text = line;
    if (index !== 0) text = text.replace(/^[ \t]+/, "");
    if (index !== lines.length - 1) text = text.replace(/[ \t]+$/, "");
    return text;
  });
  while (kept.length && kept[0] === "") kept.shift();
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  return kept.join("\n");
}

const isSchema = (value: unknown): value is PageSchema => !!value && typeof value === "object" && !Array.isArray(value);
const schemaOf = (value: unknown): PageSchema | undefined => isSchema(value) ? value : undefined;

/** The schema one path step goes into, when the declared output says. */
function stepSchema(schema: PageSchema | undefined, key: string | number): PageSchema | undefined {
  if (!schema) return undefined;
  if (schema.type === "array") return typeof key === "number" ? schemaOf(schema.items) : undefined;
  const properties = schemaOf(schema.properties);
  if (!properties) return undefined;
  return schemaOf(properties[String(key)]);
}

/** The first field a path lacks in a declared output, and the fields there are; null when it checks out or can't check. */
function missingField(schema: PageSchema | undefined, path: PagePath): { missing: string; fields: string[] } | null {
  let at = schema;
  for (const key of path) {
    if (!at) return null;
    if (at.type === "array") {
      if (typeof key !== "number") return { missing: String(key), fields: [] };
      at = schemaOf(at.items);
      continue;
    }
    const properties = schemaOf(at.properties);
    // No properties listed: the output doesn't say what the result has, so there is nothing to check against.
    if (!properties) return null;
    const name = String(key);
    if (!Object.hasOwn(properties, name)) return { missing: name, fields: Object.keys(properties) };
    at = schemaOf(properties[name]);
  }
  return null;
}

/** A page's source hash: FNV-1a, so `src/shared` needs no crypto import; it changes whenever the source does. */
function sourceHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Keeps values in a stable order, so the same `bot.data` call written twice is one fetch. */
function canonical(value: PageValue): string {
  if ("lit" in value) return `L${JSON.stringify(sortLiteral(value.lit))}`;
  if ("config" in value) return `C${value.config}`;
  if ("data" in value) return `D${value.data}:${JSON.stringify(value.path)}`;
  return `R${JSON.stringify(value.row)}`;
}
function sortLiteral(value: PageLiteral): PageLiteral {
  if (Array.isArray(value)) return value.map(sortLiteral);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortLiteral(value[key]!)]));
  }
  return value;
}

/** The position of a node as a problem's (1-based line and column). */
function position(file: ts.SourceFile, start: number) {
  const { line, character } = file.getLineAndCharacterOfPosition(Math.max(0, Math.min(start, file.text.length)));
  return { line: line + 1, column: character + 1 };
}

/** The nearest part and prop, including checks made after the element walk has returned. */
function problemPart(file: ts.SourceFile, node: ts.Node | number): { part: string; prop?: string } {
  if (typeof node === "number") {
    const start = node;
    const find = (at: ts.Node): ts.Node => {
      let found = at;
      ts.forEachChild(at, child => {
        if (child.getStart(file) <= start && child.end > start) found = find(child);
      });
      return found;
    };
    node = find(file);
  }
  let prop: string | undefined;
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    if (ts.isJsxAttribute(at)) {
      const name = at.name.getText(file);
      prop = /^[a-zA-Z][A-Za-z0-9]{0,31}$/.test(name) ? name : "other";
    }
    if (ts.isImportSpecifier(at)) {
      const name = at.name.text;
      return { part: /^[A-Z][A-Za-z0-9]{0,31}$/.test(name) ? name : "other" };
    }
    const opening = ts.isJsxElement(at) ? at.openingElement
      : ts.isJsxOpeningElement(at) || ts.isJsxSelfClosingElement(at) ? at : undefined;
    if (opening) {
      const name = opening.tagName.getText(file);
      return { part: /^[A-Z][A-Za-z0-9]{0,31}$/.test(name) ? name : "other", ...(prop ? { prop } : {}) };
    }
  }
  return { part: "Page", ...(prop ? { prop } : {}) };
}

class Compiler {
  private readonly file: ts.SourceFile;
  private readonly context: PageContext;
  private readonly path: string;
  private readonly imported = new Set<string>();
  private readonly refusedImports = new Set<string>();
  private readonly refusedWindows = new Set<string>();
  private readonly incomplete = new WeakSet<PageNode>();
  readonly problems: PageProblem[] = [];
  private readonly data: PageDataFetch[] = [];
  private readonly meta: Array<{ name: string; output?: PageSchema; at: ts.Node; controlled: boolean; live?: boolean }> = [];
  private readonly indexes = new Map<string, number>();
  private readonly methods: string[] = [];
  private readonly configKeys: string[] = [];
  private readonly warnings: PageWarning[] = [];
  /** Data read with no declared output, in the order first read: one warning each, naming its first fields. */
  private readonly unchecked = new Map<string, { at: ts.Node; fields: Set<string>; warningIndex: number }>();
  private readonly warnedMemberRowData = new Set<string>();
  /** Every refusal so far, repeats included, and the places (start and code) already reported. */
  private refusals = 0;
  private readonly reported = new Set<string>();
  /** Parts read so far, to stop at the node limit while reading rather than after the whole source. */
  private parts = 0;
  /** `manifest.config`, and where each config key is in `configKeys` (checked, since a refused part shortens it). */
  private readonly declaredConfig: ReadonlySet<string> | undefined;
  private readonly configIndexes = new Map<string, number>();
  /** Values sent outside Windows, by data name, path and place: each once. */
  private readonly sentKeys = new Set<string>();
  /** The highest kit used. A page that uses nothing new compiles as before. */
  private usesKit = 1;
  /** Kit 3's progress columns on the whole page: each draws a bar a row, so their number is bounded page-wide too. */
  private progressColumns = 0;
  /** Where each part was written, for a problem found only once the parts around it are read. */
  private readonly where = new Map<PageNode, ts.Node>();
  /** Set while a list with controls reads its `of`: that fetch is the list's own, merged with no other part's. */
  private ownFetch = false;
  /** Live reads share a namespace within one Form, separate from saved data and other Forms. */
  private liveIndexes: Map<string, number> | undefined;
  private readingLive = false;
  private zoneFetch: number | undefined;
  /** Each Window by its id, and each `opens`. They are matched once the page is read: a Window is written after the lists that open it. */
  private readonly windows = new Map<string, { at: ts.Node; scope: WindowScope; opened: boolean }>();
  private readonly openers: Array<{ id: string; at: ts.Node; schema: PageSchema | undefined; data: string; of?: DataRef; window?: string }> = [];

  constructor(file: ts.SourceFile, context: PageContext, path: string) {
    this.file = file;
    this.context = context;
    this.path = path;
    this.declaredConfig = context.config ? new Set(context.config) : undefined;
  }

  readonly sentValues: PageSentPath[] = [];
  readonly openerSends: PageOpenerSends[] = [];
  readonly methodFields: PageMethodField[] = [];
  readonly methodArgs: PageMethodArg[] = [];
  readonly methodCallers: PageMethodCaller[] = [];
  shownUsers: PageDataPath[] = [];

  get treeWarnings(): PageWarning[] {
    const warnings = [...this.warnings];
    let inserted = 0;
    for (const [name, { at, fields, warningIndex }] of this.unchecked) {
      const names = [...fields].map(show).join(", ");
      const subject = fields.size === 1 ? `${names} isn't checked` : fields.size ? `${names} aren't checked` : "Its fields aren't checked";
      warnings.splice(warningIndex + inserted++, 0, { path: this.path, ...position(this.file, at.getStart(this.file)), code: "unchecked_output", ...problemPart(this.file, at),
        message: `${subject}. Give bot.data("${name}") an output in ui.data. For example, declare an output like { type: "object", properties: { name: { type: "string" } } }.` });
    }
    return warnings;
  }

  private attempt<T>(read: () => T): T | undefined {
    try { return read(); }
    catch (error) {
      if (error instanceof SkippedElement) return;
      if (!(error instanceof PageFailure)) throw error;
      this.recordProblem(error);
    }
  }

  /**
   * A problem is reported once per place (start and code), and only a new one costs the walk to its part. Every
   * refusal counts toward PAGE_REFUSAL_BUDGET, repeats too: past it, or past MAX_PAGE_PROBLEMS, the check stops.
   */
  recordProblem(error: PageFailure): void {
    if (++this.refusals > PAGE_REFUSAL_BUDGET) this.stop(error.start);
    const start = Math.max(0, Math.min(error.start, this.file.text.length));
    const key = `${start}\u0000${error.code}`;
    if (this.reported.has(key)) return;
    if (this.problems.length >= MAX_PAGE_PROBLEMS) this.stop(start);
    this.reported.add(key);
    const { part, prop } = problemPart(this.file, error.at);
    this.problems.push({ path: this.path, ...position(this.file, start), code: error.code, part, ...(prop ? { prop } : {}), message: error.message });
  }

  private stop(start: number): never {
    this.problems.push({ path: this.path, ...position(this.file, start), code: "more_problems", part: "Page", message: MORE_PROBLEMS });
    throw new ProblemLimit();
  }

  compile(): PageTree | undefined {
    let root: PageNode | undefined;
    let exported = false;
    for (const statement of this.file.statements) {
      if (ts.isImportDeclaration(statement)) { this.attempt(() => this.readImport(statement)); continue; }
      if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
        this.attempt(() => {
          if (exported) this.fail(statement, "duplicate_export", "a page has one default export. Write export default (<Page title=\"Overview\" />) once.");
          exported = true;
          root = this.readRoot(statement.expression);
        });
        continue;
      }
      this.attempt(() => this.fail(statement, "top_level", TOP_LEVEL));
    }
    if (!exported) this.fail(0, "missing_export", "this file has no default export. Write export default (<Page title=\"Overview\" />).");
    if (!root) return;
    const page = root;
    this.attempt(() => this.checkSettings(page));
    this.checkWindows();
    this.checkModals(page);
    const id = pageIdOf(this.path)!;
    const title = page.p?.title;
    if (!title || "args" in title) this.fail(0, "page_title", "Page's title is a value. Write text, config.KEY or bot.data(\"name\"). For example, write <Page title=\"Overview\">.");
    const access = this.literalProp(page, "access") ?? "owner";
    const refresh = this.literalProp(page, "refresh") ?? "live";
    const order = this.literalProp(page, "order");
    const activity = this.literalProp(page, "activity");
    // `kit` and `order` are there only when the page uses them: a page that uses nothing new is the bytes it was.
    // `order` is not a part: a page that only gives its place has no `kit`, so a tab from before still draws it.
    const tree: PageTree = {
      v: PAGE_TREE_VERSION, ...(this.usesKit > 1 ? { kit: this.usesKit } : {}), id, title, ...(typeof order === "number" ? { order } : {}),
      ...(activity === true ? { activity: true } : {}), access: access as PageAccess, refresh: refresh as PageRefresh,
      data: this.data, methods: this.methods, configKeys: this.configKeys, sourceHash: sourceHash(this.file.text), root: page,
    };
    pageNameFields(tree, (code, node) => this.attempt(() => this.fail(this.where.get(node) ?? 0, code, PAGE_NAME_LIMIT[code])));
    this.shownUsers = shownPageUserPaths(tree);
    checkPageUserPaths(this.shownUsers, this, (sent, message) => this.attempt(() => this.fail(sent.source.start, "user_name_sent", message)));
    this.attempt(() => this.checkLimits(tree, page));
    return tree;
  }

  private readRoot(expression: ts.Expression): PageNode {
    const node = this.unwrap(expression);
    if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) {
      this.fail(node, "page_expression", "a page exports the Page itself. Write export default (<Page title=\"Overview\" />).");
    }
    const opening = ts.isJsxElement(node) ? node.openingElement : node;
    if (this.tag(opening.tagName) !== "Page") this.fail(node, "page_root", "a page's root is <Page>…</Page>, which sets its title and who may open it. Write export default (<Page title=\"Overview\" />).");
    return this.readElement(node, undefined, [], 0);
  }

  private readImport(statement: ts.ImportDeclaration): void {
    // If the declaration is refused, its uses add nothing useful to the report.
    const declared = statement.importClause;
    if (declared?.name) this.refusedImports.add(declared.name.text);
    if (declared?.namedBindings) {
      if (ts.isNamedImports(declared.namedBindings)) for (const item of declared.namedBindings.elements) this.refusedImports.add(item.name.text);
      else this.refusedImports.add(declared.namedBindings.name.text);
    }
    const module = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : "?";
    if (module !== "@camel/ui") this.fail(statement, "import_source", `${IMPORT_ONLY}, not from ${show(module)}. For example, write import { Page, Text } from "@camel/ui".`);
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly || clause.name) {
      this.fail(statement, "import_named", "import the components by name. Write import { Page, Text } from \"@camel/ui\".");
    }
    const bindings = clause.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) this.fail(statement, "import_named", "import the components by name. Write import { Page, Text } from \"@camel/ui\" (not * as ui).");
    const unknown: ts.ImportSpecifier[] = [];
    for (const element of bindings.elements) {
      if (element.isTypeOnly) this.fail(element, "import_type", "a page imports components, not types. Write import { Page, Text } from \"@camel/ui\".");
      if (element.propertyName) this.fail(element, "import_alias", `import ${element.propertyName.getText(this.file)} without a second name (no "as"). For example, write import { Page } from "@camel/ui".`);
      const name = element.name.text;
      if (!isComponent(name) && name !== "bot" && name !== "config") {
        unknown.push(element);
        continue;
      }
      this.imported.add(name);
      this.refusedImports.delete(name);
    }
    if (unknown.length) this.fail(unknown[0]!, "unknown_part", unknown.map(element => {
      const name = element.name.text;
      const suggestion = Object.hasOwn(PART_SUGGESTIONS, name) ? PART_SUGGESTIONS[name] : undefined;
      return suggestion ? `${show(name)} isn't part of @camel/ui. ${suggestion}`
        : `${show(name)} isn't part of @camel/ui (${COMPONENTS.join(", ")}, bot, config). For example, import { Page, Text } from "@camel/ui" and write <Text>Hello</Text>.`;
    }).join(" "));
  }

  private requireImport(name: string, node: ts.Node): void {
    if (this.refusedImports.has(name)) throw new SkippedElement();
    if (!this.imported.has(name)) this.fail(node, "missing_import", `${name} isn't imported. Add it to the import from "@camel/ui". For example, write import { Page, Text } from "@camel/ui".`);
  }

  private fail(node: ts.Node | number, code: string, message: string): never {
    throw new PageFailure(node, typeof node === "number" ? node : node.getStart(this.file), code, message);
  }

  private warn(node: ts.Node, code: string, message: string): void {
    this.warnings.push({ path: this.path, ...position(this.file, node.getStart(this.file)), code, ...problemPart(this.file, node), message });
  }

  /** Parentheses are syntax, not a value: `(x)` is `x`. A nest of them is refused, never followed. */
  private unwrap(node: ts.Expression, depth = 0): ts.Expression {
    if (!ts.isParenthesizedExpression(node)) return node;
    if (depth >= PAGE_LIMITS.depth) this.fail(node, "parentheses_depth", `parentheses nest more than ${PAGE_LIMITS.depth} deep. Take some out. For example, write value={10}.`);
    return this.unwrap(node.expression, depth + 1);
  }

  /** A field's name in a chain (`.name`): not a prototype's own, which is code rather than the data. */
  private fieldName(name: string, node: ts.Node): void {
    if (RESERVED.has(name)) this.fail(node, "reserved_field", RESERVED_FIELD(name));
  }

  private finite(value: number, node: ts.Node): number {
    if (!Number.isFinite(value)) this.fail(node, "number_finite", `a number is finite. ${node.getText(this.file)} is too large to be one. Write value={1000}, or return the number from a data handler.`);
    return value;
  }

  private tag(tag: ts.JsxTagNameExpression): Component {
    const base = tag.getText(this.file).split(".")[0]!;
    if (this.refusedImports.has(base)) throw new SkippedElement();
    if (!ts.isIdentifier(tag)) this.fail(tag, "unknown_part", `only @camel/ui components can be used here. <${tag.getText(this.file)}> isn't one. Write <Text>Hello</Text>.`);
    const name = tag.text;
    if (!isComponent(name)) {
      if (Object.hasOwn(PART_SUGGESTIONS, name)) this.fail(tag, "unknown_part", PART_SUGGESTIONS[name]);
      if (/^[a-z]/.test(name)) this.fail(tag, "unknown_part", `only @camel/ui components can be used here. <${name}> → use Section or Text. Write <Text>Hello</Text>.`);
      this.fail(tag, "unknown_part", `only @camel/ui components can be used here. ${name} isn't one (they are ${COMPONENTS.join(", ")}). Write <Text>Hello</Text>.`);
    }
    this.requireImport(name, tag);
    return name;
  }

  private unknownProp(component: Component, name: string): string {
    if ((component === "Field" || component === "FieldList") && name === "description") return 'Write hint="Choose what to send." instead of description.';
    if (component === "Tab" && name === "badge") return 'Write count={bot.data("queue").total} instead of badge.';
    if (name === "live") return 'live is for Text, Tag, Message or Modal inside a Form. Write <Message of={bot.data("preview")} live /> after its Fields.';
    if (component === "Stat" && ["suffix", "units", "postfix", "unitLabel", "unitText"].includes(name)) return 'Write unit instead. For example, write <Stat label="Balance" value={10} unit="coins" />.';
    if (component === "Stat" && ["trend", "delta"].includes(name)) return 'Write hint instead. For example, write <Stat label="Balance" value={10} hint="Up this week" />.';
    if (component === "Page" && name === "description") return 'Put the description in a Section or Text instead. Write <Section description="This week"> or <Text>This week</Text> inside the Page.';
    if (name === "collapsible" || name === "collapsed") return 'Write <Section title="Rules" fold>. A fold starts closed and opens when pressed.';
    if (name === "style" || name === "className") return `<${component}> takes no ${name}. Pages have no styling of their own. Use tone, size, format, and Section's columns. For example, write <Text tone="muted">Details</Text>.`;
    if (name === "dangerouslySetInnerHTML") return `<${component}> takes no dangerouslySetInnerHTML. A page shows plain text only (a Text's children). Write <Text>Hello</Text>.`;
    if (ADDRESS_PROPS.includes(name)) return NO_ADDRESS;
    if (CONTROL_PROPS.includes(name)) return `${name} is for a Table or a List. <${component}> takes no ${name}. Put it on the Table or List that shows the rows. For example, write <List of={bot.data("rows")} search="Search">{(row) => <Text>{row.name}</Text>}</List>.`;
    if (name === "opens") return `opens is for a Table or a List. <${component}> takes no opens. Put it on the Table or List whose rows open the Window. For example, write opens="member" on the list.`;
    const props = Object.keys(RULES[component].props);
    return props.length ? `<${component}> takes ${props.join(", ")}, not "${name}". Leave that prop out. For example, write <Text>Hello</Text> for plain words.` : `<${component}> takes no props, not "${name}". Leave that prop out. For example, write <Settings />.`;
  }

  private readElement(element: ts.JsxElement | ts.JsxSelfClosingElement, parent: Component | undefined, rows: readonly RowScope[], depth: number, method?: string): PageNode {
    // Failed elements must not leave fetches, row reads or openers for the later checks to diagnose again.
    const arrays = [this.data, this.meta, this.methods, this.configKeys, this.openers, this.sentValues, this.methodFields, this.methodArgs, this.methodCallers];
    const lengths = arrays.map(array => array.length);
    const indexes = new Map(this.indexes);
    const liveIndexes = this.liveIndexes && new Map(this.liveIndexes);
    const windows = new Map(this.windows);
    const scopes = [...windows.values()].map(({ scope }) => ({ scope, reads: scope.reads.length, sent: scope.sent.length, titles: scope.titles.length }));
    const kit = this.usesKit;
    try { return this.readElementBody(element, parent, rows, depth, method); }
    catch (error) {
      if (error instanceof ProblemLimit) throw error;
      arrays.forEach((array, index) => { array.length = lengths[index]!; });
      this.indexes.clear(); for (const [key, value] of indexes) this.indexes.set(key, value);
      if (liveIndexes && this.liveIndexes) { this.liveIndexes.clear(); for (const [key, value] of liveIndexes) this.liveIndexes.set(key, value); }
      this.windows.clear(); for (const [key, value] of windows) this.windows.set(key, value);
      for (const { scope, reads, sent, titles } of scopes) { scope.reads.length = reads; scope.sent.length = sent; scope.titles.length = titles; }
      this.usesKit = kit;
      this.noteRefusedWindows(element);
      throw error;
    } finally { this.ownFetch = false; this.readingLive = false; }
  }

  /** Only remember declarations in a skipped subtree. Do not validate or walk its values. */
  private noteRefusedWindows(node: ts.Node): void {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(this.file) === "Window") {
      for (const attribute of node.attributes.properties) if (ts.isJsxAttribute(attribute) && attribute.name.getText(this.file) === "id") {
        const value = attribute.initializer;
        if (value && ts.isStringLiteral(value)) this.refusedWindows.add(value.text);
        else if (value && ts.isJsxExpression(value) && value.expression && ts.isStringLiteral(value.expression)) this.refusedWindows.add(value.expression.text);
      }
    }
    ts.forEachChild(node, child => this.noteRefusedWindows(child));
  }

  private readElementBody(element: ts.JsxElement | ts.JsxSelfClosingElement, parent: Component | undefined, rows: readonly RowScope[], depth: number, method?: string): PageNode {
    // Past the node limit the page is refused, and the rest of it is not read: the checks after the walk grow with it.
    if (++this.parts > PAGE_LIMITS.nodes) {
      const nodes = componentsIn(this.file);
      this.recordProblem(new PageFailure(0, 0, "nodes_limit", `the page has ${nodes} components (at most ${PAGE_LIMITS.nodes}). Split it into more pages (ui/<id>.tsx). For example, move a Section to ui/details.tsx.`));
      throw new ProblemLimit();
    }
    const fetchStart = this.data.length;
    const opening = ts.isJsxElement(element) ? element.openingElement : element;
    if (depth >= PAGE_LIMITS.depth) this.fail(opening, "component_depth", `the page nests more than ${PAGE_LIMITS.depth} components deep. Put parts of it in a Section at the top, or in more pages. For example, move a Section to ui/details.tsx.`);
    const name = this.tag(opening.tagName);
    // Set anywhere inside a Window's content: the Window's row is always the first scope, since a Window is the Page's own child.
    const inWindow = rows[0]?.window;
    if (parent === "Form" && name === "Button") this.fail(opening, "form_button", 'A Form\'s second button is <Submit action={bot.method("post")} label="Save and post" />. It sends the Form\'s fields to its own method.');
    if (name === "Submit") {
      if (parent !== "Form") this.fail(opening, "submit_parent", 'Submit goes directly inside a Form. Write <Form action={bot.method("save")}><Submit action={bot.method("post")} label="Save and post" /></Form>.');
      if (rows.some(row => !row.window)) this.fail(opening, "submit_row", 'A row template\'s Form has one action. Move the Form into <Window id="edit" title="Edit"> to add <Submit action={bot.method("post")} label="Save and post" />.');
    }
    if (parent === "Form" && name === "List") this.fail(opening, "form_list", 'Write <FieldList name="questions" label="Questions"><Field name="label" label="Question" type="text" /></FieldList> inside the Form.');
    if (name === "FieldList" && (parent !== "Form" || rows.some(row => !row.window))) {
      this.fail(opening, "field_list_parent", 'FieldList goes directly inside a Form on the page or in a Window. Write <Form action={bot.method("save")}><FieldList name="questions" label="Questions"><Field name="label" label="Question" type="text" /></FieldList></Form>.');
    }
    if (parent === "FieldList" && name !== "Field") this.fail(opening, "field_list_child", 'FieldList holds only Fields, with no nested lists. Write <Field name="label" label="Question" type="text" /> inside it.');
    if (name === "Window") {
      if (inWindow) this.fail(opening, "nested_window", "a Window can't be inside a Window. Write each Window right inside <Page>, and open it with opens=\"id\" on a Table or List.");
      if (parent !== undefined && parent !== "Page") {
        this.fail(opening, "window_parent", `a Window goes right inside <Page>, not inside <${parent}>. Write it once, after the page's parts, and open it with opens="id" on a Table or List.`);
      }
    }
    if (parent === "Button" && name !== "Page" && !WINDOW_PARTS.has(name)) {
      this.fail(opening, "button_child", `a Button's window holds Field, Person and Text. Put <${name}> on the page or in a Window. For example, put a <Text>Note</Text> in the Button.`);
    }
    if (inWindow && name === "Tabs") this.fail(opening, "window_tabs", "a Window holds no Tabs. It is one row's record, read top to bottom. Use Sections with titles inside the Window. Write <Section title=\"Details\"><Text>{row.name}</Text></Section>.");
    if (inWindow && name === "Settings") this.fail(opening, "window_settings", "Settings goes on the page, not in a Window. A Window is about one row, and settings are the whole bot's. Put <Settings /> in a Section on the page.");
    // A record is a list, so a List or Table may sit in a Window's own row. In a list's template it is refused, as before.
    if ((name === "List" || name === "Table") && rows.length && !rows[rows.length - 1]!.window) {
      this.fail(opening, "nested_list", `a ${name} can't be inside a template. A template has one row. Put the list outside the template, in its own Section. For example, write <List of={bot.data("rows")}>{(row) => <Text>{row.name}</Text>}</List> on the page.`);
    }
    if (name === "Page" && parent !== undefined) this.fail(opening, "page_root", "Page must be the root and appear exactly once. Write export default (<Page title=\"Overview\" />).");
    if (name === "Field" && parent !== "Form" && parent !== "Button" && parent !== "FieldList") this.fail(opening, "field_parent", "Field is only allowed inside a Form or a Button's window. Write <Form action={bot.method(\"save\")}><Field name=\"name\" label=\"Name\" type=\"text\" /></Form>.");
    if (name === "Tab" && parent !== "Tabs") this.fail(opening, "tab_parent", "Tab is only allowed inside Tabs. Write <Tabs><Tab title=\"Overview\"><Text>Hello</Text></Tab></Tabs>.");
    if (parent === "Tabs" && name !== "Tab") this.fail(opening, "tabs_child", `Tabs holds only Tab. <${name}> goes inside a <Tab>. Write <Tab title="Overview"><Text>Hello</Text></Tab>.`);
    if (parent === "Form" && !["Field", "FieldList", "Message", "Modal", "Text", "Tag", "Submit"].includes(name)) this.fail(opening, "form_child", `Form holds Fields, FieldLists, Submits, Text and live Text, Tag, Message or Modal parts. Put <${name}> next to the Form. Write <Form action={bot.method("save")}><Field name="name" label="Name" type="text" /></Form>.`);
    if (KIT_PARTS.has(name)) this.usesKit = Math.max(this.usesKit, 2);
    if (name === "Progress" || name === "Message") this.usesKit = Math.max(this.usesKit, 3);
    if (name === "FieldList" || name === "Switch") this.usesKit = Math.max(this.usesKit, 4);
    if (name === "Submit" || name === "Modal" || parent === "Form" && name === "Text") this.usesKit = Math.max(this.usesKit, 5);
    const rule = RULES[name];
    // What a list with paged, search or filters shows changes as a person pages and types, so its fetch is its own.
    const controlled = (name === "Table" || name === "List") && opening.attributes.properties.some(attribute =>
      ts.isJsxAttribute(attribute) && ts.isIdentifier(attribute.name) && CONTROL_PROPS.includes(attribute.name.text));
    const live = ["Message", "Modal", "Text", "Tag"].includes(name) && opening.attributes.properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(this.file) === "live");
    if (live && (parent !== "Form" || rows.some(row => !row.window))) this.fail(opening, "live_parent", `A live ${name} goes directly inside a Form, outside List and Table templates. Write <Form action={bot.method("save")}><Field name="text" label="Text" type="text" /><${name} ${name === "Text" ? 'live>{bot.data("preview").answer}</Text>' : name === "Tag" ? 'text={bot.data("preview").label} live />' : 'of={bot.data("preview")} live />'}</Form>.`);
    if (parent === "Form" && ["Message", "Modal", "Tag"].includes(name) && !live) this.fail(opening, "form_message", `A ${name} inside a Form previews its fields. Write ${name === "Tag" ? '<Tag text={bot.data("preview").label} live />' : `<${name} of={bot.data("preview")} live />`}, or put the ${name} beside the Form.`);
    const props: Record<string, PageProp> = {};
    const at = new Map<string, ts.Node>();
    const given = new Set<string>();
    let zoneColumns: ts.JsxAttribute | undefined;
    const conditions = opening.attributes.properties.filter((attribute): attribute is ts.JsxAttribute => ts.isJsxAttribute(attribute)
      && ["when", "unless"].includes(attribute.name.getText(this.file)));
    if (conditions.some(attribute => attribute.name.getText(this.file) === "when") && conditions.some(attribute => attribute.name.getText(this.file) === "unless")) {
      this.fail(conditions[1]!, "condition_conflict", 'Pick when or unless, not both. Write when={row.visible} to show the part, or when={!row.hidden} to hide it.');
    }
    for (const attribute of opening.attributes.properties) {
      if (ts.isJsxSpreadAttribute(attribute)) this.fail(attribute, "spread_prop", `spread props aren't allowed. Write each prop out, as ${name} takes them. For example, write <Stat label="Points" value={10} />.`);
      const propName = ts.isIdentifier(attribute.name) ? attribute.name.text : this.fail(attribute.name, "unknown_prop", "a prop's name is a plain name. Write a name like title=\"Overview\".");
      const spec = Object.hasOwn(rule.props, propName) ? rule.props[propName] : undefined;
      if (!spec && propName !== "when" && propName !== "unless") this.fail(attribute, "unknown_prop", this.unknownProp(name, propName));
      if (given.has(propName)) this.fail(attribute, "duplicate_prop", `${name}'s ${propName} is written twice. Write that prop once. For example, write title="Overview" once.`);
      given.add(propName);
      at.set(propName, attribute);
      // `when` goes on any part but the ones that always show, so it is read here and not in each part's rules.
      this.ownFetch = controlled && propName === "of";
      this.readingLive = live && ((name === "Message" || name === "Modal") && propName === "of"
        || name === "Tag" && (propName === "text" || propName === "tone") || name === "Text" && propName === "zone");
      if (name === "Table" && propName === "columns" && this.zonedColumns(attribute)) zoneColumns = attribute;
      else if (propName === "disabled" && attribute.initializer && ts.isJsxExpression(attribute.initializer) && attribute.initializer.expression && ts.isPrefixUnaryExpression(this.unwrap(attribute.initializer.expression)) && (this.unwrap(attribute.initializer.expression) as ts.PrefixUnaryExpression).operator === ts.SyntaxKind.ExclamationToken) {
        props.disabledUnless = this.value((this.unwrap(attribute.initializer.expression) as ts.PrefixUnaryExpression).operand, rows);
        this.usesKit = Math.max(this.usesKit, 5);
      } else if (spec) props[propName] = this.readProp(name, propName, spec, attribute, rows);
      else {
        const condition = this.readWhen(name, parent, attribute, rows);
        props[condition.unless ? "unless" : "when"] = condition.value;
        if (condition.unless) this.usesKit = Math.max(this.usesKit, 3);
      }
      this.ownFetch = false;
      this.readingLive = false;
      if (!spec || spec.kit) this.usesKit = Math.max(this.usesKit, spec?.kit ?? 2);
    }
    if (zoneColumns) this.readColumns(zoneColumns, rows, props);
    for (const [propName, spec] of Object.entries(rule.props)) {
      if (name === "Submit" && propName === "label" && !given.has(propName)) this.fail(opening, "submit_label", SUBMIT_LABEL);
      if (spec.required && !given.has(propName)) this.fail(opening, "required_prop", spec.needs ?? `<${name}> needs ${propName}=${requiredForm(spec)}. For example, write ${propName}={${requiredExample(spec, propName)}}.`);
    }
    if (name === "Text" && given.has("quote") && given.has("format")) this.fail(at.get("format")!, "quote_format", "quote is for someone's words. It takes no format. Take format out. Write <Text quote>Someone said this.</Text>.");
    if (name === "DiscordLink") this.checkDiscordLink(opening, given);
    const node: PageNode = { t: name, p: props };
    this.where.set(node, opening);
    this.checkKit4Props(node, at, given, rows, controlled);
    if (name === "Text" && given.has("title")) this.checkTitle(parent, at, given, node, rows);
    if (name === "Field") this.checkField(node, at, given);
    if (name === "Field" && method && this.context.methods?.[method]?.access === "member" && ADMIN_FIELD_TYPES.includes(String(this.literalProp(node, "type")))) {
      this.fail(opening, "picker_access", `Channel, role, member and picture Fields are only for admins, and bot.method("${method}") has access "member". Give the method { access: "guildAdmin" }. For members, ask with a select whose choices you write out, or a text Field, and check in the method that what came back belongs to call.guild.id before using it.`);
    }
    if (given.has("unit") && UNIT_FORMATS.includes(this.literalProp(node, "format") ?? null)) {
      this.fail(at.get("unit")!, "unit_format", 'unit goes with a number. Leave format out, or write format="number" unit="coins".');
    }
    if (name === "Section") this.checkSection(opening, node, at, given, rows, false);
    if (name === "Chart") this.checkChart(node, at);
    if (name === "Table" && at.has("columns")) {
      const columns = this.literalProp(node, "columns");
      const bars = Array.isArray(columns) ? columns.filter(entry => !!entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, PageLiteral>).progress !== undefined).length : 0;
      this.progressColumns += bars;
      if (bars && this.progressColumns > PAGE_LIMITS.pageProgressColumns) {
        this.fail(at.get("columns")!, "page_progress_columns", `a page has ${PAGE_LIMITS.pageProgressColumns} progress columns at most, across all its Tables. Show the others as numbers, like { key: "wins", label: "Wins", unit: "wins" }, or move a Table to another page (ui/<id>.tsx).`);
      }
    }
    const of = this.dataRefOf(props.of);
    if (controlled && of && (name === "Table" || name === "List")) this.checkControls(name, node, at, given, of);
    const rowSchema = of ? this.rowSchema(of) : undefined;
    if ((name === "Table" || name === "Chart" || name === "List") && of) this.noteUnchecked(of.index, [], at.get("of")!);
    if (given.has("opens")) {
      const id = String(this.literalProp(node, "opens"));
      if (inWindow) {
        props.opensOver = props.opens!;
        delete props.opens;
        this.usesKit = Math.max(this.usesKit, 5);
      }
      this.openers.push({ id, at: at.get("opens")!, schema: rowSchema, data: of ? this.meta[of.index]!.name : "", of, window: inWindow?.id });
    }
    const windowScope = name === "Window" ? this.startWindow(opening, node, at) : undefined;
    if (name === "Table") this.checkTableKeys(props, at.get("columns")!, rowSchema);
    if ((name === "List" || name === "Table") && props.highlight && "lit" in props.highlight && typeof props.highlight.lit === "string") {
      const path = props.highlight.lit.split(".");
      if (of) this.noteUnchecked(of.index, [...of.path, "*", ...path], at.get("highlight")!);
      if (rowSchema) this.reportMissing(rowSchema, path, this.dataNameOf(props.of), at.get("highlight")!);
    }
    if (name === "Chart") this.checkChartKeys(props, at, rowSchema);
    // Controls have written their initial args. Refuse this part before walking its children if the fetch is bad.
    this.checkFetchArgs(fetchStart);
    if (name === "Button" && ts.isJsxElement(element) && element.children.some(child => ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child))) {
      const confirm = this.literalProp(node, "confirm");
      if (!(typeof confirm === "string" && confirm.trim())) this.fail(opening, "button_confirm", "a Button with parts inside needs confirm. Add confirm=\"…\", one sentence that says what happens.");
    }
    const previousLiveIndexes = this.liveIndexes;
    if (name === "Form") this.liveIndexes = new Map();
    this.readingLive = live && name === "Text";
    try { this.readChildren(element, name, rule.children, node, rows, of, rowSchema, depth, windowScope, method); }
    finally { this.liveIndexes = previousLiveIndexes; this.readingLive = false; }
    this.checkKit5Props(node, at, rows, parent, live);
    // Text can introduce fetches in its words, after the prop checks above.
    if (name === "Text") this.checkFetchArgs(fetchStart);
    // A part reads the row of the template it is right inside, never a surrounding template's row.
    const row = rows[rows.length - 1];
    if (this.literalProp(node, "format") === "user") {
      // What the format is for: a Stat's value, or a Text's words.
      const value = props.value;
      const words = name === "Text" ? node.c ?? [] : [];
      const paths: PagePath[] = value !== undefined && "row" in value ? [value.row] : [];
      for (const word of words) if (!isPageNode(word) && "row" in word) paths.push(word.row);
      if (row?.window && paths.length) this.fail(at.get("format")!, "window_row_user", WINDOW_ROW_USER);
    }
    if (windowScope && !this.incomplete.has(node)) this.checkWindow(opening, node, windowScope);
    if (name === "Table") this.checkRowButtons(opening, node);
    if (name === "List" && !node.row && !this.incomplete.has(node)) this.fail(opening, "missing_template", "<List> needs a (row) => <…> template as its child. Write <List of={bot.data(\"rows\")}>{(row) => <Text>{row.name}</Text>}</List>.");
    if (name === "Text" && given.has("title") && !node.c) this.fail(opening, "title_empty", "a title Text needs its words. <Text title>Ban {row.name}?</Text>.");
    if (name === "Form" || name === "FieldList" || name === "Button") this.checkFieldSiblings(node);
    if (name === "FieldList") this.checkFieldList(node, at, rows);
    if (name === "Form") {
      this.checkSubmits(node);
      this.checkHiddenFormArgs(node);
      this.checkLiveForm(node);
    }
    if (name === "Button" || name === "Form" || name === "Switch") {
      this.checkPickerAccess(node);
      const args = node.p?.args;
      if (args && "args" in args) for (const value of Object.values(args.args)) this.recordSend(value, opening, rows);
    }
    const reorder = this.literalProp(node, "reorder");
    if (typeof reorder === "string") {
      const source = { path: this.path, ...position(this.file, opening.getStart(this.file)) };
      this.methodFields.push({ method: reorder, name: "ids", type: "reorder", multiple: false, checked: true, part: name as "List" | "Table", source });
      this.methodCallers.push({ method: reorder, part: name, lists: [], reorder: true, source });
    }
    const reorderArgs = node.p?.reorderArgs;
    if (reorderArgs && "args" in reorderArgs) for (const [name, value] of Object.entries(reorderArgs.args)) {
      this.recordSend(value, opening, rows);
      this.methodArgs.push({ method: String(this.literalProp(node, "reorder")), name, part: node.t, source: { path: this.path, ...position(this.file, opening.getStart(this.file)) } });
    }
    if (name === "Button") this.checkButton(opening, node, given);
    if (name === "Section" && !this.incomplete.has(node)) this.checkSection(opening, node, at, given, rows, true);
    return node;
  }

  /** Kit 4 extends existing value shapes only where an old tab can safely resolve or ignore them. */
  private checkKit4Props(node: PageNode, at: ReadonlyMap<string, ts.Node>, given: ReadonlySet<string>, rows: readonly RowScope[], controlled: boolean): void {
    const props = node.p!;
    const ownWindow = !!rows[rows.length - 1]?.window;
    for (const key of node.t === "Button" ? ["label"] : node.t === "Tab" ? ["count"] : node.t === "Switch" ? ["value", "label", "hint", "disabled"] : node.t === "Message" ? ["time"] : []) {
      const value = props[key];
      if (value && "data" in value && !value.path.length) this.fail(at.get(key)!, "value_field", `${key} reads a field, not a whole data answer. Write ${key}={bot.data("state").${key}}.`);
    }
    if (node.t === "Section" && this.literalProp(node, "columns") === 4) this.usesKit = Math.max(this.usesKit, 4);
    const format = this.literalProp(node, "format");
    if (node.t === "Text" && ["markdown", "role", "channel"].includes(String(format))) {
      this.usesKit = Math.max(this.usesKit, 4);
      if (["quote", "title", "spoiler"].some(key => given.has(key))) {
        const example = format === "markdown" ? "**Hello**" : "123456789012345678";
        this.fail(at.get("format")!, `${format}_style`, `${format} takes no quote, title or spoiler. Write <Text format="${format}">${example}</Text>.`);
      }
    }
    if (node.t === "Tab" && props.count && !("data" in props.count || "config" in props.count)) {
      this.fail(at.get("count")!, "tab_count", 'count reads data or config. Write count={bot.data("queue").total}.');
    }
    if (node.t === "Field" || node.t === "FieldList") {
      if (props.hint && ("data" in props.hint || ("row" in props.hint && !ownWindow))) {
        this.fail(at.get("hint")!, "field_hint", 'hint reads fixed words, config or the row in a Window. Write hint="Choose what to send." or hint={config.help}.');
      }
      if (node.t === "Field" && props.choices && !("lit" in props.choices)) {
        if (("row" in props.choices && !ownWindow) || ("data" in props.choices && !props.choices.path.length)) {
          this.fail(at.get("choices")!, "field_choices", 'choices reads a data field, config or the row in a Window. Write choices={bot.data("shop").itemChoices}.');
        }
        this.usesKit = Math.max(this.usesKit, 4);
      }
      if (node.t === "Field" && props.zone) {
        if (!["date", "datetime", "time"].includes(String(this.literalProp(node, "type")))) this.fail(at.get("zone")!, "field_zone_type", 'zone is for date, datetime or time. Write type="datetime" zone="America/New_York".');
        this.checkZone(props.zone, at.get("zone")!, rows, true);
      }
    }
    if ((node.t === "Stat" || node.t === "Progress") && props.unit && !("lit" in props.unit)) {
      const unit = props.unit;
      const reads = Object.entries(props).some(([key, value]) => !["unit", "when", "unless"].includes(key) && "data" in value && "data" in unit && value.data === unit.data);
      if (!("config" in unit) && !("data" in unit && unit.path.length && reads)) this.fail(at.get("unit")!, "unit_source", 'unit reads config or a field of data this part already reads. Write value={bot.data("stats").total} unit={bot.data("stats").unit}.');
      this.usesKit = Math.max(this.usesKit, 4);
    }
    if (node.t === "List" || node.t === "Table") {
      const empty = props.empty;
      if (empty && !("lit" in empty)) {
        const of = props.of;
        if (!("config" in empty) && !("data" in empty && empty.path.length && of && "data" in of && of.data === empty.data && !controlled)) {
          this.fail(at.get("empty")!, "empty_source", 'empty reads config or a field of the same data on a list without paged, search or filters. Write of={bot.data("items").rows} empty={bot.data("items").empty}, or empty={config.empty}.');
        }
        this.usesKit = Math.max(this.usesKit, 4);
      }
      if (props.reorder && controlled) this.fail(at.get("reorder")!, "reorder_controls", 'reorder works on a whole list. Take out paged, search and filters, or order it with a number field. Write <Field name="order" label="Order" type="number" />.');
      if (props.reorder && given.has("limit")) this.fail(at.get("limit")!, "reorder_limit", 'A reorder list shows every row, up to 200. Take out limit.');
      if (props.reorder && node.t === "List" && given.has("columns")) this.fail(at.get("columns")!, "reorder_cards", 'reorder works on a list of rows, not cards. Take out columns, or order the cards with a number field.');
      if (props.reorderArgs && !props.reorder) this.fail(at.get("reorderArgs")!, "reorder_action", 'reorderArgs needs a reorder method. Write reorder={bot.method("move")} reorderArgs={{ panel: row.id }}.');
      if (props.reorderArgs && "args" in props.reorderArgs && Object.hasOwn(props.reorderArgs.args, "ids")) this.fail(at.get("reorderArgs")!, "reorder_ids", 'reorder sends ids itself. Give this argument another name. Write reorderArgs={{ panel: row.id }}.');
      if (props.reorderArgs && "args" in props.reorderArgs && Object.values(props.reorderArgs.args).some(value => "data" in value && !(props.of && "data" in props.of && props.of.data === value.data))) {
        this.fail(at.get("reorderArgs")!, "reorder_args_data", 'reorderArgs cannot add a separate data read to the list. Read its existing data, config or the row instead. Write reorderArgs={{ panel: row.id }}.');
      }
    }
    if (node.t === "Switch") {
      const name = this.literalProp(node, "name") ?? "on";
      if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || RESERVED.has(name)) this.fail(at.get("name")!, "switch_name", 'A Switch name is a plain argument name. Write name="enabled", or leave it out for "on".');
      if (props.args && "args" in props.args && Object.hasOwn(props.args.args, name)) this.fail(at.get("args")!, "switch_arg", 'A Switch sends its name as a boolean. Give the other argument its own name. Write name="enabled" args={{ id: row.id }}.');
    }
    if ((node.t === "Message" || node.t === "Modal") && props.live && !(props.of && "data" in props.of)) this.fail(at.get("of")!, "live_data", `A live ${node.t} reads its own data handler. Write of={bot.data("preview")} live.`);
  }

  /** A zone value never makes an older tab fetch data it otherwise would not read. */
  private checkZone(zone: PageProp, at: ts.Node, rows: readonly RowScope[], field = false): void {
    const prefix = field ? "field_zone" : "zone";
    if ("config" in zone) {
      if (this.context.configTypes && this.context.configTypes[zone.config] !== "timezone") this.fail(at, `${prefix}_config`, 'zone reads a timezone setting. Declare zone with type "timezone" in manifest.config and write zone={config.zone}.');
    } else if ("data" in zone || "row" in zone) {
      if ("data" in zone ? !zone.path.length : !zone.row.length || !rows.at(-1)?.window) this.fail(at, `${prefix}_value`, 'zone reads a data field or a Window row field. Write zone={bot.data("server").tz}, or zone={row.tz} inside a Window.');
      this.usesKit = Math.max(this.usesKit, 5);
    } else {
      const written = "lit" in zone && typeof zone.lit === "string" ? zone.lit : undefined;
      let canonical: string | undefined;
      if (written && /^[A-Za-z][A-Za-z0-9_+\/-]*$/.test(written)) try { canonical = new Intl.DateTimeFormat("en", { timeZone: written }).resolvedOptions().timeZone; } catch {}
      const iana = written === "UTC" || !!written && /^(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/.test(written);
      if (!iana || !canonical) {
        const suggestion = written ? canonical ?? canonicalTimeZone(written) : undefined;
        this.fail(at, prefix, `zone is an IANA name, a timezone setting or a data field. Write zone=${JSON.stringify(suggestion || "America/New_York")} or zone={config.zone}.`);
      }
    }
  }

  private readsWithoutZones(node: PageNode, into = new Set<number>()): Set<number> {
    for (const [key, prop] of Object.entries(node.p ?? {})) {
      if (key === "zone" || key === "columnZones") continue;
      if ("data" in prop) into.add(prop.data);
      if ("args" in prop) for (const value of Object.values(prop.args)) if ("data" in value) into.add(value.data);
    }
    for (const child of node.c ?? []) {
      if (isPageNode(child)) this.readsWithoutZones(child, into);
      else if ("data" in child) into.add(child.data);
    }
    return into;
  }

  private checkFormZones(form: PageNode): void {
    // An old Form reads its fields, not its new display or live parts.
    const fields = (form.c ?? []).filter(isPageNode).filter(part => part.t === "Field" || part.t === "FieldList");
    const reads = new Set<number>();
    for (const field of fields) this.readsWithoutZones(field, reads);
    const visit = (field: PageNode): void => {
      const zone = field.p?.zone;
      if (zone && "data" in zone && !reads.has(zone.data)) this.fail(this.where.get(field)!, "field_zone_fetch", 'A Field zone reads data its Form already reads. Write default={bot.data("server").at} and zone={bot.data("server").tz}, or use zone={config.zone}.');
      for (const child of field.c ?? []) if (isPageNode(child)) visit(child);
    };
    for (const field of fields) visit(field);
  }

  /** An old tab must already read a non-live Modal's fetch in this page or this Window. */
  private checkModals(page: PageNode): void {
    type Scope = { reads: Set<number>; modals: PageNode[] };
    const scopes: Scope[] = [];
    const scope = (): Scope => { const value = { reads: new Set<number>(), modals: [] as PageNode[] }; scopes.push(value); return value; };
    const read = (value: PageProp, into: Set<number>): void => {
      if ("data" in value) into.add(value.data);
      if ("args" in value) for (const arg of Object.values(value.args)) if ("data" in arg) into.add(arg.data);
    };
    const visit = (node: PageNode, current: Scope): void => {
      if (node.t === "Window") current = scope();
      if (node.t === "Modal") {
        if (this.literalProp(node, "live") !== true) current.modals.push(node);
        return; // Two Modals cannot supply one another's fetch.
      }
      for (const [key, value] of Object.entries(node.p ?? {})) if (key !== "when" && key !== "unless") read(value, current.reads);
      for (const child of node.c ?? []) {
        if (!isPageNode(child)) read(child, current.reads);
        // Older Forms draw only their fields and live Message, not kit 5's live Text, Tag or Modal.
        else if (node.t !== "Form" || ["Field", "FieldList", "Message"].includes(child.t)) visit(child, current);
      }
      if (node.row) visit(node.row, current);
    };
    visit(page, scope());
    for (const { reads, modals } of scopes) for (const modal of modals) {
      const of = modal.p?.of;
      if (of && "data" in of && !reads.has(of.data)) this.attempt(() => this.fail(this.where.get(modal)!, "modal_fetch", 'A Modal cannot add a fetch in an older tab. Show the same data in another part on this page or in this Window. Write <Text>{bot.data("dialog").title}</Text><Modal of={bot.data("dialog")} />, or use of={row.dialog} inside a Window.'));
    }
  }

  private checkKit5Props(node: PageNode, at: ReadonlyMap<string, ts.Node>, rows: readonly RowScope[], parent: Component | undefined, live: boolean): void {
    const props = node.p!;
    const where = this.where.get(node)!;
    if (props.showIf && node.t !== "Field" && parent !== "Form") this.fail(at.get("showIf")!, "show_if_parent", 'showIf on a display part belongs directly inside a Form. Put an earlier Field in that Form and write showIf={{ key: "enabled", equals: true }}.');
    if (node.t === "Text" && parent === "Form" && !live && [...Object.values(props), ...(node.c ?? [])].some(value => "data" in value || "row" in value)) this.fail(where, "form_text", 'A Form Text reads fixed words or config. Write <Text>{config.help}</Text>, or use <Text live>{bot.data("preview").answer}</Text>.');
    if (live && !livePartFetches(node).size) this.fail(where, "live_data", `A live ${node.t} reads a data handler. Write ${node.t === "Text" ? '<Text live>{bot.data("preview").answer}</Text>' : node.t === "Tag" ? '<Tag live text={bot.data("preview").label} />' : `<${node.t} of={bot.data("preview")} live />`}.`);
    if (node.t === "Modal" && !live && !(props.of && ("data" in props.of || "row" in props.of && rows.at(-1)?.window))) {
      this.fail(at.get("of")!, "modal_source", 'A Modal reads a Window row or data another part already reads. Write <Modal of={row.dialog} /> inside a Window, or show the same data with <Text>{bot.data("dialog").title}</Text>.');
    }
    if (props.disabledUnless && "data" in props.disabledUnless && !props.disabledUnless.path.length) this.fail(at.get("disabled")!, "value_field", 'disabled reads a field, not a whole data answer. Write disabled={!bot.data("state").enabled}.');
    if (node.t === "Field" && props.zone && "data" in props.zone && parent !== "Form" && parent !== "FieldList") this.fail(at.get("zone")!, "field_zone_fetch", 'A data zone belongs to a Field in a Form that already reads that fetch. Write <Form action={bot.method("save")}><Field name="at" label="Time" type="datetime" default={bot.data("server").at} zone={bot.data("server").tz} /></Form>.');
    if (node.t === "Text" || node.t === "Stat") {
      const zone = props.zone;
      if (zone) {
        if (!["date", "datetime", "relative"].includes(String(this.literalProp(node, "format")))) this.fail(at.get("zone")!, "zone_format", 'zone is for date, datetime or relative. Write format="datetime" zone="America/New_York".');
        this.checkZone(zone, at.get("zone")!, rows);
        if ("data" in zone && !this.readsWithoutZones(node).has(zone.data)) this.fail(at.get("zone")!, "zone_fetch", 'zone reads data this part already reads. Write <Text format="datetime" zone={bot.data("server").tz}>{bot.data("server").at}</Text>, or use zone={config.zone}.');
      }
    }
    const zones = props.columnZones;
    if (zones && "args" in zones) for (const zone of Object.values(zones.args)) {
      if ("data" in zone && !(props.of && "data" in props.of && props.of.data === zone.data)) this.fail(at.get("columns")!, "zone_fetch", 'A column zone reads the Table fetch. Write of={bot.data("events").rows} and columns={[{ key: "at", label: "When", format: "datetime", zone: bot.data("events").tz }]}, or use zone: config.zone.');
    }
  }

  private zonedColumns(attribute: ts.JsxAttribute): ts.ArrayLiteralExpression | undefined {
    const init = attribute.initializer;
    const expr = init && ts.isJsxExpression(init) && init.expression ? this.unwrap(init.expression) : undefined;
    return expr && ts.isArrayLiteralExpression(expr) && expr.elements.some(entry => ts.isObjectLiteralExpression(entry) && entry.properties.some(prop => ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "zone")) ? expr : undefined;
  }

  /** Columns stay literal. Zones use a new optional args prop keyed by column position. */
  private readColumns(attribute: ts.JsxAttribute, rows: readonly RowScope[], props: Record<string, PageProp>): void {
    const expr = this.zonedColumns(attribute)!;
    const zones: Record<string, PageValue> = {};
    const columns = expr.elements.map((entry, index) => {
      if (!ts.isObjectLiteralExpression(entry)) this.fail(entry, "column_shape", 'Each column is an object. Write columns={[{ key: "at", label: "When", format: "datetime", zone: "UTC" }]}.');
      const column: Record<string, PageLiteral> = {};
      const seen = new Set<string>();
      for (const prop of entry.properties) {
        if (!ts.isPropertyAssignment(prop)) this.fail(prop, "column_shape", 'Write each column property out. Write { key: "at", label: "When", format: "datetime", zone: "UTC" }.');
        const key = this.propertyName(prop.name);
        if (seen.has(key)) this.fail(prop, "duplicate_key", `The column repeats ${key}. Write each property once. For example, write zone: "UTC".`);
        seen.add(key);
        if (key === "zone") {
          this.zoneFetch = props.of && "data" in props.of ? props.of.data : undefined;
          let zone: PageValue;
          try { zone = this.value(prop.initializer, rows); } finally { this.zoneFetch = undefined; }
          this.checkZone(zone, prop, rows);
          zones[String(index)] = zone;
        } else {
          const value = this.literal(prop.initializer);
          if (value === undefined) this.fail(prop, "literal_value", 'A column property other than zone is literal. Write { key: "at", label: "When", format: "datetime", zone: config.zone }.');
          column[key] = value;
        }
      }
      if (zones[String(index)] && !["date", "datetime", "relative"].includes(String(column.format))) this.fail(entry, "zone_format", 'A column zone is for date, datetime or relative. Write { key: "at", label: "When", format: "datetime", zone: "UTC" }.');
      return column;
    });
    const problem = COLUMNS(columns);
    if (problem) this.fail(attribute, problem.code, problem.message);
    props.columns = { lit: columns };
    props.columnZones = { args: zones };
    this.usesKit = Math.max(this.usesKit, 5);
  }

  /** showIf is local to an ordered group of Fields, never another Form or another FieldList row. */
  private checkFieldSiblings(node: PageNode): void {
    const earlier = new Map<string, PageNode>();
    for (const field of (node.c ?? []).filter(isPageNode)) {
      if (field.t !== "Field" && field.t !== "FieldList" && !field.p?.showIf) continue;
      const name = String(this.literalProp(field, "name"));
      const at = this.where.get(field)!;
      this.attempt(() => {
        if (earlier.has(name) && (node.t === "FieldList" || node.t === "Form" && (field.t === "FieldList" || earlier.get(name)!.t === "FieldList"))) this.fail(at, "duplicate_field", 'Each field needs its own name. Write name="reason" on one and name="note" on the other.');
        const condition = this.literalProp(field, "showIf");
        if (condition === undefined) return;
        const scalar = (value: PageLiteral | undefined) => ["string", "number", "boolean"].includes(typeof value);
        if (!condition || typeof condition !== "object" || Array.isArray(condition) || Object.keys(condition).length !== 2 || typeof condition.key !== "string" || !Object.hasOwn(condition, "equals") ||
          !(Array.isArray(condition.equals) ? condition.equals.length >= 1 && condition.equals.length <= 25 && condition.equals.every(scalar) : scalar(condition.equals))) {
          this.fail(at, "show_if_shape", 'showIf names a field and one value or 1 to 25 values. Write showIf={{ key: "action", equals: ["timeout", "ban"] }}.');
        }
        if (field.p?.when || field.p?.unless) this.fail(at, "show_if_condition", `Use showIf by itself on this ${field.t}. Write showIf={{ key: "action", equals: "timeout" }} and leave when and unless out.`);
        const target = earlier.get(condition.key);
        if (!target || target.t !== "Field") this.fail(at, "show_if_key", 'showIf names an earlier Field in this same Form, Button window or FieldList row. Put <Field name="action" label="Action" type="text" /> first, then write showIf={{ key: "action", equals: "timeout" }}.');
        if (target.p?.showIf) this.fail(at, "show_if_chain", 'showIf cannot follow another showIf. Name an earlier Field that always shows. For example, write showIf={{ key: "action", equals: "timeout" }} on both dependent Fields.');
        const type = this.literalProp(target, "type");
        if (!["select", "boolean", "text"].includes(String(type)) || (type !== "select" && target.p?.multiple)) this.fail(at, "show_if_type", 'showIf reads a select, boolean or single text Field. Write <Field name="enabled" label="Enabled" type="boolean" /> before showIf={{ key: "enabled", equals: true }}.');
        const values = Array.isArray(condition.equals) ? condition.equals : [condition.equals];
        if (values.includes("")) this.fail(at, "show_if_empty", 'showIf waits for a value. Use a boolean Field, or show the field always.');
        const valid = values.every(value => type === "boolean" ? typeof value === "boolean" : type === "text" ? typeof value === "string" : typeof value === "string" || typeof value === "number");
        if (!valid) this.fail(at, "show_if_value", 'showIf equals uses the controlling Field\'s value type. Use true for a boolean, like showIf={{ key: "enabled", equals: true }}, or "timeout" for text.');
        const choices = this.literalProp(target, "choices");
        if (type === "select" && !Array.isArray(choices)) this.fail(at, "show_if_choices", 'showIf reads a select with fixed choices. Write choices={[{ label: "Pick", value: "pick" }]} on its controlling Field.');
        if (type === "select" && Array.isArray(choices) && !values.every(value => choices.some(choice => choice && typeof choice === "object" && !Array.isArray(choice) && choice.value === value))) {
          this.fail(at, "show_if_value", 'showIf equals must be one of the select\'s choices, with the same value type. For a choice with value: 1, write equals: 1, not equals: "1".');
        }
      });
      if (field.t === "Field" || field.t === "FieldList") earlier.set(name, field);
    }
  }

  private checkHiddenFormArgs(form: PageNode): void {
    const args = form.p?.args;
    if (!args || !("args" in args)) return;
    const visit = (field: PageNode): void => {
      if (field.t !== "Field" && field.t !== "FieldList") return;
      const name = String(this.literalProp(field, "name"));
      if (field.p?.showIf && Object.hasOwn(args.args, name)) this.attempt(() => this.fail(this.where.get(field)!, "show_if_arg", 'A hidden Field cannot have the name of a Form arg. Rename the Field, or take it out of args. For example, write name="otherTarget".'));
      if (field.t === "FieldList") for (const child of (field.c ?? []).filter(isPageNode)) visit(child);
    };
    for (const field of (form.c ?? []).filter(isPageNode)) visit(field);
  }

  private checkFieldList(node: PageNode, at: ReadonlyMap<string, ts.Node>, rows: readonly RowScope[]): void {
    const children = (node.c ?? []).filter(isPageNode);
    const where = this.where.get(node)!;
    if (!this.incomplete.has(node) && (children.length < 1 || children.length > 5)) this.fail(where, "field_list_fields", 'A FieldList holds 1 to 5 Fields. Split larger rows into separate Forms. For example, keep <Field name="label" label="Question" type="text" /> inside the FieldList.');
    for (const field of [node, ...children]) {
      const name = this.literalProp(field, "name");
      if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) || RESERVED.has(name)) this.fail(this.where.get(field)!, "field_list_name", 'FieldList and its Fields use plain names so a bad cell can be named. Write name="questions" on the FieldList and name="label" on its Field.');
    }
    const min = Number(this.literalProp(node, "min") ?? 0);
    const max = Number(this.literalProp(node, "max") ?? 25);
    if (min > max) this.fail(at.get("max") ?? at.get("min")!, "field_list_bounds", 'A FieldList max must be at least min. Write min={0} max={10}.');
    const value = node.p?.default;
    if (!value) return;
    if ("config" in value || ("row" in value && rows[rows.length - 1]?.window) || ("data" in value && value.path.length)) return;
    const names = new Set(children.map(child => String(this.literalProp(child, "name"))));
    if (!("lit" in value && Array.isArray(value.lit) && value.lit.length >= min && value.lit.length <= max && value.lit.every(row => row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).every(key => names.has(key))))) {
      this.fail(at.get("default")!, "field_list_default", 'A FieldList default is a list of row objects within min and max, config, a data field, or a row field in a Window. Use only its child names. For example, write default={bot.data("panel").questions}.');
    }
    for (const row of value.lit) for (const field of children) {
      const name = String(this.literalProp(field, "name"));
      const cell = (row as Record<string, PageLiteral>)[name];
      const type = this.literalProp(field, "type");
      if (cell === undefined) continue;
      if (type === "text" && this.literalProp(field, "multiple") === true && (!Array.isArray(cell) || cell.length > Number(this.literalProp(field, "max") ?? 25)
        || cell.some(word => typeof word !== "string" || [...word].length < 1 || [...word].length > 100) || new Set(cell).size !== cell.length)) {
        this.fail(at.get("default")!, "chips_default", 'A chips default is a list of different words of 1 to 100 characters, within max. Write default={[{words:["hello"]}]} on the FieldList.');
      }
      if (type === "time" && !pageTime(cell)) this.fail(at.get("default")!, "time_default", `A time default uses HH:MM in 24-hour time. Write default={[{ ${name}: "18:30" }]}.`);
      if (type === "emoji" && !pageEmoji(cell)) this.fail(at.get("default")!, "emoji_default", `An emoji default is one emoji or a custom emoji. Write default={[{ ${name}: "🇺🇸" }]}.`);
      if (type === "picture" && typeof cell !== "string") this.fail(at.get("default")!, "picture_default", 'A picture default is a picture id string, or empty. Write default={bot.data("panel").pictures} on the FieldList, or leave the picture cell out.');
    }
  }

  /** Preview defaults belong to this Form's own fetch, even if another part names the same handler. */
  private checkLiveForm(form: PageNode): void {
    const parts = (form.c ?? []).filter(isPageNode);
    const previews = parts.filter(part => livePartFetches(part).size);
    for (const kind of ["Message", "Modal"]) {
      const matching = previews.filter(part => part.t === kind);
      if (matching.length > 1) this.fail(this.where.get(matching[1]!)!, "live_count", `A Form has one live ${kind}. Combine the preview in one handler and write <${kind} of={bot.data("preview")} live /> once.`);
    }
    const fetches = new Map<number, PageNode>();
    for (const preview of previews) for (const index of livePartFetches(preview)) fetches.set(index, preview);
    if (fetches.size > 2) this.fail(this.where.get([...fetches.values()][2]!)!, "live_fetches", 'A Form reads at most two live fetches. Combine the answers in one handler. Write <Text live>{bot.data("preview").answer}</Text> and <Tag live text={bot.data("preview").label} />.');
    for (const [index, preview] of fetches) this.checkLiveFetch(form, parts, preview, index);
    this.checkFormZones(form);
  }

  private checkLiveFetch(form: PageNode, parts: PageNode[], preview: PageNode, index: number): void {
    const fetch = this.data[index]!;
    const defaults = formPreviewArgs(form);
    const base = form.p?.args;
    const formArgs = base && "args" in base ? base.args : {};
    const fieldNames = new Set(parts.filter(part => part.t === "Field" || part.t === "FieldList").map(part => part.p?.name).flatMap(name => name && "lit" in name && typeof name.lit === "string" ? [name.lit] : []));
    for (const key of Object.keys(fetch.args)) {
      // The same arg written the same way on the preview and its Form (`{ id: row.id }` in a row's window) is one arg.
      const same = !fieldNames.has(key) && key in formArgs && JSON.stringify(formArgs[key]) === JSON.stringify(fetch.args[key]);
      if (defaults.names.has(key) && !same) this.fail(this.where.get(preview)!, "live_arg_clash", `The preview's own arg "${key}" is also a Form arg or field. Give it its own name. For example, write bot.data("${fetch.name}", { previewKind: "welcome" }).`);
    }
    const args = { ...fetch.args, ...defaults.args };
    const fields = parts.filter(part => part.t === "Field" || part.t === "FieldList");
    fetch.args = args;
    const declared = this.context.data?.[fetch.name];
    if (!declared) return;
    const input: PageSchema = schemaOf(declared.input) ?? (DEFAULT_INPUT as unknown as PageSchema);
    const properties = schemaOf(input.properties) ?? {};
    const missing = fields.map(field => String(this.literalProp(field, "name"))).filter(name => !Object.hasOwn(properties, name));
    if (missing.length) this.warn(this.where.get(preview)!, "live_input", `bot.data("${fetch.name}")'s input does not list ${missing.join(", ")}, which this Form sends. Add these fields to input.properties. For example, add { text: { type: "string" } }.`);
    // Missing field declarations warn, as controls_input does. Declared defaults must still match their schema.
    const literals = Object.fromEntries(Object.entries(args).filter(([key, value]) => !missing.includes(key) && "lit" in value).map(([key, value]) => [key, (value as { lit: PageLiteral }).lit]));
    const known: PageSchema = { ...input, required: [] };
    const dynamicArgs = Object.values(args).some(value => !("lit" in value)) || base && "args" in base && Object.values(base.args).some(value => !("lit" in value));
    if (dynamicArgs || missing.length || fields.some(field => !field.p?.default || !("lit" in field.p.default))) delete known.enum;
    if (jsonValueProblem(known as unknown as JsonSchema, literals)) this.fail(this.where.get(preview)!, "live_defaults", 'The Form\'s literal args and defaults must match the preview handler\'s input. Declare the fields in input.properties. For example, give a text Field { text: { type: "string" } }.');
  }

  /** Only different Tabs of one Tabs keep Settings from showing together; `when` does not. */
  private checkSettings(page: PageNode): void {
    const walk = (node: PageNode, earlier: boolean): boolean => {
      if (node.t === "Settings") {
        if (earlier) this.attempt(() => this.fail(this.where.get(node)!, "duplicate_settings", "a page shows one Settings block at a time. Put every setting this page needs in one <Settings fields={[…]} />, or move the other block into another Tab or onto its own page (ui/<id>.tsx)."));
        return true;
      }
      let found = earlier;
      for (const child of node.c ?? []) {
        if (!isPageNode(child)) continue;
        // Each Tab starts with the Settings before its Tabs, never those in another Tab of it.
        const childFound = walk(child, node.t === "Tabs" ? earlier : found);
        found = found || childFound;
      }
      if (node.row) found = walk(node.row, found);
      return found;
    };
    walk(page, false);
  }

  /** A Window's own rules: an id and a title, an id no other Window has, and eight Windows on a page at most. */
  private startWindow(opening: ts.JsxOpeningLikeElement, node: PageNode, at: ReadonlyMap<string, ts.Node>): WindowScope {
    // Both are required and checked by now, so the id is fixed words: this only tells the types so.
    const id = this.literalProp(node, "id");
    if (typeof id !== "string") this.fail(opening, "required_prop", WINDOW_NEEDS_ID);
    if (this.windows.has(id)) this.fail(at.get("id")!, "duplicate_window", `two Windows have the id "${id}". Give each its own. For example, use id="member" and id="case".`);
    if (this.windows.size >= PAGE_LIMITS.windows) {
      this.fail(opening, "windows_limit", `a page has ${PAGE_LIMITS.windows} Windows at most. Put some of the lists and their Windows on another page (ui/<id>.tsx). For example, move a list and its Window to ui/details.tsx.`);
    }
    const scope: WindowScope = { id, reads: [], sent: [], titles: [] };
    this.windows.set(id, { at: opening, scope, opened: false });
    return scope;
  }

  /**
   * A Window's head is whole the moment it opens. The head is the first part when that is a Person or a title Text,
   * and the small Texts at the start or right after it: each reads the row or config, never a fetch. The first part
   * is the content's root, or the first child of a root Section that has no title. A title Text is that first part
   * or it is no title.
   */
  private checkWindow(opening: ts.JsxOpeningLikeElement, node: PageNode, scope: WindowScope): void {
    const root = node.row;
    if (!root) this.fail(opening, "missing_template", "<Window> needs its content. Write {(row) => <Section>…</Section>} as its child. The row is the one that was pressed.");
    const parts = root.t === "Section" && !root.p?.title ? (root.c ?? []).filter(isPageNode) : [root];
    const first = parts[0];
    for (const title of scope.titles) {
      if (title !== first) this.fail(this.where.get(title) ?? opening, "window_title_first", WINDOW_TITLE_FIRST);
    }
    const head: PageNode[] = [];
    let next = 0;
    if (first && (first.t === "Person" || (first.t === "Text" && first.p?.title))) {
      head.push(first);
      next = 1;
    }
    for (; next < parts.length; next++) {
      const part = parts[next]!;
      if (part.t !== "Text" || this.literalProp(part, "size") !== "sm") break;
      head.push(part);
    }
    const fetched = head.find(readsData);
    if (fetched) this.fail(this.where.get(fetched) ?? opening, "window_head_data", WINDOW_HEAD);
  }

  /** A Table's row has room for two Buttons. A third still shows and the row gets wide, so it is a warning, said once. */
  private checkRowButtons(opening: ts.JsxOpeningLikeElement, node: PageNode): void {
    const buttons: PageNode[] = [];
    const walk = (part: PageNode): void => {
      if (part.t === "Button") {
        buttons.push(part);
        return;
      }
      for (const child of part.c ?? []) if (isPageNode(child)) walk(child);
    };
    if (node.row) walk(node.row);
    const third = buttons[2];
    if (third) this.warn(this.where.get(third) ?? opening, "row_buttons", "A Table row has room for two buttons. Put the rest in the row's window, or use a List. For example, put the extra Button in <Window id=\"member\" title=\"Member\">.");
  }

  /**
   * Once the page is read: each `opens` names a Window, a Window reads only fields that every list that opens it has
   * (when the bot declares the list's rows), and a Window nothing opens is likely a typo.
   */
  private checkWindows(): void {
    const ids = [...this.windows.keys()];
    const read = new Map<WindowScope, WindowRead>();
    const inner = new Set(this.openers.filter(opener => opener.window).map(opener => opener.id));
    for (const opener of this.openers) {
      if (this.refusedWindows.has(opener.id)) continue;
      this.attempt(() => {
        if (opener.window && inner.has(opener.window)) this.fail(opener.at, "inner_window_opens", "A window opened from a window can't open a third. Put what it would show in this window, or open it from the page.");
        const invalid = OPENS(opener.id);
        if (invalid) this.fail(opener.at, invalid.code, invalid.message);
        const found = this.windows.get(opener.id);
        if (!found) {
          this.fail(opener.at, "unknown_window", ids.length
            ? `opens="${opener.id}" names no Window on this page (have ${ids.join(", ")}). Use one of those, or write <Window id="${opener.id}" title="…">{(row) => <Section>…</Section>}</Window> inside the Page.`
            : `opens="${opener.id}" names no Window: this page has none. Write <Window id="${opener.id}" title="…">{(row) => <Section>…</Section>}</Window> inside the Page, or take opens out.`);
        }
        found.opened = true;
        let window = read.get(found.scope);
        if (!window) read.set(found.scope, window = this.windowRead(found.scope));
        // Lists of the same rows note and send the same, and rows of one schema miss the same fields: each is done once,
        // and a field the Window reads is checked once per schema, never again once it is refused.
        const rows = opener.of ? JSON.stringify([this.meta[opener.of.index]!.name, opener.of.path]) : undefined;
        if (opener.of && rows !== undefined && !window.rows.has(rows)) {
          window.rows.add(rows);
          for (const group of window.groups) {
            if (!this.noteUnchecked(opener.of.index, [...opener.of.path, "*", ...group.path], found.scope.reads[group.reads[0]!]!.node)) break;
          }
          if (window.sent.length) this.openerSends.push({ name: this.meta[opener.of.index]!.name, path: opener.of.path, sent: window.sent });
        }
        if (!opener.schema || window.schemas.has(opener.schema)) return;
        window.schemas.add(opener.schema);
        const missing: Array<{ index: number; group: ReadGroup }> = [];
        for (const group of window.groups) {
          if (group.missing) continue;
          const problem = missingField(opener.schema, group.path);
          if (!problem) continue;
          group.missing = problem;
          for (const index of group.reads) missing.push({ index, group });
        }
        missing.sort((a, b) => a.index - b.index);
        for (const { index, group } of missing) {
          const { param, path, node } = found.scope.reads[index]!;
          const { missing: field, fields } = group.missing!;
          this.attempt(() => this.fail(node, "window_field", `the Window "${opener.id}" reads ${param}.${path.join(".")}, and the rows of bot.data("${opener.data}"), which opens it, have no "${field}" (fields ${fields.length ? fields.join(", ") : "none"}). Add it to that data's rows, or fetch it in the Window with bot.data. For example, return a name field and show <Text>{row.name}</Text>.`));
        }
      });
    }
    for (const [id, found] of this.windows) {
      if (!found.opened) this.warn(found.at, "unopened_window", `nothing opens the Window "${id}". Add opens="${id}" to the Table or List whose rows open it, or take the Window out.`);
    }
  }

  /** A Window's reads grouped by field (in the order first read), and its sends, each once by path and place. */
  private windowRead(scope: WindowScope): WindowRead {
    const groups = new Map<string, ReadGroup>();
    scope.reads.forEach(({ path }, index) => {
      const key = JSON.stringify(path);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { path, reads: [] });
      group.reads.push(index);
    });
    const sent: PageRowSent[] = [];
    const places = new Set<string>();
    for (const { path, node } of scope.sent) {
      const start = node.getStart(this.file);
      const key = JSON.stringify([start, path]);
      if (places.has(key)) continue;
      places.add(key);
      sent.push({ path, value: this.rowValue(path), source: { path: this.path, ...position(this.file, start), start } });
    }
    return { groups: [...groups.values()], rows: new Set(), schemas: new Set(), sent };
  }

  private rowValue(path: PagePath): string {
    return `row${path.map(key => typeof key === "number" ? `[${key}]` : `.${key}`).join("")}`;
  }

  private recordDataSend(index: number, path: PagePath, node: ts.Node, value: string): void {
    const start = node.getStart(this.file);
    const name = this.meta[index]!.name;
    // A failed part's sends are taken back from the list but stay here: no later part sends from its place.
    const key = JSON.stringify([name, start, path]);
    if (this.sentKeys.has(key)) return;
    this.sentKeys.add(key);
    this.sentValues.push({ name, path, value, source: { path: this.path, ...position(this.file, start), start } });
  }

  private recordSend(value: PageValue, node: ts.Node, rows: readonly RowScope[]): void {
    if ("data" in value) {
      const field = value.path.map(key => typeof key === "number" ? `[${key}]` : `.${key}`).join("");
      this.recordDataSend(value.data, value.path, node, `bot.data("${this.meta[value.data]!.name}")${field}`);
    } else if ("row" in value) {
      const row = rows[rows.length - 1];
      if (row?.window) row.window.sent.push({ path: value.row, node });
      else if (row?.of) this.recordDataSend(row.of.index, [...row.of.path, "*", ...value.row], node, this.rowValue(value.row));
    }
  }

  /** Check this part's new fetches after its controls have written their first state. Dynamic values check at call time. */
  private checkFetchArgs(start: number): void {
    for (const [index, fetch] of this.data.entries()) {
      if (index < start || this.meta[index]!.live) continue;
      const declared = this.context.data?.[fetch.name];
      if (!declared) continue;
      const input: PageSchema = schemaOf(declared.input) ?? (DEFAULT_INPUT as unknown as PageSchema);
      const properties = schemaOf(input.properties) ?? {};
      const literals = Object.fromEntries(Object.entries(fetch.args).flatMap(([arg, value]) => "lit" in value ? [[arg, value.lit]] : []));
      const names = Object.keys(literals);
      if (!names.length) continue;
      // Required args may come from row/config or a viewer's controls; only the written literals check here.
      const known: PageSchema = { ...input, required: [] };
      // A whole-object enum cannot be checked until the dynamic fields have their values.
      if (names.length !== Object.keys(fetch.args).length) delete known.enum;
      const problem = jsonValueProblem(known as unknown as JsonSchema, literals);
      if (!problem) continue;
      const arg = names.find(name => [":", ".", "["].some(next => problem.startsWith(`$.${name}${next}`))) ?? names[0]!;
      const value = literals[arg];
      const kind = value === null ? "null" : Array.isArray(value) ? "a list"
        : typeof value === "string" ? "text" : typeof value === "number" ? Number.isInteger(value) ? "a whole number" : "a number"
        : typeof value === "boolean" ? "a boolean" : "an object";
      const fix = Object.hasOwn(properties, arg)
        ? `Update ${arg} in its input's properties to take ${show(value)}`
        : `Add ${arg} (${kind}) to its input's properties`;
      const controls = this.meta[index]!.controlled ? " A paged list's handler declares q, page, limit and each filter in input." : "";
      this.fail(this.meta[index]!.at, "data_input", `bot.data("${fetch.name}") sends ${arg}, and ui.data.${fetch.name}.input doesn't take it. ${fix}.${controls} For example, declare an input property like { ${arg}: { type: ${show(Array.isArray(value) ? "array" : value === null ? "null" : typeof value === "number" && Number.isInteger(value) ? "integer" : typeof value)} } }.`);
    }
  }

  /**
   * A Table or List with `paged`, `search` or `filters`. The page sends `q`, `page`, `limit` and each filter's pick
   * with the list's own args, so none of those names may be written in `bot.data(…)`, and the first state (each
   * filter's first choice, page one, the rows on a page) is written into the list's fetch here. A tab opened before
   * kit 2 then asks for page one with the right filter, and the handler never sees one of them missing.
   */
  private checkControls(name: "Table" | "List", node: PageNode, at: ReadonlyMap<string, ts.Node>, given: ReadonlySet<string>, of: DataRef): void {
    const where = at.get("of")!;
    const paged = given.has("paged");
    const data = this.meta[of.index]!.name;
    if (paged && !(of.path.length === 1 && of.path[0] === "rows")) {
      this.fail(where, "paged_rows", `a paged ${name} reads .rows. Return { rows, total } from the data handler, and end of with .rows, like of={bot.data("${data}").rows}.`);
    }
    const filters: Array<{ name: string; first?: PageLiteral }> = [];
    const written = this.literalProp(node, "filters");
    for (const entry of Array.isArray(written) ? written : []) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const filter = entry as Record<string, PageLiteral>;
      if (typeof filter.choices === "string") {
        if (of.path.at(-1) !== "rows") this.fail(where, "filter_choices_rows", 'A filter with choices from data reads .rows. Write of={bot.data("items").rows} filters={[{ name: "item", label: "Item", choices: "items" }]}.');
        this.checkDataPath(of.index, [filter.choices], at.get("filters")!);
        this.usesKit = Math.max(this.usesKit, 4);
        filters.push({ name: String(filter.name) });
        continue;
      }
      const first = Array.isArray(filter.choices) ? filter.choices[0] : undefined;
      if (typeof filter.name !== "string" || !first || typeof first !== "object" || Array.isArray(first)) continue;
      filters.push({ name: filter.name, first: (first as Record<string, PageLiteral>).value ?? null });
    }
    const args = this.data[of.index]!.args;
    for (const sent of SENT_NAMES) {
      if (!Object.hasOwn(args, sent)) continue;
      const value = args[sent]!;
      if (sent === "limit" && paged) {
        const rows = "lit" in value && typeof value.lit === "number" && Number.isInteger(value.lit) && value.lit >= 1 && value.lit <= PAGE_LIMITS.rows ? value.lit : 10;
        this.fail(where, "controlled_limit", `The page sends limit itself. Write limit={${rows}} on the ${name}.`);
      }
      this.fail(where, "controlled_arg", `q, page and limit are names the page keeps for a ${name} with paged, search or filters. Take ${sent} out of bot.data's args, or give it another name. For example, write bot.data("rows", { view: "all" }).`);
    }
    for (const filter of filters) {
      if (Object.hasOwn(args, filter.name)) {
        this.fail(at.get("filters")!, "filter_arg", `the filter "${filter.name}" is also written in bot.data's args, and the filter's pick is what the page sends. Take ${filter.name} out of the args, or give the filter another name. For example, keep the choice in filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}.`);
      }
    }
    const write = (key: string, value: PageLiteral) => { Object.defineProperty(args, key, { value: { lit: value }, enumerable: true, writable: true, configurable: true }); };
    for (const filter of filters) if (filter.first !== undefined) write(filter.name, filter.first);
    if (paged) {
      const limit = this.literalProp(node, "limit");
      const rows = typeof limit === "number" ? limit : PAGE_LIMITS.pageRows;
      // Always written on a paged list, so the renderer and the fetch read one number.
      if (!given.has("limit")) node.p!.limit = { lit: rows };
      write("page", 1);
      write("limit", rows);
    }
    // What the bot declares, when the compiler has it: the runtime refuses an arg its input doesn't list.
    const declared = this.context.data && Object.hasOwn(this.context.data, data) ? this.context.data[data] : undefined;
    const input = declared ? schemaOf(declared.input) ?? DEFAULT_INPUT : undefined;
    if (input && input.type === "object") {
      const listed = schemaOf(input.properties) ?? {};
      const sends = [...(given.has("search") ? ["q"] : []), ...filters.map(filter => filter.name), ...(paged ? ["page", "limit"] : [])];
      const missing = sends.filter(key => !Object.hasOwn(listed, key));
      if (missing.length) {
        this.warn(where, "controls_input", `bot.data("${data}")'s input doesn't list ${missing.join(", ")}, which this ${name} sends. The call would be refused. Add ${missing.length === 1 ? "it" : "them"} to the input's properties in ui.data, and leave ${missing.length === 1 ? "it" : "them"} out of required. For example, add { q: { type: "string" } } to properties.`);
      }
    }
    const fields = paged ? schemaOf(this.meta[of.index]!.output?.properties) : undefined;
    if (fields) {
      const rows = schemaOf(fields.rows);
      if (rows && rows.type !== "array") {
        this.warn(where, "paged_rows_type", `a paged ${name} reads rows as a list. Make rows { type: "array", items: {…} } in bot.data("${data}")'s output.`);
      }
      const total = schemaOf(fields.total);
      if (total && total.type !== "number" && total.type !== "integer") {
        this.warn(where, "paged_total_type", `total is how many rows there are in all, a number. Make total { type: "integer" } in bot.data("${data}")'s output.`);
      }
    }
  }

  /** `fact` and `tone` on a Section: a fact is a title over one part, and a box with a tone holds words, links and buttons. */
  private checkSection(opening: ts.JsxOpeningLikeElement, node: PageNode, at: ReadonlyMap<string, ts.Node>, given: ReadonlySet<string>, rows: readonly RowScope[], children: boolean): void {
    const parts = (node.c ?? []).filter(isPageNode);
    if (children && given.has("columns") && parts.length === 1 && parts[0]!.t === "List" && parts[0]!.p?.reorder) {
      this.fail(at.get("columns")!, "reorder_cards", 'reorder works on a list of rows, not cards. Take out columns, or order the cards with a number field.');
    }
    if (given.has("fold")) {
      if (given.has("fact") || given.has("tone")) this.fail(at.get("fold")!, "fold_conflict", 'A fold has no fact or tone. Write <Section title="Rules" fold>.');
      const title = node.p?.title;
      if (!title || ("lit" in title && typeof title.lit === "string" && !title.lit.trim())) {
        this.fail(at.get("fold")!, "fold_title", 'A fold needs a title. Write <Section title="Rules" fold>, or title={row.question} in a row.');
      }
    }
    if (given.has("icon")) {
      if (given.has("fact")) this.fail(at.get("icon")!, "icon_fact", 'A fact has no icon. Write <Section title="Members" icon="users"> without fact.');
      const title = node.p?.title;
      if (!title || ("lit" in title && typeof title.lit === "string" && !title.lit.trim())) {
        this.fail(at.get("icon")!, "icon_title", 'A Section with an icon needs a title. Write <Section title="Members" icon="users">.');
      }
    }
    if (given.has("fact")) {
      const title = node.p?.title;
      if (!title || ("lit" in title && typeof title.lit === "string" && !title.lit.trim())) {
        this.fail(opening, "fact_title", "A fact needs a title. It is the label. <Section title=\"Joined\" fact>.");
      }
      if (given.has("columns")) this.fail(at.get("columns")!, "fact_columns", "A fact has no columns. Put the facts in a Section with columns. Write <Section columns={2}> around the facts.");
      if (given.has("tone")) this.fail(at.get("tone")!, "fact_tone", "A fact has no tone. Put the tone on the Text inside. Write <Text tone=\"warning\">Check this.</Text> inside the fact.");
      if (given.has("description")) this.fail(at.get("description")!, "fact_description", "A fact is a title and one part. Leave description out. Write <Section title=\"Joined\" fact><Text>Today</Text></Section>.");
      if (!children) return;
      const other = parts.find(part => !FACT_PARTS.has(part.t));
      if (other) this.fail(this.where.get(other) ?? opening, "fact_child", "A fact holds a Text, Tag, DiscordLink or Person. A Button goes after the fact, not in it. Write <Section title=\"Status\" fact><Tag text=\"Ready\" /></Section>.");
      const second = parts[1];
      if (parts.length !== 1) this.fail((second && this.where.get(second)) ?? opening, "fact_count", "A fact holds one part. For more, use a Section without fact. Write <Section title=\"Details\"><Text>First</Text><Text>Second</Text></Section>.");
      return;
    }
    if (!given.has("tone")) return;
    if (given.has("columns")) this.fail(at.get("columns")!, "tone_columns", "A Section with a tone has no columns. Take columns out. Write <Section tone=\"warning\"><Text>Check this.</Text></Section>.");
    if (rows.length && !rows[rows.length - 1]!.window) this.fail(at.get("tone")!, "tone_row", "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text. Write <Text tone=\"warning\">Check this.</Text>.");
    if (!children) return;
    const other = parts.find(part => !TONED_PARTS.has(part.t));
    if (other) this.fail(this.where.get(other) ?? opening, "tone_child", `A Section with a tone holds Text, DiscordLink and Button. Put <${other.t}> after the Section. For example, write <Section tone="warning"><Text>Check this.</Text></Section>.`);
  }

  /**
   * `<Text title>` is a window's title: a Button's, or a Window's when it is the Window's first part (checked once the
   * Window is read). The window draws it its own way, so it takes no look of its own.
   */
  private checkTitle(parent: Component | undefined, at: ReadonlyMap<string, ts.Node>, given: ReadonlySet<string>, node: PageNode, rows: readonly RowScope[]): void {
    if (parent !== "Button") {
      // In a Window's own row, not in the row of a list inside it.
      const scope = rows.length === 1 ? rows[0]!.window : undefined;
      if (!scope) this.fail(at.get("title")!, "title_place", TITLE_PLACE);
      scope.titles.push(node);
    }
    for (const prop of ["tone", "size", "format", "quote", "spoiler"]) {
      if (given.has(prop)) this.fail(at.get(prop)!, "title_prop", `a title Text takes no ${prop}. The window styles its title. Take ${prop} out. Write <Text title>Details</Text>.`);
    }
  }

  /** A Field's rules that need two of its props: a text Field's `max` counts characters, and a Field that can hide is never a must. */
  private checkField(node: PageNode, at: ReadonlyMap<string, ts.Node>, given: ReadonlySet<string>): void {
    const type = String(this.literalProp(node, "type"));
    if (KIT3_FIELD_TYPES.includes(type)) this.usesKit = Math.max(this.usesKit, 3);
    const name = this.literalProp(node, "name");
    if (typeof name === "string" && RESERVED.has(name)) this.fail(at.get("name")!, "field_reserved", `a Field can't be named "${name}". Give it another name, like "reason".`);
    const max = this.literalProp(node, "max");
    if (["color", "emoji", "time"].includes(type)) this.usesKit = Math.max(this.usesKit, 4);
    if (type === "picture") this.usesKit = Math.max(this.usesKit, 5);
    if (given.has("multiple")) {
      if (type === "text") this.usesKit = Math.max(this.usesKit, 4);
      if (!["text", "select", ...PICKER_TYPES].includes(type)) this.fail(at.get("multiple")!, "field_multiple", 'multiple is for text, select, channel, role or member Fields. Write <Field name="roles" label="Roles" type="role" multiple />.');
      if (max !== undefined && !(typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= (type === "text" ? 500 : 25))) {
        this.fail(at.get("max")!, "field_multiple_max", `max with multiple is a whole number from 1 to ${type === "text" ? 500 : 25}.${type === "text" ? " Keep words short so the list fits the 32 KiB save." : ""} Write max={5}, or leave max out for 25.`);
      }
    }
    if (given.has("channelTypes") && type !== "channel") this.fail(at.get("channelTypes")!, "field_channel_types", 'channelTypes is for a channel Field. Write type="channel" channelTypes={["text"]}, or leave channelTypes out.');
    if (this.literalProp(node, "type") === "text" && !given.has("multiple") && max !== undefined && !(typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= TEXT_FIELD_MAX)) {
      this.fail(at.get("max")!, "field_text_max", `max on a text Field is the most characters. A whole number from 1 to 4,000, not ${show(max)}. Write max={500}.`);
    }
    if (type === "color") {
      const value = this.literalProp(node, "default");
      if (typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)) node.p!.default = { lit: parseInt(value.slice(1), 16) };
      else if (value !== undefined && !(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffff)) this.fail(at.get("default")!, "color_default", 'A color default is an integer from 0 to 16777215 or six hex digits. Write default="#5865f2" or default={5793266}.');
    }
    const value = this.literalProp(node, "default");
    if (value !== undefined && type === "text" && given.has("multiple") && (!Array.isArray(value) || value.length > (typeof max === "number" ? max : 25)
      || value.some(word => typeof word !== "string" || [...word].length < 1 || [...word].length > 100) || new Set(value).size !== value.length)) {
      this.fail(at.get("default")!, "chips_default", 'A chips default is a list of different words of 1 to 100 characters, within max. Write default={["hello", "welcome"]} max={25}.');
    }
    if (value !== undefined && type === "time" && !pageTime(value)) this.fail(at.get("default")!, "time_default", 'A time default uses HH:MM in 24-hour time. Write default="18:30".');
    if (value !== undefined && type === "emoji" && !pageEmoji(value)) this.fail(at.get("default")!, "emoji_default", 'An emoji default is one emoji or a custom emoji. Write default="🇺🇸" or default="<:party:123456789012345678>".');
    if (value !== undefined && type === "picture" && typeof value !== "string") this.fail(at.get("default")!, "picture_default", 'A picture default is a picture id string, or empty. Write default={bot.data("welcome").banner}, or leave default out.');
    if (type === "duration") {
      for (const prop of ["min", "max", "default"]) {
        const value = this.literalProp(node, prop);
        if (value !== undefined && !(typeof value === "number" && Number.isInteger(value) && value >= 0)) {
          this.fail(at.get(prop)!, "duration_value", `A duration is 0 or more whole milliseconds. Write ${prop}={60000} for one minute.`);
        }
      }
      const min = this.literalProp(node, "min");
      const value = this.literalProp(node, "default");
      if (typeof min === "number" && typeof max === "number" && min > max) this.fail(at.get("max")!, "duration_bounds", 'A duration\'s max must be at least min. Write min={0} max={60000} for up to one minute.');
      if (typeof value === "number" && ((typeof min === "number" && value < min) || (typeof max === "number" && value > max))) {
        this.fail(at.get("default")!, "duration_default", 'A duration\'s default must be within min and max. Write min={0} max={60000} default={30000}.');
      }
    }
    if ((given.has("when") || given.has("unless")) && this.literalProp(node, "required") === true) {
      this.fail(at.get("required")!, "hidden_required", "a Field that can be hidden can't be required. Check it in the method. Leave required out. For example, write <Field name=\"note\" label=\"Note\" type=\"text\" when={row.needs_note} />.");
    }
  }

  private checkSubmits(node: PageNode): void {
    const submits = (node.c ?? []).filter(isPageNode).filter(child => child.t === "Submit");
    const methods = new Set([this.literalProp(node, "action")]);
    for (const [index, submit] of submits.entries()) {
      const at = this.where.get(submit)!;
      if (index === 2) this.fail(at, "submit_count", 'A Form has at most two Submits. Keep two, like <Submit action={bot.method("post")} label="Save and post" />, and move other actions to another Form.');
      const method = this.literalProp(submit, "action");
      if (methods.has(method)) this.fail(at, "submit_method", 'Each action in a Form needs its own method. Write <Submit action={bot.method("saveAndPost")} label="Save and post" /> beside the Form\'s save action.');
      methods.add(method);
    }
  }

  private checkPickerAccess(node: PageNode): void {
    for (const method of node.t === "Form" ? formActions(node) : [String(this.literalProp(node, "action"))]) {
      this.methodCallers.push({ method, part: node.t, reorder: false,
        lists: (node.c ?? []).filter(isPageNode).filter(child => child.t === "FieldList").map(child => String(this.literalProp(child, "name"))),
        source: { path: this.path, ...position(this.file, this.where.get(node)!.getStart(this.file)) } });
      const args = node.p?.args;
      if (args && "args" in args) for (const name of Object.keys(args.args)) {
        // Forms write their fields over args. Button windows give args precedence and refuse the overlap.
        const overwritten = node.t === "Form" && (node.c ?? []).some(child => isPageNode(child) && (child.t === "Field" || child.t === "FieldList") && this.literalProp(child, "name") === name);
        this.methodArgs.push({ method, name, part: node.t, ...(overwritten ? { overwritten: true } : {}), source: { path: this.path, ...position(this.file, this.where.get(node)!.getStart(this.file)) } });
      }
      if (node.t === "Switch") {
        this.methodFields.push({ method, name: String(this.literalProp(node, "name") ?? "on"), type: "boolean", multiple: false, checked: true, part: "Switch",
          source: { path: this.path, ...position(this.file, this.where.get(node)!.getStart(this.file)) } });
        return;
      }
      const controllers = new Set<string>();
      const collectControllers = (group: PageNode, prefix = ""): void => {
        for (const field of (group.c ?? []).filter(isPageNode)) {
          const condition = this.literalProp(field, "showIf");
          if (condition && typeof condition === "object" && !Array.isArray(condition) && typeof condition.key === "string") controllers.add(prefix + condition.key);
          if (field.t === "FieldList") collectControllers(field, `${this.literalProp(field, "name")}[].`);
        }
      };
      collectControllers(node);
      const visit = (field: PageNode, prefix: string): void => {
        if (field.t !== "Field" && field.t !== "FieldList") return;
        if (ADMIN_FIELD_TYPES.includes(String(this.literalProp(field, "type"))) && this.context.methods?.[method]?.access === "member") {
          this.fail(this.where.get(field)!, "picker_access", `Channel, role, member and picture Fields are only for admins, and bot.method("${method}") has access "member". Give the method { access: "guildAdmin" }. For members, write <Field name="choice" label="Choice" type="text" /> and check it in the method.`);
        }
        const name = prefix + String(this.literalProp(field, "name"));
        const type = field.t === "FieldList" ? "FieldList" : String(this.literalProp(field, "type"));
        this.methodFields.push({ method, name, type, multiple: this.literalProp(field, "multiple") === true,
          ...(field.p?.showIf ? { hides: true } : {}),
          ...(prefix || field.t === "FieldList" || controllers.has(name) ? { checked: true, part: field.t } : {}),
          source: { path: this.path, ...position(this.file, this.where.get(field)!.getStart(this.file)) } });
        if (field.t === "FieldList") for (const child of (field.c ?? []).filter(isPageNode)) visit(child, `${name}[].`);
      };
      for (const field of (node.c ?? []).filter(isPageNode)) visit(field, "");
    }
  }

  private checkChart(node: PageNode, at: ReadonlyMap<string, ts.Node>): void {
    const kind = this.literalProp(node, "kind");
    const y = this.literalProp(node, "y");
    if (kind === "donut") this.usesKit = Math.max(this.usesKit, 3);
    if (kind === "donut" && Array.isArray(y)) this.fail(at.get("y")!, "donut_series", 'A donut reads one value field. Write y="entries" without a list.');
    if (node.p?.stacked && kind !== "bar") this.fail(at.get("stacked")!, "stacked_kind", 'stacked is for a bar chart. Write kind="bar" y={["joined", "left"]} stacked.');
    if (node.p?.stacked && (!Array.isArray(y) || y.length < 2)) this.fail(at.get("y")!, "stacked_series", 'A stacked bar chart reads 2 to 4 series. Write y={["joined", "left"]} stacked.');
    const names = this.literalProp(node, "names");
    if (names && typeof names === "object" && !Array.isArray(names)) {
      if (kind === "donut") this.fail(at.get("names")!, "chart_names_donut", 'A donut names its slices with x. Remove names. For example, write <Chart of={bot.data("entries")} kind="donut" x="name" y="count" />.');
      const fields = typeof y === "string" ? [y] : Array.isArray(y) ? y.filter((field): field is string => typeof field === "string") : [];
      for (const key of Object.keys(names)) if (!fields.includes(key)) {
        this.fail(at.get("names")!, "chart_names_key", `The names key ${show(key)} is not in y. The y fields are ${list(fields)}. Use one of those fields. For example, write names={{ ${show(fields[0])}: "Total" }}.`);
      }
    }
  }

  /** Read fixed series labels without accepting data, settings or expressions as their words. */
  private readChartNames(attribute: ts.JsxAttribute): PageProp {
    const initializer = attribute.initializer;
    const expression = initializer && ts.isJsxExpression(initializer) && initializer.expression;
    const object = expression && this.unwrap(expression);
    if (!object || !ts.isObjectLiteralExpression(object)) {
      this.fail(attribute, "chart_names_object", 'names is a literal object from y fields to fixed words. Write y="warns" names={{ warns: "Warnings" }}.');
    }
    const names: Record<string, PageLiteral> = {};
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) this.fail(property, "spread", NO_SPREAD);
      if (!ts.isPropertyAssignment(property)) this.fail(property, "chart_names_object", 'Each names entry has a y field and fixed words. Write y="warns" names={{ warns: "Warnings" }}.');
      const key = this.propertyName(property.name);
      if (Object.hasOwn(names, key)) this.fail(property, "duplicate_key", `The names key ${show(key)} is written twice. Write each key once, like names={{ ${show(key)}: "Warnings" }}.`);
      const words = this.unwrap(property.initializer);
      if (!ts.isStringLiteral(words) || !words.text.trim() || words.text.length > 40) {
        this.fail(property.initializer, "chart_names_words", `Each names value is 1 to 40 characters of fixed words. Write names={{ ${show(key)}: "Warnings" }}.`);
      }
      Object.defineProperty(names, key, { value: words.text, enumerable: true, writable: true, configurable: true });
    }
    return { lit: names };
  }

  /**
   * A Button's children are its window: what it shows and asks before it acts. A tab opened before kit 2 never looks
   * at them, so the Button must ask with `confirm` there too, or one click would run it.
   */
  private checkButton(opening: ts.JsxOpeningLikeElement, node: PageNode, given: ReadonlySet<string>): void {
    const args = node.p?.args;
    const sent = args && "args" in args ? args.args : {};
    const confirm = this.literalProp(node, "confirm");
    const asks = typeof confirm === "string" && !!confirm.trim();
    if (given.has("submit") && !asks) this.fail(opening, "submit_confirm", 'submit names the button in the window confirm opens. Write confirm too. For example, write confirm="Save these changes?" submit="Save".');
    const parts = (node.c ?? []).filter(isPageNode);
    if (!parts.length) {
      if (this.literalProp(node, "tone") === "danger" && !asks) {
        this.warn(opening, "danger_confirm", "A red button asks first. Add confirm=\"…\", one sentence that says what happens.");
      }
      return;
    }
    // A confirm of a button's bare words ("Save") is not refused: pages from kits 2 and 3 wrote it that way, and the
    // renderer draws such words as the window's button, not as a sentence (bareConfirm in actions.tsx).
    this.usesKit = Math.max(this.usesKit, 2);
    if (!asks) this.fail(opening, "button_confirm", "a Button with parts inside needs confirm. Add confirm=\"…\", one sentence that says what happens.");
    if (parts.length > WINDOW_PART_LIMIT) {
      this.fail(this.where.get(parts[WINDOW_PART_LIMIT]!) ?? opening, "button_parts", `a Button's window holds ${WINDOW_PART_LIMIT} parts at most, not ${parts.length}. Put the rest on the page or in a Window. For example, move <Text>Details</Text> to a Section on the page.`);
    }
    const fields = parts.filter(part => part.t === "Field");
    if (fields.length > 5 || parts.length > 8) this.usesKit = Math.max(this.usesKit, 4);
    if (fields.length > PAGE_LIMITS.windowFields) {
      this.fail(this.where.get(fields[PAGE_LIMITS.windowFields]!) ?? opening, "button_fields", `a Button's window has ${PAGE_LIMITS.windowFields} fields at most, not ${fields.length}. Ask for less, or use a Form on the page. For example, use <Form action={bot.method("save")}> for the fields.`);
    }
    const names = new Set<string>();
    for (const field of fields) {
      const name = this.literalProp(field, "name");
      if (typeof name !== "string") continue;
      const at = this.where.get(field) ?? opening;
      if (Object.hasOwn(sent, name)) {
        this.fail(at, "field_arg", `the field "${name}" has the name of one of the Button's args, and args win. The field would never be sent. Give the field another name. For example, write name="reason" on the Field.`);
      }
      if (names.has(name)) this.fail(at, "duplicate_field", `two fields in one window are named "${name}". Give each its own name. For example, use name="reason" and name="note".`);
      names.add(name);
    }
    const titles = parts.filter(part => part.t === "Text" && part.p?.title);
    if (titles.length > 1) this.fail(this.where.get(titles[1]!) ?? opening, "duplicate_title", "a Button's window has one title. Make the second a plain <Text>.");
  }

  /** A DiscordLink goes to one place and has one kind of words: a plain `label`, or a `name` drawn as a mention. */
  private checkDiscordLink(opening: ts.JsxOpeningLikeElement, given: ReadonlySet<string>): void {
    if (given.has("label") && given.has("name")) {
      this.fail(opening, "link_words", "a DiscordLink has a label or a name, not both. Keep name for a #mention or @mention, or label for a plain link. For example, write <DiscordLink channel={row.channel_id} label=\"Open\" />.");
    }
    if (!given.has("label") && !given.has("name")) {
      this.fail(opening, "link_label", "a DiscordLink needs a label or a name. Write label=\"Open the message\", or name={row.channel_name} for a #mention.");
    }
    if (given.has("channel") && given.has("user")) this.fail(opening, "link_target", "a DiscordLink goes to a channel or to a user, not both. Write two DiscordLinks. For example, write <DiscordLink channel={row.channel_id} label=\"Channel\" /> and <DiscordLink user={row.user_id} label=\"Person\" />.");
    if (given.has("message") && !given.has("channel")) this.fail(opening, "link_channel", "a DiscordLink's message needs its channel. Add channel={row.channel_id}.");
    if (!given.has("channel") && !given.has("user")) this.fail(opening, "link_target", "a DiscordLink needs channel={…} (and message={…} for one message) or user={…}.");
  }

  /** `when={value}`: the part shows only while the value is something. Fixed words would show it always or never. */
  private readWhen(component: Component, parent: Component | undefined, attribute: ts.JsxAttribute, rows: readonly RowScope[]): { value: PageValue; unless: boolean } {
    if (component === "Field" && parent === "FieldList") this.fail(attribute, "field_list_when", 'Inside a FieldList, use showIf on a Field. Write showIf={{ key: "enabled", equals: true }} after a boolean Field named "enabled".');
    const directUnless = attribute.name.getText(this.file) === "unless";
    const words = (message: string) => directUnless ? message.replaceAll("when", "unless") : message;
    const refused = NO_WHEN[component];
    if (refused) this.fail(attribute, "when_part", words(refused));
    const initializer = attribute.initializer;
    if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) this.fail(attribute, "when_value", words(WHEN_VALUE));
    if (ts.isSpreadElement(initializer.expression)) this.fail(initializer.expression, "spread", NO_SPREAD);
    let expression = initializer.expression;
    let unless = directUnless;
    if (!directUnless && ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.ExclamationToken) {
      unless = true;
      expression = expression.operand;
      if (ts.isPrefixUnaryExpression(expression) || ts.isParenthesizedExpression(expression)) this.fail(expression, "compute", COMPUTE);
    }
    const value = this.value(expression, rows);
    if ("lit" in value) this.fail(attribute, "when_value", words(WHEN_VALUE));
    if (component === "Field" && "data" in value) {
      this.fail(attribute, "field_when_data", words("a Field's when reads the row or config, not bot.data. The window must know it the moment it opens. Return the yes or no in the row, like when={row.gives_strike}."));
    }
    if (component === "Field" && parent === "Form") this.usesKit = Math.max(this.usesKit, 4);
    return { value, unless };
  }

  private readProp(component: Component, name: string, spec: PropRule, attribute: ts.JsxAttribute, rows: readonly RowScope[]): PageProp {
    if (component === "Chart" && name === "names") return this.readChartNames(attribute);
    const initializer = attribute.initializer;
    if (spec.form === "bare") {
      // Written with no value, and only so: `quote={false}` would be a prop that does nothing.
      if (initializer) this.fail(attribute, "bare_prop", `${name} takes no value. Write ${spec.write}.`);
      return { lit: true };
    }
    if (!initializer) {
      // A bare prop is `true`: <Table numbered />.
      if (spec.form !== "literal") this.fail(attribute, "prop_value", `<${component}>'s ${name} needs ${requiredForm(spec)}. For example, write ${name}={${requiredExample(spec, name)}}.`);
      const check = spec.check?.(true);
      if (check) this.fail(attribute, check.code, check.message);
      return { lit: true };
    }
    if (ts.isStringLiteral(initializer)) {
      if (spec.form === "method") this.fail(initializer, "method_action", `Write ${name}={bot.method(${JSON.stringify(initializer.text)})}.`);
      if (spec.form === "data" || spec.form === "args") {
        this.fail(initializer, "prop_form", `<${component}>'s ${name} is ${requiredForm(spec)}, not text in quotes. Write ${name}={${requiredExample(spec, name)}}.`);
      }
      if (spec.notFixed) this.fail(initializer, "prop_dynamic", spec.notFixed);
      const check = spec.check?.(initializer.text);
      if (check) this.fail(initializer, check.code, check.message);
      return { lit: initializer.text };
    }
    if (ts.isJsxElement(initializer) || ts.isJsxSelfClosingElement(initializer) || ts.isJsxFragment(initializer)) {
      this.fail(attribute, "prop_component", `<${component}>'s ${name} is a value, not a component. A component goes among the page's children. For example, write <Text>Hello</Text> in a Section.`);
    }
    const expression = initializer.expression;
    if (!expression) this.fail(initializer, "prop_value", `<${component}>'s ${name} needs ${requiredForm(spec)}. For example, write ${name}={${requiredExample(spec, name)}}.`);
    if (ts.isSpreadElement(expression)) this.fail(expression, "spread", NO_SPREAD);
    switch (spec.form) {
      case "value": {
        const value = this.value(expression, rows);
        if ("lit" in value) {
          if (spec.notFixed) this.fail(expression, "prop_dynamic", spec.notFixed);
          const check = spec.check?.(value.lit);
          if (check) this.fail(expression, check.code, check.message);
        }
        return value;
      }
      case "data": {
        const value = this.value(expression, rows);
        if (!("data" in value)) this.fail(expression, "prop_data", `<${component}>'s ${name} is a data result. Write bot.data("name"), not ${show(expression.getText(this.file))}.`);
        return value;
      }
      case "method":
        return { lit: this.method(expression) };
      case "args":
        return { args: this.args(expression, rows) };
      case "literal": {
        const literal = this.literal(expression);
        if (literal === undefined) this.fail(expression, "prop_literal", spec.fixed ?? `<${component}>'s ${name} is a literal (text, a number, true, false, null, a list or an object), not an expression. Write a fixed value, like ${name}={${requiredExample(spec, name)}}.`);
        const check = spec.check?.(literal);
        if (check) this.fail(expression, check.code, check.message);
        return { lit: literal };
      }
    }
  }

  private readChildren(element: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment, name: Component, children: Children, node: PageNode, rows: readonly RowScope[], of: DataRef | undefined, rowSchema: PageSchema | undefined, depth: number, windowScope?: WindowScope, inheritedMethod?: string): void {
    const items: Array<PageNode | PageValue> = [];
    for (const child of ts.isJsxElement(element) || ts.isJsxFragment(element) ? element.children : []) {
      if (ts.isJsxText(child)) {
        const value = cleanText(child.text);
        if (!value) continue;
        if (children !== "text") this.fail(child, "text_child", `text belongs inside <Text>…</Text>. <${name}> holds components.`);
        items.push({ lit: value });
        continue;
      }
      if (ts.isJsxExpression(child)) {
        if (!child.expression) continue;
        if (ts.isSpreadElement(child.expression)) this.fail(child, "spread", NO_SPREAD);
        if (ts.isArrowFunction(this.unwrap(child.expression))) {
          if (children !== "list" && children !== "table" && children !== "row") this.fail(child, "template_place", TEMPLATE_ONLY);
          if (node.row) this.fail(child, "duplicate_template", `<${name}> has one (row) => <…> template. Write one template, like {(row) => <Section><Text>{row.name}</Text></Section>}.`);
          node.row = this.attempt(() => this.readTemplate(child.expression!, rows, of, rowSchema, name, depth + 1, windowScope));
          if (!node.row || this.incomplete.has(node.row)) this.incomplete.add(node);
          continue;
        }
        if (children !== "text") this.fail(child, "value_child", `a value belongs inside <Text>…</Text>. <${name}> holds components.`);
        items.push(this.value(child.expression, rows));
        continue;
      }
      if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
        if (children === "text") this.fail(child, "text_component", "Text shows text and values only. A component goes in a Section. Write <Section><Text>Hello</Text></Section>.");
        if (children === "row") this.fail(child, "window_template", "a Window's content is one template. Write <Window id=\"member\" title=\"Member\">{(row) => <Section>…</Section>}</Window>. The row is the one that was pressed.");
        if (children !== "content" && children !== "fields" && children !== "tabs" && children !== "window") this.fail(child, "component_child", `<${name}> holds no components. ${children === "none" ? "It is a leaf" : "Its child is its (row) => <…> template"}. Put a Text beside it, like <Text>Details</Text>.`);
        const method = this.literalProp(node, "action") ?? inheritedMethod;
        const part = this.attempt(() => this.readElement(child, name, rows, depth + 1, typeof method === "string" ? method : undefined));
        if (part) items.push(part);
        if (!part || this.incomplete.has(part)) this.incomplete.add(node);
        continue;
      }
      if (ts.isJsxFragment(child)) this.fail(child, "fragment", "a fragment (<>) isn't a @camel/ui component. Wrap its children in <Section> or <Tabs>. For example, write <Section><Text>Hello</Text></Section>.");
    }
    if (items.length) node.c = items;
  }

  private readTemplate(expression: ts.Expression, rows: readonly RowScope[], of: DataRef | undefined, rowSchema: PageSchema | undefined, container: Component, depth: number, windowScope?: WindowScope): PageNode {
    const arrow = this.unwrap(expression);
    if (!ts.isArrowFunction(arrow)) this.fail(arrow, "template_place", TEMPLATE_ONLY);
    if (arrow.modifiers?.length) this.fail(arrow, "template_async", "a template isn't async. Write (row) => <…>.");
    if (arrow.parameters.length !== 1) this.fail(arrow, "template_parameter", "a template has one row. (row) => <…>.");
    const parameter = arrow.parameters[0]!;
    if (!ts.isIdentifier(parameter.name)) this.fail(parameter.name, "template_parameter", "a template's row is a plain name. (row) => <…>.");
    if (parameter.name.text === "bot" || parameter.name.text === "config") {
      this.fail(parameter, "template_reserved", `a template's row can't be called ${parameter.name.text}. That name belongs to the page. Write (row) => <…>.`);
    }
    if (parameter.type || parameter.questionToken || parameter.dotDotDotToken || parameter.initializer) {
      this.fail(parameter, "template_parameter", "a template's row is a plain name, without a type or a default. (row) => <…>.");
    }
    if (arrow.type) this.fail(arrow.type, "template_return", "a template writes (row) => <…>, without a return type.");
    if (ts.isBlock(arrow.body)) this.fail(arrow.body, "template_body", "a template is one component. (row) => <Section>…</Section>.");
    const body = this.unwrap(arrow.body);
    if (!ts.isJsxElement(body) && !ts.isJsxSelfClosingElement(body) && !ts.isJsxFragment(body)) this.fail(body, "template_body", "a template is one component. (row) => <Section>…</Section>.");
    const scope: RowScope = { param: parameter.name.text, name: of ? this.meta[of.index]!.name : "", output: rowSchema, ...(windowScope ? { window: windowScope } : {}), ...(of ? { of } : {}) };
    if (!ts.isJsxFragment(body)) return this.readElement(body, container, [...rows, scope], depth);
    if (++this.parts > PAGE_LIMITS.nodes || depth >= PAGE_LIMITS.depth) this.fail(body, "fragment_limits", 'This fragment makes the page too large or too deeply nested. Move its parts to another page, like ui/details.tsx.');
    // A fragment is exactly the untitled Section it abbreviates, without requiring a Section import.
    const section: PageNode = { t: "Section", p: {} };
    this.where.set(section, body);
    this.readChildren(body, "Section", "content", section, [...rows, scope], undefined, undefined, depth);
    return section;
  }

  /** A value: a literal, `config.KEY`, `bot.data(...)` and its fields, or the row and its fields. */
  private value(expression: ts.Expression, rows: readonly RowScope[]): PageValue {
    const node = this.unwrap(expression);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) this.fail(node, "template_place", TEMPLATE_ONLY);
    const literal = this.literal(node);
    if (literal !== undefined) return { lit: literal };
    const chain = this.chain(node);
    if (!chain) {
      if (ts.isIdentifier(node)) {
        if (node.text === "config") {
          this.requireImport("config", node);
          this.fail(node, "config_path", CONFIG_ONE_KEY);
        }
        const row = this.rowOf(rows, node.text);
        if (row) {
          this.readRow(rows, row, [], node);
          return { row: [] };
        }
      }
      if (ts.isCallExpression(node)) return { data: this.dataCall(node, rows), path: [] };
      this.fail(node, "compute", COMPUTE);
    }
    const { base, path } = chain;
    if (ts.isIdentifier(base)) {
      if (base.text === "config") {
        this.requireImport("config", base);
        if (path.length !== 1 || typeof path[0] !== "string") this.fail(base, "config_path", CONFIG_ONE_KEY);
        return { config: this.configKey(path[0]!, base) };
      }
      const row = this.rowOf(rows, base.text);
      if (row) {
        this.readRow(rows, row, path, base);
        this.checkRowPath(row, path, base);
        return { row: path };
      }
      // A variable, an operator's result, a hook: the page can't compute.
      this.fail(base, "compute", COMPUTE);
    }
    if (ts.isCallExpression(base)) {
      const index = this.dataCall(base, rows);
      this.checkDataPath(index, path, base);
      return { data: index, path };
    }
    this.fail(base, "compute", COMPUTE);
  }

  /**
   * A read of a row. A value is `{ row: path }` with no "which row", so a part reads the row of the template it is
   * right inside: a list's template inside a Window can't reach the Window's row. What a Window reads of its row is
   * kept, to check against each list that opens it.
   */
  private readRow(rows: readonly RowScope[], row: RowScope, path: PagePath, node: ts.Node): void {
    if (rows[rows.length - 1] !== row) {
      this.fail(node, "row_scope", `${row.param} is the Window's row, and inside a List's or Table's template a page can read only that list's own row. Return what each row needs in the list's rows. For example, return a name field and show <Text>{row.name}</Text>.`);
    }
    if (row.window) row.window.reads.push({ param: row.param, path, node });
  }

  private rowOf(rows: readonly RowScope[], name: string): RowScope | undefined {
    for (let index = rows.length - 1; index >= 0; index--) if (rows[index]!.param === name) return rows[index];
    return undefined;
  }

  /** The base and field path of an access chain (`bot.data("x").a.b[0]`), or null when the expression isn't one. */
  private chain(expression: ts.Expression): { base: ts.Expression; path: PagePath } | null {
    const path: Array<string | number> = [];
    let node = this.unwrap(expression);
    for (;;) {
      if (ts.isPropertyAccessExpression(node)) {
        if (node.questionDotToken) this.fail(node, "optional_chain", OPTIONAL);
        if (!ts.isIdentifier(node.name)) this.fail(node.name, "field_path", "a field is written .name. Write bot.data(\"stats\").points.");
        this.fieldName(node.name.text, node.name);
        path.unshift(node.name.text);
        node = this.unwrap(node.expression);
        continue;
      }
      if (ts.isElementAccessExpression(node)) {
        if (node.questionDotToken) this.fail(node, "optional_chain", OPTIONAL);
        const argument = this.unwrap(node.argumentExpression);
        if (!ts.isNumericLiteral(argument) || !/^\d+$/.test(argument.text)) this.fail(argument, "list_index", "a list item is read with a whole number, like [0]. Read a field with .name.");
        path.unshift(Number(argument.text));
        node = this.unwrap(node.expression);
        continue;
      }
      break;
    }
    return path.length ? { base: node, path } : null;
  }

  /** A `bot.data(...)` call: its name and args, checked against the described `ui` export, registered as a fetch. */
  private dataCall(call: ts.CallExpression, rows: readonly RowScope[]): number {
    const { name, args } = this.botCall(call, "data", rows);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) this.fail(call, "data_name", "a data name is letters, digits and _ (up to 64, starting with a letter). Write bot.data(\"stats\").");
    if (this.context.data && !Object.hasOwn(this.context.data, name)) {
      const have = Object.keys(this.context.data);
      this.fail(call, "unknown_data", `bot.data("${name}") isn't in ui.data (have ${have.length ? have.join(", ") : "none"}). Declare the data in ui.data, or use one it declares, like bot.data("stats").`);
    }
    // A fetch that takes the Window's row is that Window's own: written twice in one Window it is one fetch, and another Window's is another.
    const owner = Object.values(args).some(value => "row" in value) ? `${rows[0]!.window!.id}\u0001` : "";
    if (owner && this.context.data?.[name]?.access === "member" && !this.warnedMemberRowData.has(name)) {
      this.warnedMemberRowData.add(name);
      this.warn(call, "member_row_data", `bot.data("${name}") is for members and takes the row's id, so any member can send any id here. Return only what every member may see about any row, or make the data guildAdmin. For example, declare { access: "guildAdmin" } on that data.`);
    }
    const key = `${owner}${name}\u0000${Object.keys(args).sort().map(argument => `${argument}=${canonical(args[argument]!)}`).join("\u0000")}`;
    if (this.zoneFetch !== undefined) {
      const fetch = this.data[this.zoneFetch]!;
      if (fetch.name === name && Object.keys(fetch.args).sort().map(key => `${key}=${canonical(fetch.args[key]!)}`).join("\u0000") === Object.keys(args).sort().map(key => `${key}=${canonical(args[key]!)}`).join("\u0000")) return this.zoneFetch;
    }
    const live = this.readingLive;
    const own = this.ownFetch || live;
    const indexes = live ? this.liveIndexes! : this.indexes;
    const found = live || !own ? indexes.get(key) : undefined;
    if (found !== undefined) return found;
    if (this.data.length >= PAGE_LIMITS.fetches) {
      this.fail(call, "fetches_limit", `a page fetches ${PAGE_LIMITS.fetches} data entries at most. A fetch with the same name and args is reused, so reuse one or split the page. For example, reuse bot.data("stats").`);
    }
    const index = this.data.length;
    if (live || !own) indexes.set(key, index);
    this.data.push({ name, args });
    this.meta.push({ name, output: this.context.data?.[name]?.output, at: call, controlled: own, ...(live ? { live: true } : {}) });
    this.checkDataPath(index, [], call);
    return index;
  }

  private botCall(call: ts.CallExpression, kind: "data" | "method", rows: readonly RowScope[]): { name: string; args: Record<string, PageValue> } {
    if (call.questionDotToken) this.fail(call, "optional_call", OPTIONAL_CALL);
    if (call.typeArguments?.length) this.fail(call, "type_arguments", TYPE_ARGUMENTS);
    const callee = this.unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) || callee.expression.text !== "bot") this.fail(call, "compute", COMPUTE);
    if (callee.questionDotToken) this.fail(callee, "optional_chain", OPTIONAL);
    this.requireImport("bot", callee.expression);
    if (callee.name.text !== "data" && callee.name.text !== "method") this.fail(call, "compute", COMPUTE);
    if (callee.name.text !== kind) {
      this.fail(call, "call_kind", kind === "data"
        ? "bot.method(...) is a Button's or a Form's action, not a value. Use bot.data(\"name\") for what a page shows."
        : "a Button's or a Form's action is bot.method(\"name\").");
    }
    const args = call.arguments;
    if (!args.length) this.fail(call, "call_name", `${kind === "data" ? "bot.data" : "bot.method"} names an entry. Write bot.${kind}(\"name\").`);
    const first = this.unwrap(args[0]!);
    if (!ts.isStringLiteral(first)) this.fail(first, "call_name", `the name is text in quotes. Write bot.${kind}("name").`);
    if (kind === "method") {
      if (args.length !== 1) this.fail(call, "method_args", "bot.method takes its name only. A method's args are the Button's or the Form's args. For example, write action={bot.method(\"save\")} args={{ id: row.id }}.");
      return { name: first.text, args: {} };
    }
    if (args.length > 2) this.fail(call, "data_args", "bot.data takes a name and its args. Write bot.data(\"name\", { limit: 10 }).");
    const given: Record<string, PageValue> = {};
    if (args.length === 2) {
      const object = this.unwrap(args[1]!);
      if (!ts.isObjectLiteralExpression(object)) this.fail(object, "args_object", "a data entry's args are an object. Write { limit: 10 }.");
      for (const property of object.properties) {
        if (ts.isSpreadAssignment(property)) this.fail(property, "spread", NO_SPREAD);
        if (!ts.isPropertyAssignment(property)) this.fail(property, "argument_shape", "an argument has a name and a value. Write { limit: 10 }.");
        const argument = this.propertyName(property.name);
        if (Object.hasOwn(given, argument)) this.fail(property, "duplicate_argument", `the argument "${argument}" is written twice. Write each argument once, like args={{ id: row.id }}.`);
        const value = this.value(property.initializer, rows);
        if ("row" in value) {
          // The one place a fetch takes a row: a Window's own, the row that was pressed.
          if (!rows[0]?.window) this.fail(property, "data_row_arg", ROW_ARG);
          if (rows.length > 1) this.fail(property, "data_inner_row_arg", ROW_ARG_INNER);
          rows[0].window.sent.push({ path: value.row, node: call });
        }
        if ("data" in value) this.fail(property, "data_arg_dependency", "bot.data's args can't come from another data result. Fetch both in one handler. For example, write bot.data(\"summary\") and return both values from summary.");
        Object.defineProperty(given, argument, { value, enumerable: true, writable: true, configurable: true });
      }
    }
    return { name: first.text, args: given };
  }

  private method(expression: ts.Expression): string {
    const node = this.unwrap(expression);
    if (!ts.isCallExpression(node)) this.fail(node, "method_action", `Write action={bot.method(${ts.isStringLiteral(node) ? JSON.stringify(node.text) : '"name"'})}.`);
    const { name } = this.botCall(node, "method", []);
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) this.fail(node, "method_name", "a method name is letters, digits and _ (up to 64, starting with a letter). Write bot.method(\"save\").");
    if (this.context.methods && !Object.hasOwn(this.context.methods, name)) {
      const have = Object.keys(this.context.methods);
      this.fail(node, "unknown_method", `bot.method("${name}") isn't in ui.methods (have ${have.length ? have.join(", ") : "none"}). Declare the method in ui.methods, or use one it declares, like bot.method("save").`);
    }
    if (!this.methods.includes(name)) this.methods.push(name);
    return name;
  }

  private configKey(key: string, node: ts.Node): string {
    if (this.context.config && !this.declaredConfig!.has(key)) {
      this.fail(node, "unknown_config", `config.${key} isn't in manifest.config (have ${this.context.config.length ? this.context.config.join(", ") : "none"}). Add it to the manifest or use one of those. For example, declare welcomeChannel and read config.welcomeChannel.`);
    }
    // A refused part takes its keys back from the list, so an index is good only while the list still has the key there.
    const index = this.configIndexes.get(key);
    if (index === undefined || this.configKeys[index] !== key) {
      this.configIndexes.set(key, this.configKeys.length);
      this.configKeys.push(key);
    }
    return key;
  }

  private args(expression: ts.Expression, rows: readonly RowScope[]): Record<string, PageValue> {
    const node = this.unwrap(expression);
    if (!ts.isObjectLiteralExpression(node)) this.fail(node, "args_object", "args is an object. Write args={{ id: row.id }}.");
    const args: Record<string, PageValue> = {};
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) this.fail(property, "spread", NO_SPREAD);
      if (!ts.isPropertyAssignment(property)) this.fail(property, "argument_shape", "an argument has a name and a value. Write { id: row.id }.");
      const name = this.propertyName(property.name);
      if (Object.hasOwn(args, name)) this.fail(property, "duplicate_argument", `the argument "${name}" is written twice. Write each argument once, like args={{ id: row.id }}.`);
      // defineProperty, so a key that names a prototype (were one ever allowed) becomes an ordinary key.
      Object.defineProperty(args, name, { value: this.value(property.initializer, rows), enumerable: true, writable: true, configurable: true });
    }
    return args;
  }

  private propertyName(name: ts.PropertyName): string {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      if (RESERVED.has(name.text)) this.fail(name, "reserved_key", RESERVED_KEY(name.text));
      return name.text;
    }
    if (ts.isComputedPropertyName(name)) this.fail(name, "computed_key", "a computed key ([…]) isn't allowed. Write the key out. For example, write args={{ id: row.id }}.");
    this.fail(name, "key_name", "an argument or a key has a plain name. Write a plain key, like { name: \"Ada\" }.");
  }

  /** A literal: text, a number, true, false, null, a list or an object of them. Undefined when it isn't a literal. */
  private literal(expression: ts.Expression, depth = 0): PageLiteral | undefined {
    const node = this.unwrap(expression);
    if (depth >= PAGE_LIMITS.depth) this.fail(node, "literal_depth", `a literal nests more than ${PAGE_LIMITS.depth} deep. Flatten it, or return it from a data handler. For example, write value={bot.data("summary").value}.`);
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) this.fail(node, "template_string", TEMPLATES);
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return this.finite(Number(node.text), node);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
      const operand = this.unwrap(node.operand);
      if (!ts.isNumericLiteral(operand)) this.fail(node, "compute", COMPUTE);
      return this.finite(-Number(operand.text), node);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map(element => {
        if (ts.isSpreadElement(element)) this.fail(element, "spread", NO_SPREAD);
        const value = this.literal(element, depth + 1);
        if (value === undefined) this.fail(element, "literal_list", "a list holds literals. Write text, numbers, true, false, null, lists or objects. For example, write [\"first\", \"second\"].");
        return value;
      });
    }
    if (ts.isObjectLiteralExpression(node)) {
      const object: Record<string, PageLiteral> = {};
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property)) this.fail(property, "spread", NO_SPREAD);
        if (!ts.isPropertyAssignment(property)) this.fail(property, "literal_property", "a key has a plain name and a literal value. Write { name: \"Ada\" }.");
        const key = this.propertyName(property.name);
        if (Object.hasOwn(object, key)) this.fail(property, "duplicate_key", `the key "${key}" is written twice. Write each key once, like { name: "Ada" }.`);
        const value = this.literal(property.initializer, depth + 1);
        if (value === undefined) this.fail(property.initializer, "literal_value", "a literal's value is text, a number, true, false, null, a list or an object. For example, write { name: \"Ada\" }.");
        Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
      }
      return object;
    }
    return undefined;
  }

  private dataRefOf(prop: PageProp | undefined): DataRef | undefined {
    return prop && !("args" in prop) && "data" in prop ? { index: prop.data, path: prop.path } : undefined;
  }

  private literalProp(node: PageNode, name: string): PageLiteral | undefined {
    const prop = node.p?.[name];
    return prop && !("args" in prop) && "lit" in prop ? prop.lit : undefined;
  }

  /** The row schema a List's or Table's `of` names: its output's list items, when the output declares them. */
  private rowSchema(of: DataRef): PageSchema | undefined {
    const output = this.meta[of.index]?.output;
    let at = output;
    for (const key of of.path) at = stepSchema(at, key);
    if (!at || at.type !== "array") return undefined;
    return schemaOf(at.items);
  }

  /**
   * A read of declared data with no output: its warning is placed and pointed at its first read and names the first
   * five fields read. False when a further read would add nothing to it.
   */
  private noteUnchecked(index: number, path: PagePath, at: ts.Node): boolean {
    const meta = this.meta[index]!;
    if (!this.context.data || !Object.hasOwn(this.context.data, meta.name) || meta.output) return false;
    let item = this.unchecked.get(meta.name);
    if (!item) this.unchecked.set(meta.name, item = { at, fields: new Set(), warningIndex: this.warnings.length });
    if (item.fields.size < UNCHECKED_FIELDS) {
      const field = path.join(".");
      if (field) item.fields.add(field);
    }
    return item.fields.size < UNCHECKED_FIELDS;
  }

  private checkDataPath(index: number, path: PagePath, node: ts.Node): void {
    const meta = this.meta[index]!;
    const declared = this.context.data ? Object.hasOwn(this.context.data, meta.name) : false;
    if (!declared) return;
    if (!meta.output) {
      this.noteUnchecked(index, path, node);
      return;
    }
    this.reportMissing(meta.output, path, meta.name, node);
  }

  private checkRowPath(row: RowScope, path: PagePath, node: ts.Node): void {
    if (row.of) this.noteUnchecked(row.of.index, [...row.of.path, "*", ...path], node);
    if (!row.output) return;
    this.reportMissing(row.output, path, row.name, node);
  }

  private reportMissing(schema: PageSchema, path: PagePath, dataName: string, node: ts.Node): void {
    const problem = missingField(schema, path);
    if (!problem) return;
    const fields = problem.fields.length ? problem.fields.join(", ") : "none";
    this.fail(node, "unknown_field", `"${problem.missing}" isn't a field of bot.data("${dataName}") (fields ${fields}). Add it to the data's output or use one of those. For example, return a name field and show <Text>{bot.data("people")[0].name}</Text>.`);
  }

  private checkTableKeys(props: Record<string, PageProp>, columns: ts.Node, row: PageSchema | undefined): void {
    const prop = props.columns;
    if (!prop || "args" in prop || !("lit" in prop) || !Array.isArray(prop.lit)) return;
    for (const entry of prop.lit) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const column = entry as Record<string, PageLiteral>;
      if (column.unit !== undefined) this.usesKit = Math.max(this.usesKit, 3);
      if (column.format === "markdown" || column.format === "role" || column.format === "channel") this.usesKit = Math.max(this.usesKit, 4);
      // A column's key, and the kit 2 keys beside it (avatar, tag, channel, message), each name a field of the row.
      for (const name of ["key", ...Object.keys(COLUMN_FIELDS)]) {
        const field = column[name];
        if (typeof field !== "string") continue;
        if (name !== "key") this.usesKit = Math.max(this.usesKit, name === "progress" ? 3 : 2);
        const of = this.dataRefOf(props.of);
        if (of) this.noteUnchecked(of.index, [...of.path, "*", ...field.split(".")], columns);
        if (row) this.reportMissing(row, field.split("."), this.dataNameOf(props.of), columns);
      }
    }
  }

  private checkChartKeys(props: Record<string, PageProp>, at: ReadonlyMap<string, ts.Node>, row: PageSchema | undefined): void {
    const dataName = this.dataNameOf(props.of);
    for (const name of ["x", "y"] as const) {
      const prop = props[name];
      if (!prop || "args" in prop || !("lit" in prop)) continue;
      const fields: PageLiteral[] = typeof prop.lit === "string" ? [prop.lit] : Array.isArray(prop.lit) ? prop.lit : [];
      for (const field of fields) {
        if (typeof field !== "string") continue;
        const of = this.dataRefOf(props.of);
        if (of) this.noteUnchecked(of.index, [...of.path, "*", ...field.split(".")], at.get(name)!);
        if (row) this.reportMissing(row, field.split("."), dataName, at.get(name)!);
      }
    }
  }

  private dataNameOf(prop: PageProp | undefined): string {
    return prop && !("args" in prop) && "data" in prop ? this.meta[prop.data]!.name : "";
  }

  /** The node limit is checked while the page is read (`readElementBody`): a tree has no part the walk did not read. */
  private checkLimits(tree: PageTree, root: PageNode): void {
    const depth = depthOf(root);
    if (depth > PAGE_LIMITS.depth) this.fail(0, "component_depth", `the page nests ${depth} components deep (at most ${PAGE_LIMITS.depth}). Put parts of it in a Section at the top, or in more pages. For example, move a Section to ui/details.tsx.`);
    const bytes = new TextEncoder().encode(JSON.stringify(tree)).length;
    if (bytes > PAGE_LIMITS.treeBytes) this.fail(0, "tree_bytes", `the page's tree is ${bytes} bytes (at most ${PAGE_LIMITS.treeBytes / 1024} KiB). Split it into more pages. For example, move a Section to ui/details.tsx.`);
  }
}

function requiredExample(spec: PropRule, name: string): string {
  if (spec.form === "data") return 'bot.data("rows")';
  if (spec.form === "method") return 'bot.method("save")';
  if (spec.form === "args") return '{ id: row.id }';
  if (name === "columns") return '[{ key: "points", label: "Points" }]';
  if (name === "value" || name === "max") return "100";
  if (name === "channelTypes") return '["text", "announcement"]';
  if (name === "choices") return '[{ label: "First", value: "first" }]';
  if (name === "kind") return '"bar"';
  if (name === "type") return '"text"';
  return '"Overview"';
}

function requiredForm(spec: PropRule): string {
  if (spec.form === "data") return "bot.data(\"name\")";
  if (spec.form === "method") return "bot.method(\"name\")";
  if (spec.form === "args") return "{ key: value }";
  return "a value (text, config.KEY, bot.data(\"name\") or the row)";
}

/** Whether a part itself reads a fetch: in a prop (its `when` too) or among a Text's values. */
function readsData(node: PageNode): boolean {
  const values: PageValue[] = [];
  for (const prop of Object.values(node.p ?? {})) {
    if ("args" in prop) values.push(...Object.values(prop.args));
    else values.push(prop);
  }
  for (const child of node.c ?? []) if (!isPageNode(child)) values.push(child);
  return values.some(value => "data" in value);
}

/** The components written in a page's source. A page with no other problem has exactly these in its tree. */
function componentsIn(file: ts.SourceFile): number {
  let count = 0;
  const stack: ts.Node[] = [file];
  while (stack.length) {
    const node = stack.pop()!;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) count++;
    ts.forEachChild(node, child => { stack.push(child); });
  }
  return count;
}

function depthOf(node: PageNode): number {
  let deepest = 0;
  for (const child of node.c ?? []) if ("t" in child) deepest = Math.max(deepest, depthOf(child));
  if (node.row) deepest = Math.max(deepest, depthOf(node.row));
  return deepest + 1;
}

/**
 * Compile one page: `ui/<id>.tsx`'s source to its tree, or up to 20 independent problems and a final overflow marker. The
 * work is bounded by the source: a check makes at most PAGE_REFUSAL_BUDGET refusals and reads at most PAGE_LIMITS.nodes
 * parts. `context` is what `bot.ts`
 * declares (the config keys and the described `ui` export); without it, names and fields can only be checked for
 * shape, not against the bot.
 */
export function compilePage(path: string, source: string, context: PageContext = {}): PageCompileResult {
  const id = pageIdOf(path);
  if (!id) {
    return { ok: false, problems: [{ path, line: 1, column: 1, code: "page_path", part: "Page", message: "a page is ui/<id>.tsx (ui/index.tsx is the default), with an id of lowercase letters, digits and - (up to 32, starting with a letter). Rename this file. For example, name it ui/overview.tsx." }], warnings: [] };
  }
  const bytes = new TextEncoder().encode(source).length;
  if (bytes > PAGE_LIMITS.sourceBytes) {
    return { ok: false, problems: [{ path, line: 1, column: 1, code: "source_bytes", part: "Page", message: `a page is ${PAGE_LIMITS.sourceBytes / 1024} KiB at most (this is ${bytes} bytes). Split it into more pages (ui/<id>.tsx, up to ${PAGE_LIMITS.pages}). For example, move a Section to ui/details.tsx.` }], warnings: [] };
  }
  // The parser and the walk are recursive; a page deep enough to exhaust the stack is a problem, not a crash.
  let file: ts.SourceFile;
  try {
    file = ts.createSourceFile(path, source, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TSX);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, problems: [{ path, line: 1, column: 1, code: "page_complexity", part: "Page", message: TOO_COMPLEX }], warnings: [] };
  }
  const broken = (file as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (broken?.length) {
    const first = broken[0]!;
    return { ok: false, problems: [{ path, ...position(file, first.start ?? 0), code: "parse", ...problemPart(file, first.start ?? 0), message: 'This page does not parse. Write export default (<Page title="Overview" />) and close each tag and brace.' }], warnings: [] };
  }
  const compiler = new Compiler(file, context, path);
  try {
    const tree = compiler.compile();
    if (compiler.problems.length || !tree) return { ok: false, problems: compiler.problems, warnings: compiler.treeWarnings };
    return { ok: true, tree, warnings: compiler.treeWarnings, shownUsers: compiler.shownUsers, sentValues: compiler.sentValues, openerSends: compiler.openerSends, methodFields: compiler.methodFields, methodArgs: compiler.methodArgs, methodCallers: compiler.methodCallers };
  } catch (error) {
    if (error instanceof ProblemLimit) return { ok: false, problems: compiler.problems, warnings: compiler.treeWarnings };
    if (error instanceof RangeError) return { ok: false, problems: [{ path, line: 1, column: 1, code: "page_complexity", part: "Page", message: TOO_COMPLEX }], warnings: compiler.treeWarnings };
    if (!(error instanceof PageFailure)) throw error;
    try { compiler.recordProblem(error); } catch (limit) { if (!(limit instanceof ProblemLimit)) throw limit; }
    return { ok: false, problems: compiler.problems, warnings: compiler.treeWarnings };
  }
}
