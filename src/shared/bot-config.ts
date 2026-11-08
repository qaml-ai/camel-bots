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
export interface BotConfigView {
  schema: ConfigSchema;
  values: ConfigValues;
  resetKeys: string[];
  revision: number;
  schemaVersion: string;
}
export interface ConfigPatch {
  values: Record<string, ConfigValue | null>;
  revision: number;
  schemaVersion: string;
  resetAll?: boolean;
}
