/** The browser, builder and runtime share this small, closed JSON contract. */
export type UiJson = null | boolean | number | string | UiJson[] | { [key: string]: UiJson };
interface SchemaBase { title?: string; description?: string; enum?: UiJson[] }
export type JsonSchema = SchemaBase & (
  | { type: "null" | "boolean" }
  | { type: "string"; minLength?: number; maxLength?: number }
  | { type: "number" | "integer"; minimum?: number; maximum?: number }
  | { type: "array"; items: JsonSchema; minItems?: number; maxItems?: number }
  | { type: "object"; properties?: Record<string, JsonSchema>; required?: string[]; additionalProperties?: false }
);
export interface RpcMethod { scope: "bot" | "guild"; access?: "owner"; effect: "read" | "write"; input: JsonSchema; output: JsonSchema }
export type RpcMethods = Record<string, RpcMethod>;
export interface BotUiManifest { entry: string; config?: "extend" | "replace" }
export interface UiContext {
  bot: { id: string; name: string };
  user: { id: string; name: string; isOwner: true };
  guild: { id: string; name: string } | null;
  preview: true;
  methods: string[];
}

// These cross the existing sandbox/browser transports. Bound recursion as well as bytes before walking user data.
export const RPC_LIMITS = { schemaBytes: 32 * 1024, jsonBytes: 32 * 1024, depth: 32, wallMs: 30_000 } as const;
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
  if (depth > RPC_LIMITS.depth) return `${path}: JSON must be at most ${RPC_LIMITS.depth} levels deep; flatten the value`;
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

export function jsonSchemaProblem(given: unknown): string | null {
  const plain = jsonProblem(given);
  if (plain) return plain;
  if (bytes(given) > RPC_LIMITS.schemaBytes) return `Schema must fit ${RPC_LIMITS.schemaBytes / 1024} KiB; shorten descriptions or split methods`;
  const visit = (value: unknown, path: string): string | null => {
    if (!object(value)) return `${path}: a schema must be an object`;
    const type = value.type;
    const fields: Record<string, string[]> = { null: [], boolean: [], string: ["minLength", "maxLength"], number: ["minimum", "maximum"], integer: ["minimum", "maximum"], array: ["items", "minItems", "maxItems"], object: ["properties", "required", "additionalProperties"] };
    if (typeof type !== "string" || !Object.hasOwn(fields, type)) return `${path}: choose a supported JSON type`;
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
export function jsonValueProblem(schema: JsonSchema, value: unknown): string | null {
  const plain = jsonProblem(value);
  if (plain) return plain;
  if (bytes(value) > RPC_LIMITS.jsonBytes) return `JSON must fit ${RPC_LIMITS.jsonBytes / 1024} KiB; return a smaller page of data`;
  return valueProblem(schema, value, "$");
}
export function rpcMethodProblem(method: unknown): string | null {
  if (!object(method)) return "Declare a method object";
  if (Object.keys(method).some(key => !["scope", "access", "effect", "input", "output"].includes(key))) return "Unknown RPC method field";
  if (method.scope !== "bot" && method.scope !== "guild") return "scope must be bot or guild";
  if (method.access !== undefined && method.access !== "owner") return "Only owner access is available for UI previews";
  if (method.effect !== "read" && method.effect !== "write") return "effect must be read or write";
  return jsonSchemaProblem(method.input) ?? jsonSchemaProblem(method.output);
}
export const rpcInputProblem = (method: RpcMethod, args: unknown) => jsonValueProblem(method.input, args);
export const rpcOutputProblem = (method: RpcMethod, value: unknown) => jsonValueProblem(method.output, value);
