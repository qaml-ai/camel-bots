import { z } from "zod";
import { ConfigSchemaSchema } from "./config-schema.ts";
import { uiFromDescribed } from "../shared/bot-ui.ts";
import { modalProblems } from "../discord/modals.ts";
import { COMMAND_NAME_RULE, MODAL_NAME, isCommandName } from "../discord/validate.ts";
import { CHANNEL_KINDS, Limits } from "../discord/api.ts";
import { commandLayoutProblems, commandSizeProblems } from "../discord/commands.ts";
import { COMMAND_PERMISSIONS, HANDLERS, type BotModal, type BotManifest, type BotToolSpec, type HandlerName } from "../types.ts";
import { SANDBOX_LIMITS, type CodeExecutor } from "./codemode.ts";
import { errorText } from "./rpc.ts";
import { BUNDLE_LIMITS, BundleError, builds as processBuilds, problem, type Builds } from "./build.ts";
import { EVENT_LIMITS, execute, sandboxCode, type ScriptRun } from "./run.ts";
import { mapStack } from "./source-map.ts";
import { TIER_LIMITS } from "../shared/tiers.ts";
import { VoiceCharacterSchema } from "./voice-character.ts";
import { REALTIME_ONLY, removedVoiceCalls } from "./voice-removed.ts";

export { BUNDLE_LIMITS, BundleError };

const name = z.string().regex(/^[-_\p{Ll}\p{N}]{1,32}$/u, "lowercase letters, digits, - and _, at most 32");
/** A command's, group's or option's name, as Discord takes it (any script). */
const commandName = z.string().refine(isCommandName, COMMAND_NAME_RULE);
const description = z.string().min(1).max(100);
const MODAL_LIMIT = Limits.modals;
/** An attachment option's file type: one of Discord's groups, or a dot-prefixed extension. */
const FILE_TYPE = /^(image|video|audio|\.[A-Za-z0-9]{1,16})$/;
const unique = (entries: { name: string }[]) => new Set(entries.map(entry => entry.name)).size === entries.length;

/** What a bot may declare of agents and tools (docs/agents.md). */
export const AGENT_LIMITS = Object.freeze({
  agents: 8, instructions: 30_000, tools: 32, maxSeconds: 1_800, toolSchemaBytes: 8 * 1024, toolsBytes: 48 * 1024,
  contextTokens: { min: 20_000, max: 1_000_000 }, // camelRun's MIN_CONTEXT_TOKENS is 20,000.
  toolTimeoutMs: { default: 30_000, max: 120_000 },
});

/** A form (a modal), checked as the edge builds it for Discord (src/discord/modals.ts): one rule, one message. */
const form = z.custom<BotModal>().superRefine((value, ctx) => {
  for (const message of modalProblems("modal", value)) ctx.addIssue({ code: "custom", message: message.replace(/^modal\.?/, "") || message });
});

/** BotManifest as Discord takes it: command and option names and descriptions, and at most 25 of each list. */
export const BotManifestSchema: z.ZodType<BotManifest> = z.strictObject({
  storage: z.enum(["bot", "server"]).optional(),
  migrations: z.array(z.string().min(1)).optional(),
  sharedMigrations: z.array(z.string().min(1)).optional(),
  config: ConfigSchemaSchema.optional(),
  commands: z.array(z.strictObject({
    name: commandName,
    description,
    options: z.array(z.strictObject({
      name: commandName,
      description,
      type: z.enum(["string", "integer", "number", "boolean", "user", "channel", "role", "mentionable", "attachment"]),
      required: z.boolean().optional(),
      choices: z.array(z.strictObject({ name: z.string().min(1).max(100), value: z.union([z.string().max(100), z.number()]) })).max(25).optional(),
      fileTypes: z.array(z.string().regex(FILE_TYPE, "image, video, audio, or an extension such as .pdf")).min(1).max(10).optional(),
      channelTypes: z.array(z.enum(Object.keys(CHANNEL_KINDS) as [keyof typeof CHANNEL_KINDS, ...Array<keyof typeof CHANNEL_KINDS>])).min(1).max(Object.keys(CHANNEL_KINDS).length).optional(),
    }).refine(option => !option.fileTypes || option.type === "attachment", "only attachment options have fileTypes")
      .refine(option => !option.channelTypes || option.type === "channel", "only channel options have channelTypes")).max(25).optional(),
    group: commandName.optional(),
    ephemeral: z.boolean().optional(),
    dms: z.boolean().optional(),
    userInstall: z.boolean().optional(),
    requires: z.array(z.enum(COMMAND_PERMISSIONS)).min(1).refine(list => new Set(list).size === list.length, "permissions must be unique").optional(),
    modal: z.union([z.string().regex(MODAL_NAME, "the name of one of the manifest's modals"), form]).optional(),
  }).refine(command => !(command.modal && command.options?.length), "a command with a modal has no options")
    .refine(command => !(command.userInstall && command.requires), "a command with requires can't be user-installed (userInstall)"))
    .refine(commands => new Set(commands.map(command => `${command.group ?? ""} ${command.name}`)).size === commands.length, "two commands in one group (or two outside groups) can't share a name; in different groups they can").superRefine((commands, ctx) => {
      for (const message of [...commandLayoutProblems(commands), ...commandSizeProblems(commands)]) ctx.addIssue({ code: "custom", message });
    }).optional(),
  modals: z.record(z.string().regex(MODAL_NAME, "lowercase letters, digits, - and _, at most 32"), form)
    .refine(modals => Object.keys(modals).length <= MODAL_LIMIT, `at most ${MODAL_LIMIT} modals`).optional(),
  webhooks: z.array(z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/) })).max(10).refine(unique, "webhook names must be unique").optional(),
  feeds: z.array(z.strictObject({ url: z.url().max(2048).refine(url => { if (!URL.canParse(url)) return false; const u = new URL(url); return u.protocol === "https:" && !u.username && !u.password; }, "feeds need public HTTPS URLs without credentials"), name: z.string().min(1).max(64).refine(name => !!name.trim(), "a feed name cannot be blank").optional() })).max(20).refine(entries => new Set(entries.map(e => URL.canParse(e.url) ? new URL(e.url).href.split("#")[0] : e.url)).size === entries.length, "feed URLs must be unique").optional(),
  schedules: z.array(z.strictObject({
    name: z.string().min(1).max(64),
    every: z.union([
      z.string().regex(/^\S+( \S+){4}$/, "a cron string has five fields"),
      z.number().int().min(60_000, "at least a minute").max(31 * 24 * 3600_000, "at most 31 days"),
    ]),
    scope: z.enum(["bot", "guild"]).optional(),
  })).max(TIER_LIMITS.pro.maxSchedulesPerBot, `at most ${TIER_LIMITS.pro.maxSchedulesPerBot} schedules`).refine(unique, "schedule names must be unique").optional(),
  agents: z.record(name, z.strictObject({
    instructions: z.string().min(1).max(AGENT_LIMITS.instructions),
    model: z.string().min(1).max(200).optional(),
    thinking: z.enum(["off", "minimal", "low", "medium", "high"]).optional(),
    builtins: z.array(z.enum(["web", "code", "files", "images"])).refine(list => new Set(list).size === list.length, "built-ins must be unique").optional(),
    tools: z.array(z.string()).max(AGENT_LIMITS.tools).optional(),
    limits: z.strictObject({
      maxSeconds: z.number().int().min(30).max(AGENT_LIMITS.maxSeconds).optional(),
      maxUsd: z.number().positive().max(100).optional(),
      contextTokens: z.number().int().min(AGENT_LIMITS.contextTokens.min).max(AGENT_LIMITS.contextTokens.max).optional(),
    }).optional(),
  })).refine(agents => Object.keys(agents).length <= AGENT_LIMITS.agents, `at most ${AGENT_LIMITS.agents} agents`).optional(),
  channels: z.boolean().optional(),
  history: z.boolean().optional(),
  moderation: z.boolean().optional(),
  roles: z.boolean().optional(),
  manageChannels: z.boolean().optional(),
  manageRoles: z.boolean().optional(),
  mentionEveryone: z.boolean().optional(),
  mentionRoles: z.boolean().optional(),
  moveMembers: z.boolean().optional(),
  robloxRanks: z.boolean().optional(),
  erlc: z.object({
    secret: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "a secret's name, like ERLC_SERVER_KEY").optional(),
    events: z.array(z.enum(["join", "leave", "kill", "command", "modcall", "emergency"])).min(1).optional(),
  }).strict().optional(),
  erlcCommands: z.boolean().optional(),
  manageExpressions: z.boolean().optional(),
  pins: z.boolean().optional(),
  scheduledEvents: z.boolean().optional(),
  manageEvents: z.boolean().optional(),
  reactions: z.boolean().optional(),
  members: z.boolean().optional(),
  presence: z.boolean().optional(),
  messages: z.boolean().optional(),
  edits: z.boolean().optional(),
  hearBots: z.union([z.boolean(), z.literal("camel")]).optional(),
  messageEvents: z.enum(["all", "addressed"]).optional(),
  dmChat: z.boolean().optional(),
  voice: z.boolean().optional(),
  boosts: z.boolean().optional(),
  listen: z.boolean().optional(),
  recordVoice: z.boolean().optional(),
  speak: z.boolean().optional(),
  playAudio: z.boolean().optional(),
  voiceReplies: z.enum(["both", "speak", "text"]).optional(),
  voiceCharacter: VoiceCharacterSchema.optional(),
  wakeWords: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  autoJoin: z.union([z.boolean(), z.array(z.string().regex(/^\d{17,20}$/, "a voice channel's id")).min(1).max(25)]).optional(),
  speechEvents: z.enum(["all", "addressed"]).optional(),
  followUpSeconds: z.number().int().min(0).max(120).optional(),
  audit: z.boolean().optional(),
  invites: z.boolean().optional(),
  joinServers: z.boolean().optional(),
  // Twitch channels by login (src/app/twitch.ts): TWITCH_LIMITS.channelsPerBot, with those its code follows.
  twitch: z.strictObject({
    channels: z.array(z.string().regex(/^[A-Za-z0-9_]{1,25}$/, "a Twitch login: letters, digits and _, as in twitch.tv/<login>")).max(100).optional(),
    events: z.array(z.enum(["online", "offline"])).min(1).max(2).optional(),
  }).optional(),
}).superRefine((manifest, ctx) => {
  for (const [i, command] of (manifest.commands ?? []).entries()) {
    if (typeof command.modal === "string" && !manifest.modals?.[command.modal]) {
      ctx.addIssue({ code: "custom", path: ["commands", i, "modal"], message: `the manifest has no modal "${command.modal}" (add it to modals)` });
    }
    if (command.dms && command.requires) {
      ctx.addIssue({ code: "custom", path: ["commands", i, "dms"], message: "a command with requires can't be used in DMs (dms)" });
    }
  }
});

const ToolSpecSchema = z.strictObject({
  description: z.string().min(1).max(1_000),
  input: z.record(z.string(), z.unknown())
    .refine(input => input.type === "object", "must be a JSON Schema for an object: { type: \"object\", properties: {...} }")
    .refine(input => Buffer.byteLength(JSON.stringify(input)) <= AGENT_LIMITS.toolSchemaBytes, `at most ${AGENT_LIMITS.toolSchemaBytes} bytes of JSON`),
  timeoutMs: z.number().int().min(1_000).max(AGENT_LIMITS.toolTimeoutMs.max).optional(),
  cpuMs: z.number().int().min(1).max(EVENT_LIMITS.max.cpuMs).optional(),
  working: z.string().trim().min(1).max(80).regex(/^[^\r\n]*$/, "one line").optional(),
});
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The `tools` export as the prelude described it, checked: the version's tool list, or the problems with it. */
function toolSpecs(described: unknown): { tools: BotToolSpec[] } | { problems: string[] } {
  if (described === null || described === undefined) return { tools: [] };
  if (typeof described !== "object" || Array.isArray(described)) return { problems: ["tools: the export must be an object of tools"] };
  if ("invalid" in described) return { problems: [String((described as { invalid: unknown }).invalid)] };
  const entries = Object.entries(described as Record<string, Record<string, unknown>>);
  const problems: string[] = [];
  if (entries.length > AGENT_LIMITS.tools) problems.push(`tools: at most ${AGENT_LIMITS.tools}`);
  const tools: BotToolSpec[] = [];
  for (const [toolName, spec] of entries) {
    if (!TOOL_NAME.test(toolName)) { problems.push(`tools.${toolName}: a tool's name is 1-64 lowercase letters, digits and _, starting with a letter`); continue; }
    const defined = Object.fromEntries(Object.entries(spec).filter(([, value]) => value !== undefined));
    const parsed = ToolSpecSchema.safeParse(defined);
    if (!parsed.success) { for (const issue of parsed.error.issues) problems.push(`tools.${toolName}${issue.path.map(part => `.${String(part)}`).join("")}: ${issue.message}`); continue; }
    tools.push({ name: toolName, ...parsed.data });
  }
  if (Buffer.byteLength(JSON.stringify(tools)) > AGENT_LIMITS.toolsBytes) problems.push(`tools: their descriptions and schemas add up to more than ${AGENT_LIMITS.toolsBytes} bytes of JSON`);
  return problems.length ? { problems } : { tools };
}

/** A script's load (loadScript): its top level alone, no event, with two seconds of CPU (for large multi-module bundles). */
const loadRun = (script: string): ScriptRun => ({ script, event: null, handler: null, limits: { ...EVENT_LIMITS.defaults, cpuMs: 2_000, wallMs: 10_000 } });

/**
 * How long the code v8-exec gets to load this script is, in characters (the prelude and the script, as loadScript sends
 * them): past SANDBOX_LIMITS.codeCharacters, the bot can't load or run. An event's run is a little longer still, by its
 * event. A bot's template modules are checked against this before they are written (src/templates/fit.ts).
 */
export const loadCharacters = (script: string): number => sandboxCode(loadRun(script)).length;

/**
 * Bundle a bot's files (TypeScript or JavaScript, `entry` among them) to one script that sets `__bot` to the entry's
 * exports, compiled once (Builds.bundleMapped, build.ts) for every event the version runs (prelude.js loads it), with its
 * source map (kept beside the version, never given to bot code), and read its manifest (`export const manifest = {...}`)
 * and its handlers by loading it in the sandbox: its top level is the bot's code, never run here. Throws a BundleError
 * with what is wrong: a build error, a module that does not load, or an invalid manifest.
 */
export async function bundleBot(sources: Record<string, string>, entry: string, options: { pool?: CodeExecutor; builds?: Builds } = {}): Promise<{ script: string; sourceMap: string; manifest: BotManifest; handlers: HandlerName[] }> {
  const { script, sourceMap } = await (options.builds ?? processBuilds).bundleMapped(sources, entry);
  if (Buffer.byteLength(script) > BUNDLE_LIMITS.scriptBytes) throw problem("Too large", `The bundled script is over ${BUNDLE_LIMITS.scriptBytes} bytes`);
  // Said here, in words, rather than as the sandbox's own refusal ("Invalid or oversized code") from the load.
  const characters = loadCharacters(script);
  if (characters > SANDBOX_LIMITS.codeCharacters) {
    throw problem("Too large", `The bot is too big to run. Its bundled code comes to ${characters.toLocaleString("en-US")} characters with the runtime's, and the sandbox takes ${SANDBOX_LIMITS.codeCharacters.toLocaleString("en-US")} at most. Make it smaller, with fewer modules or less code of its own.`);
  }
  const loaded = await loadScript(script, { ...(options.pool ? { pool: options.pool } : {}), sourceMap });
  const removed = removedVoiceCalls(script);
  if (removed.length) throw new BundleError("Removed voice APIs", removed.map(message => ({ message })));
  return { script, sourceMap, ...loaded };
}

/**
 * Load a bundled script in the sandbox, as the current runtime runs it (its top level, not a handler): its manifest and
 * which of the runtime's handlers its default export has (message, command, interaction, schedule, in that order), or
 * a BundleError when it does not load, has no handlers, or its manifest is invalid. A rollback checks an old version's
 * script this way before releasing it again. With the script's `sourceMap`, a load's error names the bot's files and
 * lines (source-map.ts); the map goes nowhere else.
 */
export async function loadScript(script: string, options: { pool?: CodeExecutor; sourceMap?: string } = {}): Promise<{ manifest: BotManifest; handlers: HandlerName[] }> {
  const { result } = await execute({
    ...loadRun(script), bridge: { names: [], call: async () => null }, ...(options.pool ? { pool: options.pool } : {}),
  }).catch(error => { throw problem("The bot does not load", errorText(error)); });
  // The stack's places, as an event's error maps them (run.ts); the message is the bot's own words, cut with no "…".
  if (!result.ok) throw problem("The bot does not load", `${result.error.message}${result.error.stack ? `\n${mapStack(result.error.stack, { script, sourceMap: options.sourceMap })}` : ""}`);
  // Its other functions are the bot's own business: the runtime never calls them. (Lists, whatever the sandbox returned.)
  const listed: unknown[] = Array.isArray(result.handlers) ? result.handlers : [];
  const handlers = HANDLERS.filter(name => listed.includes(name));
  if (!handlers.length) {
    const others = (Array.isArray(result.others) ? result.others : []).filter((name): name is string => typeof name === "string").slice(0, 10).map(name => `\`${name.slice(0, 40)}\``);
    const found = others.length ? ` (it has ${others.join(", ")}, which ${others.length === 1 ? "is not a handler" : "are not handlers"})` : "";
    throw problem("No handlers", `The bot's default export has no handlers: export default { async message(event, ctx) {} }, and command, interaction or schedule${found}`);
  }
  // A lost named export used to check and release successfully with no commands. Message-only modules may omit it.
  if (result.manifest == null && handlers.includes("command")) {
    throw problem("Missing manifest", "A bot with a command handler needs a named manifest export: export const manifest = { commands: [...] }. Check that bot.ts exports it (also when it comes from another file).");
  }
  const manifest = BotManifestSchema.safeParse(result.manifest ?? {});
  if (!manifest.success) throw new BundleError("Invalid manifest", manifest.error.issues.map(issue => ({ message: `manifest${issue.path.map(part => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("")}: ${issue.message}` })));
  const tools = toolSpecs(result.tools);
  if ("problems" in tools) throw new BundleError("Invalid tools", tools.problems.map(message => ({ message })));
  // An agent's tools must be the bot's.
  const known = new Set(tools.tools.map(tool => tool.name));
  const unknown = Object.entries(manifest.data.agents ?? {}).flatMap(([agent, config]) => (config.tools ?? []).filter(tool => !known.has(tool)).map(tool => `manifest.agents.${agent}.tools: the bot has no tool ${tool}`));
  if (unknown.length) throw new BundleError("Invalid manifest", unknown.map(message => ({ message })));
  // Its pages' data and methods (docs/design/pages.md §3), as the prelude described them.
  const ui = uiFromDescribed(result.ui);
  if ("problems" in ui) throw new BundleError("Invalid ui", ui.problems.map(message => ({ message })));
  if (manifest.data.feeds?.length && !handlers.includes("feed")) throw problem("Missing feed handler", "manifest.feeds needs a feed handler");
  // Reactions, voice and boosts reach a bot only when its manifest asks, and run its handler for them: both or neither.
  const paired = ([["reaction", "reactions"], ["voice", "voice"], ["boost", "boosts"]] as const).flatMap(([handler, flag]) =>
    handlers.includes(handler) === (manifest.data[flag] === true) ? []
      : [handlers.includes(handler) ? `the ${handler} handler needs \`${flag}: true\` in the manifest` : `manifest.${flag}: true needs a ${handler} handler`]);
  // Members, audit entries and speech too, but their flags also do more (listMembers, fetchAuditLog, joining voice
  // calls, where a voice model does the talking): one alone is fine.
  // And `authorized` (ctx.discord.addToServer can run from a command too, so `joinServers` alone is fine), and
  // `presence` (getPresence reads without it).
  for (const [handler, flag] of [["member", "members"], ["audit", "audit"], ["speech", "listen"], ["authorized", "joinServers"], ["presence", "presence"], ["recording", "recordVoice"]] as const) {
    if (handlers.includes(handler) && manifest.data[flag] !== true) paired.push(`the ${handler} handler needs \`${flag}: true\` in the manifest`);
  }
  // An ER:LC log feed needs to know whose server: `erlc` names its key's secret (`erlc: {}` for ERLC_SERVER_KEY).
  if (handlers.includes("erlc") && !manifest.data.erlc) paired.push("the erlc handler needs `erlc: {}` in the manifest (with `secret`, the bot's secret holding the server key, when it isn't ERLC_SERVER_KEY)");
  // Twitch channels going live reach the twitch handler: `twitch` with it, or neither.
  if (handlers.includes("twitch") !== (manifest.data.twitch !== undefined)) {
    paired.push(handlers.includes("twitch") ? "the twitch handler needs `twitch` in the manifest (`twitch: { channels: [\"shroud\"], events: [\"online\"] }`)" : "manifest.twitch needs a twitch handler");
  }
  // Edits and deletes likewise: `edits` with either handler, or neither.
  const hearsEdits = handlers.includes("messageEdited") || handlers.includes("messageDeleted");
  if (hearsEdits !== (manifest.data.edits === true)) {
    paired.push(hearsEdits ? `the ${handlers.includes("messageEdited") ? "messageEdited" : "messageDeleted"} handler needs \`edits: true\` in the manifest` : "manifest.edits: true needs a messageEdited or messageDeleted handler");
  }
  // Voice calls are realtime (2026-10-19): a voice model hears the call and answers aloud itself, so what shaped the
  // bot's own spoken answers is gone. Said here, with what to do instead, rather than as unknown keys.
  for (const key of ["voiceReplies", "speechEvents", "followUpSeconds"] as const) {
    if (manifest.data[key] !== undefined) paired.push(`manifest.${key} was removed: ${REALTIME_ONLY}. Delete \`${key}\``);
  }
  // Listening only, what is heard goes nowhere but its speech handler (or its recordings); talking, the voice model answers.
  if (manifest.data.listen === true && manifest.data.speak !== true && manifest.data.recordVoice !== true && !handlers.includes("speech")) {
    paired.push("manifest.listen: true needs a speech handler (or `speak: true`, to talk through its voice model, or `recordVoice: true`, to record the call)");
  }
  if (manifest.data.speak === true && manifest.data.listen !== true) paired.push("manifest.speak: true needs `listen: true` (a bot talks in a call it joined)");
  if (manifest.data.playAudio === true && manifest.data.speak !== true) paired.push("manifest.playAudio: true needs `speak: true` (a bot plays audio in a call it talks in)");
  if (manifest.data.autoJoin !== undefined && manifest.data.listen !== true) paired.push("manifest.autoJoin needs `listen: true` (it is about joining voice calls)");
  if (manifest.data.wakeWords !== undefined && manifest.data.listen !== true) paired.push("manifest.wakeWords needs `listen: true` (they are the names it answers to in voice calls)");
  if (manifest.data.recordVoice === true && manifest.data.listen !== true) paired.push("manifest.recordVoice: true needs `listen: true` (it records the calls it joins)");
  // Bots' messages reach only the message handler.
  if (manifest.data.webhooks?.length && !handlers.includes("webhook")) paired.push("manifest.webhooks needs a webhook handler");
  if (manifest.data.hearBots && !handlers.includes("message")) paired.push("manifest.hearBots needs a message handler");
  // So do people's DMs with the shared app.
  if (manifest.data.dmChat && !handlers.includes("message")) paired.push("manifest.dmChat needs a message handler (it is people's DMs to the bot)");
  if (paired.length) throw new BundleError("Invalid manifest", paired.map(message => ({ message })));
  return { manifest: { ...manifest.data, ...(tools.tools.length ? { tools: tools.tools } : {}), ...(ui.ui ? { ui: ui.ui } : {}) }, handlers };
}
