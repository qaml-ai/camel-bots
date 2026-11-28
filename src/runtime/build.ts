import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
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
export const BUNDLE_LIMITS = Object.freeze({ files: 200, totalBytes: 2.5 * 1024 * 1024, scriptBytes: 4 * 1024 * 1024 });

/** A bot's code, as its bundle and typecheck take it: its files but its notes (.md) and its pages (ui/, compiled apart). */
export const codeOf = (files: Readonly<Record<string, string>>): Record<string, string> => Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));

/** What one bundle or typecheck may take: wall time, and (a typecheck) its worker process's heap. */
export const BUILD_LIMITS = Object.freeze({ wallMs: 30_000, memoryMb: 512 });

export type Problem = { file?: string; line?: number; message: string };

/**
 * Structural contract for bot bundling and typechecking, satisfied by both
 * Node `Builds` (esbuild + worker process) and pure-Workers `WorkerBuilds`.
 */
export interface BuildsLike {
  bundle(sources: Record<string, string>, entry: string): Promise<string>;
  bundleMapped(sources: Record<string, string>, entry: string): Promise<{ script: string; sourceMap: string }>;
  typecheck(sources: Record<string, string>, limit?: number): Promise<Problem[]>;
  close?(): Promise<void>;
}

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

const KB = 1024, MB = 1024 * KB;
/** KB below 1 MB (at least 1), else MB to one decimal ("3 MB", "1.1 MB"); `round` picks up or nearest. */
const sizeText = (bytes: number, round: (x: number) => number) => {
  const kb = Math.max(1, round(bytes / KB));
  return kb < 1024 ? `${kb} KB` : `${Math.max(1, round(bytes / MB * 10) / 10)} MB`;
};

/** Null within the total size limit. Past it, say how much to drop and which parts take the most space. */
export function filesTooBigWords(files: Readonly<Record<string, string>>): string | null {
  const parts = new Map<string, number>();
  let total = 0;
  for (const [path, text] of Object.entries(files)) {
    const bytes = Buffer.byteLength(text);
    const name = /^(lib\/[^/]+\/)/.exec(path)?.[1] ?? path;
    total += bytes;
    parts.set(name, (parts.get(name) ?? 0) + bytes);
  }
  const over = total - BUNDLE_LIMITS.totalBytes;
  if (over <= 0) return null;
  const overText = sizeText(over, Math.ceil);
  const biggest = [...parts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 3).map(([name, bytes]) => `${name} (${sizeText(bytes, Math.round)})`);
  const largest = biggest.length === 1 ? `The biggest is ${biggest[0]}.` : `The biggest are ${biggest.slice(0, -1).join(", ")} and ${biggest.at(-1)}.`;
  // A template module is a folder under lib/: with one, dropping it is the usual way down.
  const modules = [...parts.keys()].some(name => name.endsWith("/"));
  return `The bot's files are too big. They're ${overText} over the ${BUNDLE_LIMITS.totalBytes / MB} MB a bot's files can be. ${largest} ` +
    (modules ? "Drop a module it doesn't use, or make its own code smaller." : "Make its code smaller, or drop files it doesn't need.");
}

/** Throws a BundleError when a bot's files are over BUNDLE_LIMITS. */
function checkSize(sources: Record<string, string>) {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) throw problem("Too many files", `A bot has at most ${BUNDLE_LIMITS.files} files`);
  for (const path of paths) {
    if (typeof sources[path] !== "string") throw problem("Not text", "A bot's files must be text.");
  }
  const words = filesTooBigWords(sources);
  if (words) throw problem("Too large", words);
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

const RESULT_CACHE_MAX = 256;
const WORKER_BOOT_TIMEOUT_MS = 20_000;
const SLOW_TYPECHECK_LOG_MS = 2_000;

const defaultWorkers = () => Math.max(1, Math.min(2, availableParallelism() - 1));

function typecheckKey(sources: Record<string, string>, limit: number): { key: string; files: number; bytes: number } {
  const paths = Object.keys(sources).sort();
  const hash = createHash("sha256");
  hash.update(`limit:${limit}\0`);
  let bytes = 0;
  for (const path of paths) {
    const text = sources[path];
    const len = Buffer.byteLength(text);
    bytes += len;
    hash.update(`${path}\0${len}\0`);
    hash.update(text);
    hash.update("\0");
  }
  return { key: hash.digest("hex"), files: paths.length, bytes };
}

/** A typecheck's end: its result or error, and whether its worker can take the next one (it answered) or is stopped. */
type Settle = (outcome: { result: Problem[] } | { error: Error }, keep: boolean) => void;

type WorkerState = {
  proc: ChildProcess;
  ready: boolean;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  counted: boolean;
  said: string;
};

/**
 * How a process bundles and typechecks bots' files, within limits and off its event loop. Bundling is esbuild's, in
 * its own process, and is cancelled past `wallMs`. Typechecking runs in worker processes (typecheck-worker.ts), not
 * threads: a thread's heap limit is not a hard one, and V8 can abort the whole process when a thread runs out. A worker
 * that runs past `wallMs`, or whose heap grows past `memoryMb`, is killed, and the next typecheck starts a new one. At
 * most `workers` of them (default 1 on 1-2 vCPUs, 2 on 3+ vCPUs), started on first use and kept; typechecks past them
 * wait their turn. Identical typechecks deduplicate in-flight and cache successful results by content hash. A limit
 * fails either with a BundleError.
 */
export class Builds {
  readonly limits: { wallMs: number; memoryMb: number };
  private readonly size: number;
  private count = 0;
  private readonly idle: WorkerState[] = [];
  private readonly running = new Map<WorkerState, Settle>();
  private readonly waiting: Array<(worker: WorkerState) => void> = [];
  private readonly cache = new Map<string, Problem[]>();
  private readonly inflight = new Map<string, Promise<Problem[]>>();

  constructor(options: { workers?: number; wallMs?: number; memoryMb?: number } = {}) {
    this.size = options.workers ?? defaultWorkers();
    this.limits = { wallMs: options.wallMs ?? BUILD_LIMITS.wallMs, memoryMb: options.memoryMb ?? BUILD_LIMITS.memoryMb };
  }

  /**
   * The bot's files bundled to one script that sets `__bot` to the entry's exports, or a BundleError: what esbuild says,
   * or a limit. No source map: for a size (src/templates/fit.ts, draft.ts), where none would be kept.
   */
  async bundle(sources: Record<string, string>, entry: string): Promise<string> {
    if (defaultBuildsOverride && this === builds) return defaultBuildsOverride.bundle(sources, entry);
    return (await this.esbuild(sources, entry, false)).script;
  }

  /**
   * `bundle`'s script and its source map. The script is the code as written less its whitespace and comments (names,
   * syntax and code are kept): about a fifth smaller, for v8-exec's code limit. The map is esbuild's, without the
   * sources' text and kept lean (leanSourceMap): from a place in the script to the bot's file and line. It is ours,
   * kept beside the version and never given to bot code; the script doesn't name it.
   */
  async bundleMapped(sources: Record<string, string>, entry: string): Promise<{ script: string; sourceMap: string }> {
    if (defaultBuildsOverride && this === builds) return defaultBuildsOverride.bundleMapped(sources, entry);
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
    if (defaultBuildsOverride && this === builds) return defaultBuildsOverride.typecheck(sources, limit);
    checkSize(sources);
    const { key, files, bytes } = typecheckKey(sources, limit);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.map(item => ({ ...item }));
    }
    const existing = this.inflight.get(key);
    if (existing) return existing.then(items => items.map(item => ({ ...item })));

    const job = this.runTypecheck(sources, limit, files, bytes).then(result => {
      this.cache.delete(key);
      this.cache.set(key, result.map(item => ({ ...item })));
      if (this.cache.size > RESULT_CACHE_MAX) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      return result;
    }).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, job);
    return job.then(items => items.map(item => ({ ...item })));
  }

  private async runTypecheck(sources: Record<string, string>, limit: number, files: number, bytes: number): Promise<Problem[]> {
    const started = performance.now();
    const waitStart = started;
    const worker = await this.take();
    const cold = !worker.ready;
    let timedOut = false;
    try {
      await this.waitReady(worker);
    } catch (error) {
      timedOut = error instanceof BundleError && error.message.startsWith("The check took too long");
      const ms = Math.round(performance.now() - started);
      const waitMs = Math.round(performance.now() - waitStart);
      if (ms >= SLOW_TYPECHECK_LOG_MS || timedOut) {
        console.log(JSON.stringify({ type: "typecheck_done", ms, waitMs, cold, cacheHit: false, files, bytes, problems: 0, timedOut }));
      }
      throw error;
    }
    const waitMs = Math.round(performance.now() - waitStart);
    return new Promise<Problem[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        settle({ error: tooLong(this.limits.wallMs) }, false);
      }, this.limits.wallMs);
      const settle: Settle = (outcome, keep) => {
        if (!this.running.delete(worker)) return;
        clearTimeout(timer);
        hold(worker.proc, false);
        if (!keep) { this.releaseSlot(worker); worker.proc.kill("SIGKILL"); }
        this.dispatchNext(keep ? worker : undefined);
        const ms = Math.round(performance.now() - started);
        const problems = "result" in outcome ? outcome.result.length : 0;
        if (ms >= SLOW_TYPECHECK_LOG_MS || timedOut) {
          console.log(JSON.stringify({ type: "typecheck_done", ms, waitMs, cold, cacheHit: false, files, bytes, problems, timedOut }));
        }
        if ("error" in outcome) reject(outcome.error);
        else resolve(outcome.result);
      };
      this.running.set(worker, settle);
      // A running typecheck keeps the process alive; an idle worker does not.
      hold(worker.proc, true);
      worker.proc.send({ sources, limit } satisfies Job, error => {
        if (error) settle({ error }, false);
      });
    });
  }

  private async waitReady(worker: WorkerState): Promise<void> {
    if (worker.ready) return;
    hold(worker.proc, true);
    let bootTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        worker.readyPromise,
        new Promise<never>((_, reject) => {
          bootTimer = setTimeout(() => reject(tooLong(WORKER_BOOT_TIMEOUT_MS)), WORKER_BOOT_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      hold(worker.proc, false);
      this.releaseSlot(worker);
      worker.proc.kill("SIGKILL");
      this.dispatchNext();
      throw error;
    } finally {
      clearTimeout(bootTimer);
    }
  }

  private releaseSlot(worker: WorkerState) {
    if (!worker.counted) return;
    worker.counted = false;
    this.count--;
    const at = this.idle.indexOf(worker);
    if (at >= 0) this.idle.splice(at, 1);
  }

  private dispatchNext(reusable?: WorkerState) {
    const next = this.waiting.shift();
    if (next) next(reusable ?? this.spawn());
    else if (reusable) this.idle.push(reusable);
  }

  private spawn(): WorkerState {
    this.count++;
    // --expose-gc: the worker collects when idle or when the heap guard trips (typecheck.ts / typecheck-worker.ts).
    const proc = fork(new URL("./typecheck-worker.ts", import.meta.url), [], {
      execArgv: [...workerArgv(), `--max-old-space-size=${this.limits.memoryMb}`, "--expose-gc"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    hold(proc, false);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    readyPromise.catch(() => {});
    const state: WorkerState = { proc, ready: false, readyPromise, resolveReady, rejectReady, counted: true, said: "" };
    // What it says on its way out: V8's report of a heap out of memory, or an error worth logging.
    proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => { state.said = (state.said + chunk).slice(-4096); });
    proc.on("message", (response: Response) => {
      if ("ready" in response) {
        state.ready = true;
        state.resolveReady();
        return;
      }
      this.running.get(state)?.("error" in response ? { error: Object.assign(new Error(response.error.message), { name: response.error.name }) } : response, true);
    });
    proc.on("error", error => {
      if (!state.ready) state.rejectReady(error);
      this.running.get(state)?.({ error }, false);
    });
    proc.on("exit", (code, signal) => {
      const memory = /heap out of memory|Allocation failed/.test(state.said) || signal === "SIGABRT";
      const exitError = memory ? tooBig(this.limits.memoryMb) : new Error(`The typecheck worker stopped (${signal ?? `exit code ${code}`})`);
      if (!state.ready) state.rejectReady(exitError);
      const settle = this.running.get(state);
      if (settle) {
        if (!memory) console.error(JSON.stringify({ type: "typecheck_worker_died", code, signal, stderr: state.said.slice(-1000) }));
        settle({ error: exitError }, false);
      } else {
        this.releaseSlot(state);
      }
    });
    return state;
  }

  private take(): Promise<WorkerState> {
    const worker = this.idle.pop();
    if (worker) return Promise.resolve(worker);
    if (this.count < this.size) return Promise.resolve(this.spawn());
    return new Promise(resolve => this.waiting.push(resolve));
  }

  /** Stop the idle workers (tests). */
  async close() {
    const workers = this.idle.splice(0);
    for (const worker of workers) this.releaseSlot(worker);
    await Promise.all(workers.map(worker => new Promise(resolve => { hold(worker.proc, true); worker.proc.once("exit", resolve); worker.proc.kill("SIGKILL"); })));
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

let defaultBuildsOverride: BuildsLike | null = null;

/** Register a pure-JS `BuildsLike` override (e.g. `WorkerBuilds` on Cloudflare Workers) for the process `builds` singleton. */
export function registerDefaultBuilds(override: BuildsLike | null): void {
  defaultBuildsOverride = override;
}

/** The process's builds. */
export const builds = new Builds();

/** Typecheck a bot's TypeScript files with the process's builds (Builds.typecheck). */
export const typecheck = (sources: Record<string, string>, limit = 20) => builds.typecheck(sources, limit);
