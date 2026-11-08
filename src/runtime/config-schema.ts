import { z } from "zod";
import { CONFIG_LIMITS, configValueProblem, isServerField, type ConfigSchema } from "../shared/bot-config.ts";
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const key = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/, "Use a letter followed by letters, digits or _, up to 64 characters");
const base = {
  scope: z.enum(["bot", "guild"]).optional(),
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
export const ConfigSchemaSchema: z.ZodType<ConfigSchema> = z.record(key, option).superRefine((schema, ctx) => {
  const issue = (name: string, message: string) => ctx.addIssue({ code: "custom", path: [name], message });
  for (const [name, field] of Object.entries(schema)) {
    const problem = configValueProblem(field, field.default);
    if (problem) issue(name, `Default: ${problem}`);
    if (field.type === "select" && new Set(field.choices.map(choice => choice.value)).size !== field.choices.length) issue(name, "Choice values must be unique");
    if (field.showIf) {
      const dependency = Object.hasOwn(schema, field.showIf.key) ? schema[field.showIf.key] : undefined;
      if (!dependency) issue(name, "showIf must name an existing option");
      else if (configValueProblem(dependency, field.showIf.equals)) issue(name, "showIf equals must be valid for the named option");
      else if (isServerField(field) && !isServerField(dependency)) issue(name, "A server option's showIf must name another server option");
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
export const BotConfigViewSchema = z.object({
  schema: ConfigSchemaSchema, values: z.record(z.string(), ConfigValueSchema), resetKeys: z.array(z.string()),
  revision: z.number().int().nonnegative(), schemaVersion: z.string(),
  guild: z.string().nullable(), guilds: z.array(z.object({ id: z.string(), name: z.string() })),
  overrides: z.record(z.string(), ConfigValueSchema), inheritedValues: z.record(z.string(), ConfigValueSchema),
  sources: z.record(z.string(), z.enum(["default", "bot", "guild"])), baseRevision: z.number().int().nonnegative(),
  overflowingGuilds: z.array(z.string()),
});
export type BotConfigView = z.infer<typeof BotConfigViewSchema>;
export const ConfigPatchSchema = z.strictObject({
  resetAll: z.boolean().optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  values: z.record(key, z.union([z.string(), z.number(), z.boolean()]).nullable()), revision: z.number().int().nonnegative(), schemaVersion: z.string(),
});
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;
