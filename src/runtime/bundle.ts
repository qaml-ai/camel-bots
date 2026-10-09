import { posix } from "node:path";
import { build, type Plugin } from "esbuild";
import { z } from "zod";
import { HANDLERS, type BotManifest, type BotToolSpec, type HandlerName } from "../types.ts";
import { type CodeExecutor } from "./codemode.ts";
import { errorText } from "./rpc.ts";
import { EVENT_LIMITS, execute } from "./run.ts";

export const BUNDLE_LIMITS = Object.freeze({ files: 200, fileBytes: 256 * 1024, scriptBytes: 512 * 1024 });

const name = z.string().regex(/^[-_\p{Ll}\p{N}]{1,32}$/u, "lowercase letters, digits, - and _, at most 32");
const description = z.string().min(1).max(100);
const unique = (entries: { name: string }[]) => new Set(entries.map(entry => entry.name)).size === entries.length;

/** What a bot may declare of agents and tools (docs/agents.md). */
export const AGENT_LIMITS = Object.freeze({
  agents: 8, instructions: 30_000, tools: 32, maxSeconds: 1_800, toolSchemaBytes: 8 * 1024, toolsBytes: 48 * 1024,
  toolTimeoutMs: { default: 30_000, max: 120_000 },
});

/** BotManifest as Discord takes it: command and option names and descriptions, and at most 25 of each list. */
export const BotManifestSchema: z.ZodType<BotManifest> = z.strictObject({
  commands: z.array(z.strictObject({
    name,
    description,
    options: z.array(z.strictObject({
      name,
      description,
      type: z.enum(["string", "integer", "number", "boolean", "user", "channel"]),
      required: z.boolean().optional(),
      choices: z.array(z.strictObject({ name: z.string().min(1).max(100), value: z.union([z.string().max(100), z.number()]) })).max(25).optional(),
    })).max(25).optional(),
    ephemeral: z.boolean().optional(),
    modal: z.strictObject({
      title: z.string().min(1).max(45),
      fields: z.array(z.strictObject({
        id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "letters, digits, - and _, at most 40"),
        label: z.string().min(1).max(45),
        style: z.enum(["short", "paragraph"]).optional(),
        required: z.boolean().optional(),
        placeholder: z.string().max(100).optional(),
        min: z.number().int().min(0).max(4000).optional(),
        max: z.number().int().min(1).max(4000).optional(),
      })).min(1).max(5).refine(fields => new Set(fields.map(field => field.id)).size === fields.length, "field ids must be unique"),
    }).optional(),
  }).refine(command => !(command.modal && command.options?.length), "a command with a modal has no options")).max(25).refine(unique, "command names must be unique").optional(),
  schedules: z.array(z.strictObject({
    name: z.string().min(1).max(64),
    every: z.union([
      z.string().regex(/^\S+( \S+){4}$/, "a cron string has five fields"),
      z.number().int().min(60_000, "at least a minute").max(31 * 24 * 3600_000, "at most 31 days"),
    ]),
  })).max(25).refine(unique, "schedule names must be unique").optional(),
  agents: z.record(name, z.strictObject({
    instructions: z.string().min(1).max(AGENT_LIMITS.instructions),
    model: z.string().min(1).max(200).optional(),
    thinking: z.enum(["off", "minimal", "low", "medium", "high"]).optional(),
    builtins: z.array(z.enum(["web", "code", "files"])).refine(list => new Set(list).size === list.length, "built-ins must be unique").optional(),
    tools: z.array(z.string()).max(AGENT_LIMITS.tools).optional(),
    limits: z.strictObject({
      maxSeconds: z.number().int().min(30).max(AGENT_LIMITS.maxSeconds).optional(),
      maxUsd: z.number().positive().max(100).optional(),
    }).optional(),
  })).refine(agents => Object.keys(agents).length <= AGENT_LIMITS.agents, `at most ${AGENT_LIMITS.agents} agents`).optional(),
});

const ToolSpecSchema = z.strictObject({
  description: z.string().min(1).max(1_000),
  input: z.record(z.string(), z.unknown())
    .refine(input => input.type === "object", "must be a JSON Schema for an object: { type: \"object\", properties: {...} }")
    .refine(input => Buffer.byteLength(JSON.stringify(input)) <= AGENT_LIMITS.toolSchemaBytes, `at most ${AGENT_LIMITS.toolSchemaBytes} bytes of JSON`),
  timeoutMs: z.number().int().min(1_000).max(AGENT_LIMITS.toolTimeoutMs.max).optional(),
  cpuMs: z.number().int().min(1).max(EVENT_LIMITS.max.cpuMs).optional(),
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

/** The bot's own files and nothing else: imports are relative, and resolve to one of them. */
function files(sources: Record<string, string>): Plugin {
  const extensions = ["", ".ts", ".js", ".mts", ".mjs", ".json", "/index.ts", "/index.js"];
  return {
    name: "bot-files",
    setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        const base = args.kind === "entry-point" ? "/" : posix.dirname(args.importer);
        if (args.kind !== "entry-point" && !args.path.startsWith(".")) return { errors: [{ text: `Cannot import "${args.path}": a bot imports only its own files` }] };
        const path = posix.join(base, args.path).slice(1);
        const found = extensions.map(extension => path + extension).find(candidate => Object.hasOwn(sources, candidate));
        if (found === undefined) return { errors: [{ text: `Cannot find "${args.path}" among the bot's files` }] };
        return { path: `/${found}`, namespace: "bot" };
      });
      build.onLoad({ filter: /.*/, namespace: "bot" }, args => {
        const path = args.path.slice(1);
        const loader = path.endsWith(".json") ? "json" : /\.m?js$/.test(path) ? "js" : "ts";
        return { contents: sources[path], loader };
      });
    },
  };
}

/** What is wrong with a bot's files, each problem with its file and line where known. */
export class BundleError extends Error {
  readonly problems: Array<{ file?: string; line?: number; message: string }>;
  constructor(summary: string, problems: Array<{ file?: string; line?: number; message: string }>) {
    super(`${summary}${problems.length ? `:\n${problems.map(({ file, line, message }) => file ? `${file}${line ? `:${line}` : ""}: ${message}` : message).join("\n")}` : ""}`);
    this.name = "BundleError";
    this.problems = problems;
  }
}
const problem = (summary: string, message: string, file?: string) => new BundleError(summary, [{ ...(file ? { file } : {}), message }]);

/**
 * Bundle a bot's files (TypeScript or JavaScript, `entry` among them) to one script that sets `__bot` to the entry's
 * exports, compiled once here for every event the version runs (prelude.js loads it), and read its manifest
 * (`export const manifest = {...}`) and its handlers by loading it in the sandbox: its top level is the bot's code,
 * never run here. Throws a BundleError with what is wrong: a build error, a module that does not load, or an invalid
 * manifest.
 */
export async function bundleBot(sources: Record<string, string>, entry: string, options: { pool?: CodeExecutor } = {}): Promise<{ script: string; manifest: BotManifest; handlers: HandlerName[] }> {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) throw problem("Too many files", `A bot has at most ${BUNDLE_LIMITS.files} files`);
  for (const path of paths) {
    if (typeof sources[path] !== "string" || Buffer.byteLength(sources[path]) > BUNDLE_LIMITS.fileBytes) throw problem("A file is too large", `at most ${BUNDLE_LIMITS.fileBytes} bytes of text`, path);
  }
  if (!Object.hasOwn(sources, entry)) throw problem("No entry", `The entry ${entry} is not among the bot's files`);
  const built = await build({
    entryPoints: [entry], bundle: true, write: false, format: "iife", globalName: "__bot", platform: "neutral", target: "es2023",
    plugins: [files(sources)], logLevel: "silent", legalComments: "none", charset: "utf8",
  }).catch((error: { errors?: { text: string; location?: { file: string; line: number } | null }[] }) => {
    throw new BundleError("The bot does not build", (error.errors ?? []).slice(0, 20).map(({ text, location }) =>
      location ? { file: location.file.replace(/^bot:\//, ""), line: location.line, message: text } : { message: text }));
  });
  const script = built.outputFiles[0].text;
  if (Buffer.byteLength(script) > BUNDLE_LIMITS.scriptBytes) throw problem("Too large", `The bundled script is over ${BUNDLE_LIMITS.scriptBytes} bytes`);
  return { script, ...await loadScript(script, options) };
}

/**
 * Load a bundled script in the sandbox, as the current runtime runs it (its top level, not a handler): its manifest and
 * which of the runtime's handlers its default export has (message, command, interaction, schedule, in that order), or
 * a BundleError when it does not load, has no handlers, or its manifest is invalid. A rollback checks an old version's
 * script this way before releasing it again.
 */
export async function loadScript(script: string, options: { pool?: CodeExecutor } = {}): Promise<{ manifest: BotManifest; handlers: HandlerName[] }> {
  const { result } = await execute({
    script, event: null, handler: null, limits: { ...EVENT_LIMITS.defaults, cpuMs: 1_000, wallMs: 10_000 },
    bridge: { names: [], call: async () => null }, ...(options.pool ? { pool: options.pool } : {}),
  }).catch(error => { throw problem("The bot does not load", errorText(error)); });
  if (!result.ok) throw problem("The bot does not load", `${result.error.message}${result.error.stack ? `\n${result.error.stack}` : ""}`);
  // Its other functions are the bot's own business: the runtime never calls them. (Lists, whatever the sandbox returned.)
  const listed: unknown[] = Array.isArray(result.handlers) ? result.handlers : [];
  const handlers = HANDLERS.filter(name => listed.includes(name));
  if (!handlers.length) {
    const others = (Array.isArray(result.others) ? result.others : []).filter((name): name is string => typeof name === "string").slice(0, 10).map(name => `\`${name.slice(0, 40)}\``);
    const found = others.length ? ` (it has ${others.join(", ")}, which ${others.length === 1 ? "is not a handler" : "are not handlers"})` : "";
    throw problem("No handlers", `The bot's default export has no handlers: export default { async message(event, ctx) {} }, and command, interaction or schedule${found}`);
  }
  const manifest = BotManifestSchema.safeParse(result.manifest ?? {});
  if (!manifest.success) throw new BundleError("Invalid manifest", manifest.error.issues.map(issue => ({ message: `manifest${issue.path.map(part => typeof part === "number" ? `[${part}]` : `.${String(part)}`).join("")}: ${issue.message}` })));
  const tools = toolSpecs(result.tools);
  if ("problems" in tools) throw new BundleError("Invalid tools", tools.problems.map(message => ({ message })));
  // An agent's tools must be the bot's.
  const known = new Set(tools.tools.map(tool => tool.name));
  const unknown = Object.entries(manifest.data.agents ?? {}).flatMap(([agent, config]) => (config.tools ?? []).filter(tool => !known.has(tool)).map(tool => `manifest.agents.${agent}.tools: the bot has no tool ${tool}`));
  if (unknown.length) throw new BundleError("Invalid manifest", unknown.map(message => ({ message })));
  return { manifest: { ...manifest.data, ...(tools.tools.length ? { tools: tools.tools } : {}) }, handlers };
}
