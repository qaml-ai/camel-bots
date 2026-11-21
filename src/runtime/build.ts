import { fork, type ChildProcess } from "node:child_process";
import { posix } from "node:path";
import { context, type Plugin } from "esbuild";
import { leanSourceMap } from "./source-map.ts";
import type { Job, Response } from "./typecheck-worker.ts";

/**
 * What a bot's files may add up to, checked before any work: their number, each file's size and their total size, and
 * the bundled script's size. The script is 1 MB at most (from 512 KB on 2026-10-29), so an all-in-one bot of template
 * modules fits with room for its own code; parsing it costs about 1.5 ms of CPU per 100 KB each event.
 */
// 4 MB, not 1 MB: a bot's bundle is compiled once per version and every event reuses it (prelude.js), so the cost of a
// bigger script is memory while the version runs and a few tens of milliseconds at publish, not per event. Templates that
// ship complete (an all-in-one is 891 KB today) stop being near a wall that costs us nothing.
// 2.5 MiB of files, not 2 (2026-11-18): the all-in-one template with every module's dashboard page is 2,217,834 bytes
// of files (1,885,023 of code; notes and pages count here too), and was refused at 2 MiB. Measured on a busy sprite (two
// workers at once, every CPU busy), its cold typecheck took 7.8-10.6 s and at most 208 MB of the worker's heap, and with
// 25% more code 8.9-11.3 s and 239 MB: inside BUILD_LIMITS, time the closer. What stops a bigger bot is v8-exec's code
// size (SANDBOX_LIMITS.codeCharacters, bundle.ts's loadCharacters): template modules are checked against it, less an
// event's room, before they are written (src/templates/fit.ts). With whitespace stripped (bundleMapped, 2026-11-18),
// that all-in-one's load is 1,166,702 characters, about 285K under fit.ts's 1,452,000 (it was about 16K under unstripped).
export const BUNDLE_LIMITS = Object.freeze({ files: 200, fileBytes: 512 * 1024, totalBytes: 2.5 * 1024 * 1024, scriptBytes: 4 * 1024 * 1024 });

/** A bot's code, as its bundle and typecheck take it: its files but its notes (.md) and its pages (ui/, compiled apart). */
export const codeOf = (files: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));

/** What one bundle or typecheck may take: wall time, and (a typecheck) its worker process's heap. */
export const BUILD_LIMITS = Object.freeze({ wallMs: 15_000, memoryMb: 384 });

export type Problem = { file?: string; line?: number; message: string };

/** What is wrong with a bot's files, each problem with its file and line where known. */
export class BundleError extends Error {
  readonly problems: Problem[];
  constructor(summary: string, problems: Problem[]) {
    super(`${summary}${problems.length ? `:\n${problems.map(({ file, line, message }) => file ? `${file}${line ? `:${line}` : ""}: ${message}` : message).join("\n")}` : ""}`);
    this.name = "BundleError";
    this.problems = problems;
  }
}
export const problem = (summary: string, message: string, file?: string) => new BundleError(summary, [{ ...(file ? { file } : {}), message }]);

/** Throws a BundleError when a bot's files are over BUNDLE_LIMITS. */
function checkSize(sources: Record<string, string>) {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) throw problem("Too many files", `A bot has at most ${BUNDLE_LIMITS.files} files`);
  let total = 0;
  for (const path of paths) {
    const bytes = typeof sources[path] === "string" ? Buffer.byteLength(sources[path]) : Infinity;
    if (bytes > BUNDLE_LIMITS.fileBytes) throw problem("A file is too large", `at most ${BUNDLE_LIMITS.fileBytes} bytes of text`, path);
    total += bytes;
  }
  if (total > BUNDLE_LIMITS.totalBytes) throw problem("Too large", `A bot's files add up to at most ${BUNDLE_LIMITS.totalBytes} bytes`);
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

const tooLong = (wallMs: number) => problem("The check took too long", `It ran past ${wallMs / 1000} s: simplify the code and its types (deeply recursive or conditional types are the usual cause)`);
const tooBig = (memoryMb: number) => problem("The check used too much memory", `It needed over ${memoryMb} MB: simplify the types (deeply recursive or conditional types are the usual cause)`);

/** A typecheck's end: its result or error, and whether its worker can take the next one (it answered) or is stopped. */
type Settle = (outcome: { result: Problem[] } | { error: Error }, keep: boolean) => void;

/**
 * How a process bundles and typechecks bots' files, within limits and off its event loop. Bundling is esbuild's, in
 * its own process, and is cancelled past `wallMs`. Typechecking runs in worker processes (typecheck-worker.ts), not
 * threads: a thread's heap limit is not a hard one, and V8 can abort the whole process when a thread runs out. A worker
 * that runs past `wallMs`, or whose heap grows past `memoryMb`, is killed, and the next typecheck starts a new one. At
 * most `workers` of them (default 2), started on first use and kept; typechecks past them wait their turn. A limit
 * fails either with a BundleError.
 */
export class Builds {
  readonly limits: { wallMs: number; memoryMb: number };
  private readonly size: number;
  private count = 0;
  private readonly idle: ChildProcess[] = [];
  private readonly running = new Map<ChildProcess, Settle>();
  private readonly waiting: Array<(worker: ChildProcess) => void> = [];

  constructor(options: { workers?: number; wallMs?: number; memoryMb?: number } = {}) {
    this.size = options.workers ?? 2;
    this.limits = { wallMs: options.wallMs ?? BUILD_LIMITS.wallMs, memoryMb: options.memoryMb ?? BUILD_LIMITS.memoryMb };
  }

  /**
   * The bot's files bundled to one script that sets `__bot` to the entry's exports, or a BundleError: what esbuild says,
   * or a limit. No source map: for a size (src/templates/fit.ts, draft.ts), where none would be kept.
   */
  async bundle(sources: Record<string, string>, entry: string): Promise<string> {
    return (await this.esbuild(sources, entry, false)).script;
  }

  /**
   * `bundle`'s script and its source map. The script is the code as written less its whitespace and comments (names,
   * syntax and code are kept): about a fifth smaller, for v8-exec's code limit. The map is esbuild's, without the
   * sources' text and kept lean (leanSourceMap): from a place in the script to the bot's file and line. It is ours,
   * kept beside the version and never given to bot code; the script doesn't name it.
   */
  async bundleMapped(sources: Record<string, string>, entry: string): Promise<{ script: string; sourceMap: string }> {
    const { script, sourceMap } = await this.esbuild(sources, entry, true);
    return { script, sourceMap: sourceMap! };
  }

  /** esbuild's bundle, with its map when `mapped`: the script is the same either way (an external map adds no comment). */
  private async esbuild(sources: Record<string, string>, entry: string, mapped: boolean): Promise<{ script: string; sourceMap?: string }> {
    checkSize(sources);
    if (!Object.hasOwn(sources, entry)) throw problem("No entry", `The entry ${entry} is not among the bot's files`);
    const build = await context({
      entryPoints: [entry], bundle: true, write: false, format: "iife", globalName: "__bot", platform: "neutral", target: "es2023",
      plugins: [files(sources)], logLevel: "silent", legalComments: "none", charset: "utf8",
      // Written nowhere (write: false); esbuild names its outputs after it.
      outfile: "bot.js", minifyWhitespace: true, ...(mapped ? { sourcemap: "external" as const, sourcesContent: false } : {}),
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const built = await Promise.race([
        build.rebuild(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { void build.cancel(); reject(tooLong(this.limits.wallMs)); }, this.limits.wallMs); }),
      ]);
      const outputs = built.outputFiles!;
      const script = outputs.find(file => !file.path.endsWith(".map"))!.text, map = outputs.find(file => file.path.endsWith(".map"));
      return map ? { script, sourceMap: leanSourceMap(map.text) } : { script };
    } catch (error) {
      const errors = (error as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors;
      if (!errors) throw error;
      throw new BundleError("The bot does not build", errors.slice(0, 20).map(({ text, location }) =>
        location ? { file: location.file.replace(/^bot:\//, ""), line: location.line, message: text } : { message: text }));
    } finally {
      clearTimeout(timer);
      void build.dispose();
    }
  }

  /** What the compiler says of the bot's TypeScript files, by file and line (at most `limit`), or a BundleError on a limit. */
  async typecheck(sources: Record<string, string>, limit = 20): Promise<Problem[]> {
    checkSize(sources);
    const worker = await this.take();
    return new Promise<Problem[]>((resolve, reject) => {
      const timer = setTimeout(() => settle({ error: tooLong(this.limits.wallMs) }, false), this.limits.wallMs);
      const settle: Settle = (outcome, keep) => {
        if (!this.running.delete(worker)) return;
        clearTimeout(timer);
        hold(worker, false);
        if (!keep) { this.count--; worker.kill("SIGKILL"); }
        // Room for the next: this worker, or a new one in place of a stopped one.
        const next = this.waiting.shift();
        if (next) next(keep ? worker : this.spawn());
        else if (keep) this.idle.push(worker);
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.result);
      };
      this.running.set(worker, settle);
      // A running typecheck keeps the process alive; an idle worker does not.
      hold(worker, true);
      worker.send({ sources, limit } satisfies Job);
    });
  }

  private spawn(): ChildProcess {
    this.count++;
    // --expose-gc: the worker collects between jobs (typecheck-worker.ts). It runs the compiler and no bot code.
    const worker = fork(new URL("./typecheck-worker.ts", import.meta.url), [], {
      execArgv: [...workerArgv(), `--max-old-space-size=${this.limits.memoryMb}`, "--expose-gc"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    hold(worker, false);
    // What it says on its way out: V8's report of a heap out of memory, or an error worth logging.
    let said = "";
    worker.stderr!.setEncoding("utf8").on("data", (chunk: string) => { said = (said + chunk).slice(-4096); });
    worker.on("message", (response: Response) => {
      this.running.get(worker)?.("error" in response ? { error: Object.assign(new Error(response.error.message), { name: response.error.name }) } : response, true);
    });
    worker.on("error", error => this.running.get(worker)?.({ error }, false));
    worker.on("exit", (code, signal) => {
      const settle = this.running.get(worker);
      if (settle) {
        const memory = /heap out of memory|Allocation failed/.test(said) || signal === "SIGABRT";
        if (!memory) console.error(JSON.stringify({ type: "typecheck_worker_died", code, signal, stderr: said.slice(-1000) }));
        settle({ error: memory ? tooBig(this.limits.memoryMb) : new Error(`The typecheck worker stopped (${signal ?? `exit code ${code}`})`) }, false);
      }
      const at = this.idle.indexOf(worker);
      if (at >= 0) { this.idle.splice(at, 1); this.count--; }
    });
    return worker;
  }

  private take(): Promise<ChildProcess> {
    const worker = this.idle.pop();
    if (worker) return Promise.resolve(worker);
    if (this.count < this.size) return Promise.resolve(this.spawn());
    return new Promise(resolve => this.waiting.push(resolve));
  }

  /** Stop the idle workers (tests). */
  async close() {
    const workers = this.idle.splice(0);
    this.count -= workers.length;
    await Promise.all(workers.map(worker => new Promise(resolve => { hold(worker, true); worker.once("exit", resolve); worker.kill("SIGKILL"); })));
  }
}

/**
 * This process's node flags for a worker (--experimental-strip-types and the like), less its heap size and any code
 * it was given to run (`node -e`, `-p`): the worker runs typecheck-worker.ts and nothing else.
 */
function workerArgv() {
  const argv: string[] = [];
  for (let index = 0; index < process.execArgv.length; index++) {
    const arg = process.execArgv[index];
    if (["-e", "--eval", "-p", "--print", "-pe"].includes(arg)) { index++; continue; }
    if (/^(--eval|--print|--input-type|--max-old-space-size)(=|$)/.test(arg)) continue;
    argv.push(arg);
  }
  return argv;
}

/** Whether a worker process keeps this one alive: while it runs a typecheck. */
function hold(worker: ChildProcess, held: boolean) {
  const handles = [worker, worker.channel, worker.stderr] as Array<{ ref?(): void; unref?(): void } | null | undefined>;
  for (const handle of handles) held ? handle?.ref?.() : handle?.unref?.();
}

/** The process's builds. */
export const builds = new Builds();

/** Typecheck a bot's TypeScript files with the process's builds (Builds.typecheck). */
export const typecheck = (sources: Record<string, string>, limit = 20) => builds.typecheck(sources, limit);
