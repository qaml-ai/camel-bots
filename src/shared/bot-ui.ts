/**
 * A bot's page data and methods (docs/design/pages.md §3): the `ui` export as the runtime describes it, the closed JSON
 * Schema subset its inputs and outputs use, and the trusted `call` a handler gets. The server, the runtime and the web
 * app share it. The JSON Schema checks are #677's (codex/bot-ui-preview, src/shared/bot-ui.ts).
 */
export type UiJson = null | boolean | number | string | UiJson[] | { [key: string]: UiJson };
interface SchemaBase { title?: string; description?: string; enum?: UiJson[] }
export type JsonSchema = SchemaBase & (
  | { type: "null" | "boolean" }
  | { type: "string"; minLength?: number; maxLength?: number }
  | { type: "number" | "integer"; minimum?: number; maximum?: number }
  | { type: "array"; items: JsonSchema; minItems?: number; maxItems?: number }
  | { type: "object"; properties?: Record<string, JsonSchema>; required?: string[]; additionalProperties?: false }
);

/** Who may call a data or method: the bot's owner, its server's managers too, or anyone who may open the page. */
export type PageAccess = "owner" | "guildAdmin" | "member";
/** What the server found the caller to be (GuildAccess and Activity sessions): never what a browser said. */
export type PageRights = "owner" | "manager" | "member";
export interface PageHandlerSpec { access: PageAccess; input: JsonSchema; output?: JsonSchema }
/** The `ui` export without its functions: saved on the version's manifest, as `tools` is. */
export interface BotUi { data: Record<string, PageHandlerSpec>; methods: Record<string, PageHandlerSpec> }

/**
 * A handler's third argument, built by the server for each call (src/app/page-calls.ts). `id` is the browser's call id
 * (the same on a retry), checked for shape; nothing else in it comes from the browser. `channel` is an Activity's
 * channel, `instance` its instance id; both null on the web.
 */
export interface PageCall {
  id: string;
  user: { id: string; name: string };
  rights: PageRights;
  guild: { id: string; name: string };
  channel: string | null;
  surface: "web" | "activity";
  instance: string | null;
  preview: boolean;
}

export const PAGE_LIMITS = Object.freeze({
  /** Data and methods each. */
  items: 32,
  /** One input or output schema, and the whole described export. */
  schemaBytes: 8 * 1024, uiBytes: 64 * 1024,
  /** A call's args. */
  argsBytes: 32 * 1024,
  /**
   * A result, as JSON characters. It rides in the sandbox's output with the logs (v8-exec's 128,000 characters an
   * execution), so it has a tool's room, not the 256 KiB the design asked for.
   */
  resultCharacters: 64_000,
  depth: 32,
  /** One deadline for the queue and the run (RPC_LIMITS.wallMs in #677). */
  wallMs: 30_000,
  /** A page method's known result is kept this long for a retry with its call id... */
  callsKeptMs: 24 * 3600_000,
  /** ...when its JSON is at most this big; a bigger one only as its hash (the retry is told to reload). */
  keptResultBytes: 8 * 1024,
  /**
   * Page calls of one bot waiting or running on its node at once. A busy dashboard (20 viewers loading 30 fetches each
   * at the same moment) is 600; past this the bot is being flooded, and a call is refused at once (limitHit).
   */
  queuedPerBot: 2_000,
});

export const PAGE_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
/** A client-generated call id: what a retry sends again. */
export const PAGE_CALL_ID = /^[A-Za-z0-9_-]{8,80}$/;
export const PAGE_ACCESS: readonly PageAccess[] = ["owner", "guildAdmin", "member"];
export const PAGE_RIGHTS: readonly PageRights[] = ["owner", "manager", "member"];
export const DEFAULT_INPUT: JsonSchema = Object.freeze({ type: "object", properties: {}, additionalProperties: false }) as JsonSchema;
/** What a data handler is told when it tries anything but reading (run.ts, local-db.ts). */
export const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";

/** Whether `rights` may call something declared `access`. */
export function accessAllows(access: PageAccess, rights: PageRights): boolean {
  if (access === "member") return PAGE_RIGHTS.includes(rights);
  if (access === "guildAdmin") return rights === "owner" || rights === "manager";
  return access === "owner" && rights === "owner";
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((item, index) => jsonEqual(item, right[index]));
  if (!object(left) || !object(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}
function jsonProblem(value: unknown, path = "$", depth = 0, seen = new Set<object>()): string | null {
  if (depth > PAGE_LIMITS.depth) return `${path}: JSON must be at most ${PAGE_LIMITS.depth} levels deep; flatten the value`;
  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : `${path}: use a finite number`;
  if (!Array.isArray(value) && !object(value)) return `${path}: use plain JSON values`;
  if (seen.has(value)) return `${path}: JSON cannot contain cycles`;
  if (Object.getOwnPropertySymbols(value).length) return `${path}: JSON cannot contain symbol keys`;
  const keys = Object.keys(value);
  if (Array.isArray(value) && (keys.length !== value.length || !keys.every((key, index) => key === String(index)))) return `${path}: use a dense JSON array`;
  seen.add(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!("value" in descriptor)) return `${path}.${key}: JSON cannot contain getters`;
    const problem = jsonProblem(descriptor.value, `${path}.${key}`, depth + 1, seen);
    if (problem) return problem;
  }
  seen.delete(value);
  return null;
}

/** Why `given` is not a schema of the supported subset (closed objects, no $ref), or null. */
export function jsonSchemaProblem(given: unknown): string | null {
  const plain = jsonProblem(given);
  if (plain) return plain;
  if (bytes(given) > PAGE_LIMITS.schemaBytes) return `a schema must fit ${PAGE_LIMITS.schemaBytes / 1024} KiB; shorten descriptions`;
  const visit = (value: unknown, path: string): string | null => {
    if (!object(value)) return `${path}: a schema must be an object`;
    const type = value.type;
    const fields: Record<string, string[]> = { null: [], boolean: [], string: ["minLength", "maxLength"], number: ["minimum", "maximum"], integer: ["minimum", "maximum"], array: ["items", "minItems", "maxItems"], object: ["properties", "required", "additionalProperties"] };
    if (typeof type !== "string" || !Object.hasOwn(fields, type)) return `${path}: choose a supported JSON type (null, boolean, string, number, integer, array, object)`;
    const allowed = new Set(["type", "title", "description", "enum", ...fields[type]!]);
    for (const key of Object.keys(value)) if (!allowed.has(key)) return `${path}.${key}: this schema keyword is not supported`;
    for (const key of ["title", "description"]) if (value[key] !== undefined && typeof value[key] !== "string") return `${path}.${key}: use text`;
    for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]) {
      if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || (!key.endsWith("imum") && (!Number.isInteger(value[key]) || (value[key] as number) < 0)))) return `${path}.${key}: use a valid finite bound`;
    }
    for (const [min, max] of [["minimum", "maximum"], ["minLength", "maxLength"], ["minItems", "maxItems"]]) {
      const lower = value[min!], upper = value[max!];
      if (typeof lower === "number" && typeof upper === "number" && lower > upper) return `${path}: ${min} exceeds ${max}`;
    }
    if (type === "array") { const problem = visit(value.items, `${path}.items`); if (problem) return problem; }
    if (type === "object") {
      if (value.additionalProperties !== undefined && value.additionalProperties !== false) return `${path}: additionalProperties must be false; declare every field`;
      if (value.properties !== undefined && !object(value.properties)) return `${path}.properties: use an object`;
      const properties = (value.properties ?? {}) as Record<string, unknown>;
      for (const [name, child] of Object.entries(properties)) { const problem = visit(child, `${path}.properties.${name}`); if (problem) return problem; }
      if (value.required !== undefined && (!Array.isArray(value.required) || value.required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key)) || new Set(value.required).size !== value.required.length)) return `${path}.required: name unique declared properties`;
    }
    if (value.enum !== undefined) {
      if (!Array.isArray(value.enum) || !value.enum.length) return `${path}.enum: give at least one value`;
      const withoutEnum = { ...value }; delete withoutEnum.enum;
      for (const item of value.enum) { const problem = valueProblem(withoutEnum as unknown as JsonSchema, item, path); if (problem) return `${path}.enum: ${problem}`; }
    }
    return null;
  };
  return visit(given, "schema");
}

function valueProblem(schema: JsonSchema, value: unknown, path: string): string | null {
  if (schema.enum && !schema.enum.some(item => jsonEqual(item, value))) return `${path}: choose one of the declared values`;
  if (schema.type === "null") return value === null ? null : `${path}: expected null`;
  if (schema.type === "boolean") return typeof value === "boolean" ? null : `${path}: expected a boolean`;
  if (schema.type === "string") {
    if (typeof value !== "string") return `${path}: expected text`;
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path}: use at least ${schema.minLength} characters`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path}: use at most ${schema.maxLength} characters`;
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) return `${path}: expected a finite ${schema.type}`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${path}: use at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path}: use at most ${schema.maximum}`;
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path}: expected an array`;
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path}: needs at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: needs at most ${schema.maxItems} items`;
    for (let i = 0; i < value.length; i++) { const problem = valueProblem(schema.items, value[i], `${path}[${i}]`); if (problem) return problem; }
  } else if (schema.type === "object") {
    if (!object(value)) return `${path}: expected an object`;
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${path}.${key}: required`;
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) return `${path}.${key}: no such field`;
      const problem = valueProblem(properties[key]!, item, `${path}.${key}`); if (problem) return problem;
    }
  }
  return null;
}

/** Why `value` is not plain JSON of at most `maxBytes` that `schema` takes, or null. */
export function jsonValueProblem(schema: JsonSchema, value: unknown, maxBytes: number = PAGE_LIMITS.argsBytes): string | null {
  const plain = jsonProblem(value);
  if (plain) return plain;
  if (bytes(value) > maxBytes) return `JSON must fit ${Math.round(maxBytes / 1024)} KiB; return a smaller page of data`;
  return valueProblem(schema, value, "$");
}

/**
 * The `ui` export as prelude.js described it (functions left out), checked: null when the bot has none, else its data
 * and methods with defaults filled in, or the problems, each saying where and what to do.
 */
export function uiFromDescribed(described: unknown): { ui: BotUi | null } | { problems: string[] } {
  if (described === null || described === undefined) return { ui: null };
  if (!object(described)) return { problems: ["ui: the export must be an object: export const ui = { data: {...}, methods: {...} }"] };
  if ("invalid" in described) return { problems: [String(described.invalid)] };
  const problems: string[] = [];
  const ui: BotUi = { data: {}, methods: {} };
  for (const op of Object.keys(described)) if (op !== "data" && op !== "methods") problems.push(`ui.${op}: the ui export has only data and methods`);
  for (const op of ["data", "methods"] as const) {
    const items = described[op];
    if (items === undefined) continue;
    if (!object(items)) { problems.push(`ui.${op}: an object of { access, input, output, run }`); continue; }
    const entries = Object.entries(items);
    if (entries.length > PAGE_LIMITS.items) problems.push(`ui.${op}: at most ${PAGE_LIMITS.items}`);
    for (const [name, spec] of entries) {
      const at = `ui.${op}.${name}`;
      if (!PAGE_NAME.test(name)) { problems.push(`${at}: a name is 1-64 letters, digits and _, starting with a letter`); continue; }
      if (!object(spec)) { problems.push(`${at}: an object with a run function`); continue; }
      const unknown = Object.keys(spec).filter(key => !["access", "input", "output"].includes(key));
      if (unknown.length) { problems.push(`${at}.${unknown[0]}: not a field of a page handler (access, input, output, run)`); continue; }
      const access = spec.access ?? "owner";
      if (typeof access !== "string" || !PAGE_ACCESS.includes(access as PageAccess)) { problems.push(`${at}.access: "owner", "guildAdmin" or "member"`); continue; }
      const input = spec.input ?? DEFAULT_INPUT;
      const inputProblem = jsonSchemaProblem(input);
      if (inputProblem) { problems.push(`${at}.input: ${inputProblem}`); continue; }
      if ((input as JsonSchema).type !== "object") { problems.push(`${at}.input: must be a schema for an object: { type: "object", properties: {...} }`); continue; }
      const outputProblem = spec.output === undefined ? null : jsonSchemaProblem(spec.output);
      if (outputProblem) { problems.push(`${at}.output: ${outputProblem}`); continue; }
      ui[op][name] = { access: access as PageAccess, input: input as JsonSchema, ...(spec.output === undefined ? {} : { output: spec.output as JsonSchema }) };
    }
  }
  if (!problems.length && bytes(ui) > PAGE_LIMITS.uiBytes) problems.push(`ui: its schemas add up to more than ${PAGE_LIMITS.uiBytes / 1024} KiB of JSON`);
  return problems.length ? { problems } : { ui };
}

/** What `check` warns about a bot's ui (docs/design/pages.md §3): member methods, which write for anyone. */
export function uiWarnings(ui: BotUi | undefined): string[] {
  return Object.entries(ui?.methods ?? {}).filter(([, spec]) => spec.access === "member")
    .map(([name]) => `ui.methods.${name}: members can call this: make sure it only touches the caller's rows (call.user.id) and this server's (call.guild.id)`);
}

const id = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const name = (value: unknown) => typeof value === "string" && value.length <= 200;

/**
 * Why `call` is not a call the server could have built for an event in `guild` and `channel`, or null: the runtime
 * checks it again before any bot code runs, so a malformed or mixed-up call never reaches a handler.
 */
export function pageCallProblem(call: unknown, event: { guild: unknown; channel: unknown }): string | null {
  if (!object(call)) return "the call is missing";
  const keys = ["id", "user", "rights", "guild", "channel", "surface", "instance", "preview"];
  if (Object.keys(call).length !== keys.length || !keys.every(key => Object.hasOwn(call, key))) return "the call has the wrong fields";
  if (typeof call.id !== "string" || !PAGE_CALL_ID.test(call.id)) return "the call id must be 8-80 letters, digits, _ or -";
  const user = call.user, guild = call.guild;
  if (!object(user) || Object.keys(user).length !== 2 || !id(user.id) || !name(user.name)) return "the call's user is malformed";
  if (typeof call.rights !== "string" || !PAGE_RIGHTS.includes(call.rights as PageRights)) return "the call's rights are malformed";
  if (!object(guild) || Object.keys(guild).length !== 2 || !id(guild.id) || !name(guild.name)) return "the call's server is malformed";
  if (guild.id !== event.guild) return "the call is for another server than its event";
  if (call.channel !== null && !id(call.channel)) return "the call's channel is malformed";
  if (call.channel !== event.channel) return "the call is for another channel than its event";
  if (call.surface !== "web" && call.surface !== "activity") return "the call's surface is malformed";
  if (call.instance !== null && !(typeof call.instance === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(call.instance))) return "the call's Activity instance is malformed";
  if ((call.surface === "activity") !== (call.instance !== null)) return "only an Activity call has an instance";
  if (typeof call.preview !== "boolean") return "the call's preview flag is malformed";
  return null;
}
