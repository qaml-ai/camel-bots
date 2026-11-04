import { z } from "zod";

export type ConfigValue = string | number | boolean;
export type ConfigValues = Record<string, ConfigValue>;
interface ConfigOptionBase {
  label: string;
  description?: string;
  group?: string;
  showIf?: { key: string; equals: ConfigValue };
}
export type ConfigOption = ConfigOptionBase & (
  | { type: "boolean"; default: boolean }
  | { type: "text"; default: string; multiline?: boolean }
  | { type: "number"; default: number; min?: number; max?: number }
  | { type: "select"; default: string; choices: Array<{ label: string; value: string }> }
);
export type ConfigSchema = Record<string, ConfigOption>;
export type ConfigOverrides = Record<string, { type: ConfigOption["type"]; value: ConfigValue }>;
// Bound the payload carried into the sandbox and, twice, in a change notification.
export const CONFIG_LIMITS = { schemaBytes: 32 * 1024, valuesBytes: 32 * 1024, text: 8_000 } as const;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const key = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/, "Use a letter followed by letters, digits or _, up to 64 characters");
const base = {
  label: z.string().trim().min(1).max(200), description: z.string().max(1000).optional(), group: z.string().trim().min(1).max(200).optional(),
  showIf: z.strictObject({ key, equals: z.union([z.string(), z.number(), z.boolean()]) }).optional(),
};
export const ConfigValueSchema = z.union([z.string().max(CONFIG_LIMITS.text), z.number(), z.boolean()]);
const option = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("boolean"), default: z.boolean() }),
  z.strictObject({ ...base, type: z.literal("text"), default: z.string().max(CONFIG_LIMITS.text), multiline: z.boolean().optional() }),
  z.strictObject({ ...base, type: z.literal("number"), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.strictObject({ ...base, type: z.literal("select"), default: z.string(), choices: z.array(z.strictObject({ label: z.string().trim().min(1).max(200), value: z.string().max(CONFIG_LIMITS.text) })).min(1) }),
]);
export function configValueProblem(option: ConfigOption, value: unknown): string | null {
  if (option.type === "boolean") return typeof value === "boolean" ? null : "Choose on or off";
  if (option.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "Enter a finite number";
    if (option.min !== undefined && value < option.min) return `Enter at least ${option.min}`;
    if (option.max !== undefined && value > option.max) return `Enter at most ${option.max}`;
    return null;
  }
  if (typeof value !== "string") return "Enter text";
  if (value.length > CONFIG_LIMITS.text) return `Use at most ${CONFIG_LIMITS.text} characters; keep documents in bot storage`;
  if (option.type === "select" && !option.choices.some(choice => choice.value === value)) return "Choose one of the listed values";
  return null;
}
export const ConfigSchemaSchema: z.ZodType<ConfigSchema> = z.record(key, option).superRefine((schema, ctx) => {
  const issue = (name: string, message: string) => ctx.addIssue({ code: "custom", path: [name], message });
  for (const [name, field] of Object.entries(schema)) {
    const problem = configValueProblem(field, field.default);
    if (problem) issue(name, `Default: ${problem}`);
    if (field.type === "select" && new Set(field.choices.map(choice => choice.value)).size !== field.choices.length) issue(name, "Choice values must be unique");
    if (field.showIf) {
      const dependency = schema[field.showIf.key];
      if (!dependency) issue(name, "showIf must name an existing option");
      else if (configValueProblem(dependency, field.showIf.equals)) issue(name, "showIf equals must be valid for the named option");
      const visited = new Set([name]);
      let next: string | undefined = field.showIf.key;
      while (next && schema[next]) {
        if (visited.has(next)) { issue(name, "showIf cannot contain cycles"); break; }
        visited.add(next);
        next = schema[next]?.showIf?.key;
      }
    }
  }
  if (bytes(schema) > CONFIG_LIMITS.schemaBytes) issue("", "Configuration schema must fit 32 KiB; shorten descriptions or split bulk data into bot storage");
  if (bytes(Object.fromEntries(Object.entries(schema).map(([name, field]) => [name, field.default]))) > CONFIG_LIMITS.valuesBytes) issue("", "Configuration defaults must fit 32 KiB; keep documents in bot storage");
});
export function resolveConfig(schema: ConfigSchema = {}, overrides: ConfigOverrides = {}, bounded = true): { values: ConfigValues; resetKeys: string[] } {
  const values: ConfigValues = {}, resetKeys: string[] = [];
  for (const [name, field] of Object.entries(schema)) {
    const saved = Object.hasOwn(overrides, name) ? overrides[name] : undefined;
    if (saved && (saved.type !== field.type || configValueProblem(field, saved.value))) resetKeys.push(name);
    values[name] = saved && !resetKeys.includes(name) ? saved.value : field.default;
  }
  if (bounded && configValuesTooLarge(values)) {
    const saved = Object.keys(values).filter(name => values[name] !== schema[name]!.default)
      .sort((a, b) => bytes(values[b]) - bytes(schema[b]!.default) - (bytes(values[a]) - bytes(schema[a]!.default)) || a.localeCompare(b));
    for (const name of saved) {
      values[name] = schema[name]!.default;
      if (!resetKeys.includes(name)) resetKeys.push(name);
      if (!configValuesTooLarge(values)) break;
    }
  }
  return { values, resetKeys };
}
export function configVisible(option: ConfigOption, values: ConfigValues): boolean {
  return !option.showIf || values[option.showIf.key] === option.showIf.equals;
}
export function configValuesTooLarge(values: unknown): boolean { return bytes(values) > CONFIG_LIMITS.valuesBytes; }
export const BotConfigViewSchema = z.object({
  schema: ConfigSchemaSchema, values: z.record(z.string(), ConfigValueSchema), resetKeys: z.array(z.string()),
  revision: z.number().int().nonnegative(), schemaVersion: z.string(),
});
export type BotConfigView = z.infer<typeof BotConfigViewSchema>;
export const ConfigPatchSchema = z.strictObject({
  resetAll: z.boolean().optional(),
  values: z.record(key, z.union([z.string(), z.number(), z.boolean()]).nullable()), revision: z.number().int().nonnegative(), schemaVersion: z.string(),
});
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;
