import { posix } from "node:path";
import { build, type Plugin } from "esbuild";
import { z } from "zod";
import type { BotManifest } from "../types.ts";
import { type CodeExecutor } from "./codemode.ts";
import { errorText } from "./rpc.ts";
import { EVENT_LIMITS, execute } from "./run.ts";

export const BUNDLE_LIMITS = Object.freeze({ files: 200, fileBytes: 256 * 1024, scriptBytes: 512 * 1024 });

const name = z.string().regex(/^[-_\p{Ll}\p{N}]{1,32}$/u, "lowercase letters, digits, - and _, at most 32");
const description = z.string().min(1).max(100);
const unique = (entries: { name: string }[]) => new Set(entries.map(entry => entry.name)).size === entries.length;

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
});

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

/**
 * Bundle a bot's files (TypeScript or JavaScript, `entry` among them) to one script that sets `__bot` to the entry's
 * exports, compiled once here for every event the version runs (prelude.js loads it), and read its manifest
 * (`export const manifest = {...}`) by loading it in the sandbox: its top level is the bot's code, never run here.
 * Throws with what is wrong: a build error, a module that does not load, or an invalid manifest.
 */
export async function bundleBot(sources: Record<string, string>, entry: string, options: { pool?: CodeExecutor } = {}): Promise<{ script: string; manifest: BotManifest }> {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) throw new Error(`A bot has at most ${BUNDLE_LIMITS.files} files`);
  for (const path of paths) {
    if (typeof sources[path] !== "string" || Buffer.byteLength(sources[path]) > BUNDLE_LIMITS.fileBytes) throw new Error(`${path} is not text of at most ${BUNDLE_LIMITS.fileBytes} bytes`);
  }
  if (!Object.hasOwn(sources, entry)) throw new Error(`The entry ${entry} is not among the bot's files`);
  const built = await build({
    entryPoints: [entry], bundle: true, write: false, format: "iife", globalName: "__bot", platform: "neutral", target: "es2023",
    plugins: [files(sources)], logLevel: "silent", legalComments: "none", charset: "utf8",
  }).catch((error: { errors?: { text: string; location?: { file: string; line: number } | null }[] }) => {
    throw new Error(`The bot does not build:\n${(error.errors ?? []).slice(0, 10).map(({ text, location }) => location ? `${location.file.replace(/^bot:\//, "")}:${location.line}: ${text}` : text).join("\n")}`);
  });
  const script = built.outputFiles[0].text;
  if (Buffer.byteLength(script) > BUNDLE_LIMITS.scriptBytes) throw new Error(`The bundled script is over ${BUNDLE_LIMITS.scriptBytes} bytes`);
  const { result } = await execute({
    script, event: null, handler: null, limits: { ...EVENT_LIMITS.defaults, cpuMs: 1_000, wallMs: 10_000 },
    bridge: { names: [], call: async () => null }, ...(options.pool ? { pool: options.pool } : {}),
  }).catch(error => { throw new Error(`The bot does not load: ${errorText(error)}`); });
  if (!result.ok) throw new Error(`The bot does not load: ${result.error.message}${result.error.stack ? `\n${result.error.stack}` : ""}`);
  if (!result.handlers?.length) throw new Error("The bot's default export has no handlers: export default { async message(event, ctx) {} }, and command, interaction or schedule");
  const manifest = BotManifestSchema.safeParse(result.manifest ?? {});
  if (!manifest.success) throw new Error(`Invalid manifest: ${z.prettifyError(manifest.error)}`);
  return { script, manifest: manifest.data };
}
