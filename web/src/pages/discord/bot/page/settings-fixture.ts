import type { BotConfigView, ConfigSchema, ConfigSource, ConfigValue } from "@shared/bot-config";

/** For the Settings tests: a bot's settings with one row of every kind, three groups, and one row another row hides. */
export const C1 = "910000000000000001", C2 = "910000000000000002", C3 = "910000000000000003";
export const R1 = "915000000000000001", R2 = "915000000000000002";

export const SCHEMA: ConfigSchema = {
  enabled: { type: "boolean", label: "Enabled", description: "Turn game night on or off.", default: true },
  greeting: { type: "text", label: "Greeting", default: "Hello!", multiline: true, max: 200, group: "Messages", showIf: { key: "enabled", equals: true } },
  tone: { type: "select", label: "Tone", default: "friendly", group: "Messages", choices: [{ label: "Friendly", value: "friendly" }, { label: "Formal", value: "formal" }] },
  cooldown: { type: "number", label: "Cooldown", description: "Seconds between rolls.", default: 30, min: 0, max: 3600 },
  note: { type: "text", label: "Note", default: "" },
  results: { type: "channel", label: "Results channel", description: "Where results get posted.", default: "", group: "Server", empty: "Where the command ran" },
  watched: { type: "channels", label: "Watched channels", default: [], group: "Server", max: 2 },
  master: { type: "role", label: "Game master role", default: "", group: "Server" },
  pings: { type: "roles", label: "Roles to ping", default: [], group: "Server" },
  every: { type: "duration", label: "Reminder every", default: 3_600_000, min: 60_000, max: 604_800_000, group: "Server" },
  zone: { type: "timezone", label: "Time zone", default: "UTC", group: "Server" },
};

/** Settings as the server answers them: in a server ("g1") unless told otherwise, with `saved` as what this place saved of its own. */
export function view(saved: Record<string, ConfigValue> = {}, more: Partial<BotConfigView> = {}): BotConfigView {
  const inherited = Object.fromEntries(Object.entries(SCHEMA).map(([key, option]) => [key, option.default])) as Record<string, ConfigValue>;
  const sources = Object.fromEntries(Object.keys(SCHEMA).map(key => [key, Object.hasOwn(saved, key) ? "guild" : "default"])) as Record<string, ConfigSource>;
  return {
    schema: SCHEMA, values: { ...inherited, ...saved }, resetKeys: [], revision: 4, schemaVersion: "1", guild: "g1", guilds: [{ id: "g1", name: "Dice Goblins" }],
    overrides: saved, inheritedValues: inherited, sources, baseRevision: 9, overflowingGuilds: [], ...more,
  };
}
