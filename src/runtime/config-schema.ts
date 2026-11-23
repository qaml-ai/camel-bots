import { z } from "zod";
import { CONFIG_CHANNEL_KINDS, CONFIG_LIMITS, configValueProblem, isPickerField, isServerField, type ConfigSchema } from "../shared/bot-config.ts";
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
export const ConfigKeySchema = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/, "Use a letter followed by letters, digits or _, up to 64 characters");
const base = {
  scope: z.enum(["bot", "guild"]).optional(),
  label: z.string().trim().min(1).max(200), description: z.string().max(1000).optional(), group: z.string().trim().min(1).max(200).optional(),
  showIf: z.strictObject({ key: ConfigKeySchema, equals: z.union([z.string(), z.number(), z.boolean()]) }).optional(),
};
// An array is a `channels` or `roles` value: Discord ids. Its bytes count toward the 32 KiB values bound like any value.
const ids = z.array(z.string().max(32));
export const ConfigValueSchema = z.union([z.string().max(CONFIG_LIMITS.text), z.number(), z.boolean(), ids]);
const channelTypes = z.array(z.enum(CONFIG_CHANNEL_KINDS)).min(1).optional();
const count = z.number().int().min(1).optional();
export const ConfigOptionSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("boolean"), default: z.boolean() }),
  z.strictObject({ ...base, type: z.literal("text"), default: z.string().max(CONFIG_LIMITS.text), multiline: z.boolean().optional(), max: z.number().int().min(1).max(CONFIG_LIMITS.text).optional() }),
  z.strictObject({ ...base, type: z.literal("number"), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.strictObject({ ...base, type: z.literal("select"), default: z.string(), choices: z.array(z.strictObject({ label: z.string().trim().min(1).max(200), value: z.string().max(CONFIG_LIMITS.text) })).min(1) }),
  // Pickers start unset: a bot-wide id for every server can't be right, so "" / [] is their only default.
  z.strictObject({ ...base, type: z.literal("channel"), default: z.literal("", "A channel setting starts unset: default \"\""), channelTypes, empty: z.string().max(200).optional() }),
  z.strictObject({ ...base, type: z.literal("channels"), default: z.array(z.string()).max(0, "A channels setting starts unset: default []"), channelTypes, max: count }),
  z.strictObject({ ...base, type: z.literal("role"), default: z.literal("", "A role setting starts unset: default \"\""), empty: z.string().max(200).optional() }),
  z.strictObject({ ...base, type: z.literal("roles"), default: z.array(z.string()).max(0, "A roles setting starts unset: default []"), max: count }),
  z.strictObject({ ...base, type: z.literal("duration"), default: z.number(), min: z.number().optional(), max: z.number().optional() }),
  z.strictObject({ ...base, type: z.literal("timezone"), default: z.string() }),
]);
export const ConfigSchemaSchema: z.ZodType<ConfigSchema> = z.record(ConfigKeySchema, ConfigOptionSchema).superRefine((schema, ctx) => {
  const issue = (name: string, message: string) => ctx.addIssue({ code: "custom", path: [name], message });
  for (const [name, field] of Object.entries(schema)) {
    const problem = configValueProblem(field, field.default);
    if (problem) issue(name, `Default: ${problem}`);
    if (isPickerField(field) && !isServerField(field)) issue(name, `A ${field.type} setting is chosen per server: remove scope: "bot"`);
    if ((field.type === "channel" || field.type === "channels") && field.channelTypes && new Set(field.channelTypes).size !== field.channelTypes.length) issue(name, "channelTypes must not repeat a kind");
    if ((field.type === "number" || field.type === "duration") && field.min !== undefined && field.max !== undefined && field.min > field.max) issue(name, "min must not be above max");
    if (field.type === "select" && new Set(field.choices.map(choice => choice.value)).size !== field.choices.length) issue(name, "Choice values must be unique");
    if (field.showIf) {
      const dependency = Object.hasOwn(schema, field.showIf.key) ? schema[field.showIf.key] : undefined;
      if (!dependency) issue(name, "showIf must name an existing option");
      else if (dependency.type === "channels" || dependency.type === "roles") issue(name, "showIf can't name a channels or roles option: it compares one value")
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
  // null resets to the inherited value; "" or [] stores "none chosen" for a channel or role setting.
  values: z.record(ConfigKeySchema, z.union([z.string(), z.number(), z.boolean(), ids]).nullable()), revision: z.number().int().nonnegative(), schemaVersion: z.string(),
});
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;
export const CopyTestSettingsSchema = z.strictObject({
  settings: z.array(z.strictObject({ key: z.string(), value: ConfigValueSchema })).min(1).max(100)
    .refine(settings => new Set(settings.map(setting => setting.key)).size === settings.length, "Choose each setting once")
    .describe("Selected test values, one per key"),
});
export type CopyTestSettings = z.infer<typeof CopyTestSettingsSchema>;
