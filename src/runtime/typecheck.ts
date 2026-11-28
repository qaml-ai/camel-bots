import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix } from "node:path";
import ts from "typescript";

/** The bot SDK's types (`import type { Bot } from "camel-bots"`), as bot authors and the builder see them. */
export const BOT_SDK = readFileSync(new URL("./bot-sdk.d.ts", import.meta.url), "utf8");

const ROOT = "/bot/";
const SDK = "/camel-bots/index.d.ts";
let cachedLibDir: string | undefined;
function getLibDir(): string {
  if (cachedLibDir === undefined) {
    cachedLibDir = realpathSync(dirname(createRequire(import.meta.url).resolve("typescript/lib/lib.es2023.d.ts")));
  }
  return cachedLibDir;
}
const SHARED_VERSION = "shared-v1";
const BOT_CACHE_MAX = 350;
const HEAP_GUARD_BYTES = 280 * 1024 * 1024;

type VersionedSourceFile = ts.SourceFile & { version?: string };

const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** A path the compiler asks for, normalized, when it is one of the standard library's files: the only ones read from disk. */
export function libPath(name: string): string | undefined {
  const path = posix.normalize(name);
  const libDir = getLibDir();
  return path.startsWith(`${libDir}/`) ? path : undefined;
}

/**
 * A bot's TypeScript as v8-exec runs it: ES2023 with no DOM and no Node, the SDK's types, strict. JavaScript files are
 * bundled but not checked.
 */
const OPTIONS: ts.CompilerOptions = {
  // Default lib comes from host.getDefaultLibFileName() (lib.es2023.d.ts) rather than options.lib so
  // SemanticDiagnosticsBuilderProgram never dereferences an uninitialized resolvedLibReferences map when a file
  // references a no-default-lib .d.ts (TS 5.8 bug in isSourceFileDefaultLibrary).
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  types: [], strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: false,
  resolveJsonModule: true, allowImportingTsExtensions: true, isolatedModules: true, noUnusedLocals: false, exactOptionalPropertyTypes: false,
};

// The standard library and the SDK are parsed once per process: they are most of a check's work.
const shared = new Map<string, VersionedSourceFile>();
function sharedFile(fileName: string): VersionedSourceFile | undefined {
  let file = shared.get(fileName);
  if (file) return file;
  const lib = libPath(fileName);
  const text = fileName === SDK ? BOT_SDK : lib ? ts.sys.readFile(lib) : undefined;
  if (text === undefined) return undefined;
  file = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true) as VersionedSourceFile;
  file.version = SHARED_VERSION;
  shared.set(fileName, file);
  return file;
}

// Bounded LRU cache of content-hashed bot SourceFiles so unchanged files are not re-parsed across checks.
const botFileCache = new Map<string, VersionedSourceFile>();
function cachedBotFile(normName: string, text: string, hash: string): VersionedSourceFile {
  const key = `${normName}\0${hash}`;
  const cached = botFileCache.get(key);
  if (cached) {
    botFileCache.delete(key);
    botFileCache.set(key, cached);
    return cached;
  }
  const file = ts.createSourceFile(normName, text, ts.ScriptTarget.ES2023, true) as VersionedSourceFile;
  file.version = hash;
  botFileCache.set(key, file);
  if (botFileCache.size > BOT_CACHE_MAX) {
    const oldest = botFileCache.keys().next().value;
    if (oldest !== undefined) botFileCache.delete(oldest);
  }
  return file;
}

// Reused across checkTypes() calls in the worker so TypeScript incrementally checks only affected files.
let previousProgram: ts.SemanticDiagnosticsBuilderProgram | undefined;

export type TypeProblem = { file: string; line: number; message: string };

/** Eagerly parse lib.es2023.*.d.ts + bot-sdk.d.ts and prime the incremental builder program. */
export function warmupTypecheck(): void {
  checkTypes({ "bot.ts": "export default {};" }, 1);
}

/**
 * Typecheck a bot's TypeScript files: what the compiler says, by file and line (at most `limit`). Synchronous and
 * unbounded: the node runs it on a typecheck worker (Builds.typecheck, build.ts), never on its own event loop.
 */
export function checkTypes(sources: Record<string, string>, limit = 20): TypeProblem[] {
  // Every path is normalized before it is looked up: the bot's own files, the SDK, and the standard library's files
  // (`/// <reference path>` and imports climbing out of /bot or the library reach nothing else).
  const files = new Map<string, { text: string; hash: string }>();
  for (const [path, text] of Object.entries(sources)) {
    files.set(posix.normalize(ROOT + path), { text, hash: sha1(text) });
  }
  const bot = (name: string) => files.get(posix.normalize(name));
  const host: ts.CompilerHost = {
    getSourceFile: name => {
      const norm = posix.normalize(name);
      const entry = files.get(norm);
      return entry !== undefined ? cachedBotFile(norm, entry.text, entry.hash) : sharedFile(norm);
    },
    getDefaultLibFileName: () => posix.join(getLibDir(), "lib.es2023.d.ts"),
    getDefaultLibLocation: () => getLibDir(),
    writeFile: () => {},
    getCurrentDirectory: () => ROOT,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    createHash: sha1,
    fileExists: name => {
      const norm = posix.normalize(name);
      const lib = libPath(norm);
      return files.has(norm) || norm === SDK || (lib !== undefined && ts.sys.fileExists(lib));
    },
    readFile: name => {
      const norm = posix.normalize(name);
      const entry = files.get(norm);
      if (entry !== undefined) return entry.text;
      if (norm === SDK) return BOT_SDK;
      const lib = libPath(norm);
      return lib ? ts.sys.readFile(lib) : undefined;
    },
    directoryExists: name => {
      const path = posix.normalize(name);
      return path === "/" || path === ROOT.slice(0, -1) || path.startsWith(ROOT) || path === "/camel-bots" || path === getLibDir() || libPath(path) !== undefined;
    },
    getDirectories: () => [],
  };
  const roots = [...files.keys()].filter(name => /\.m?ts$/.test(name));
  const program = ts.createSemanticDiagnosticsBuilderProgram([SDK, ...roots], OPTIONS, host, previousProgram);
  // Call getSemanticDiagnostics() with no file argument so the builder program propagates invalidations across
  // affected importers, then sort deterministically (e.g. bot.ts before lib/...) to match ts.createProgram parity.
  const syntactic = [...program.getSyntacticDiagnostics()].filter(diagnostic => diagnostic.file && bot(diagnostic.file.fileName) !== undefined);
  const semantic = [...program.getSemanticDiagnostics()].filter(diagnostic => diagnostic.file && bot(diagnostic.file.fileName) !== undefined);
  const diagnostics = [...ts.sortAndDeduplicateDiagnostics(syntactic), ...ts.sortAndDeduplicateDiagnostics(semantic)];
  previousProgram = program;
  const result = diagnostics.slice(0, limit).map(diagnostic => ({
    file: posix.normalize(diagnostic.file!.fileName).slice(ROOT.length),
    line: diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
  // Keep worker heap well within BUILD_LIMITS over hundreds of runs.
  if (process.memoryUsage().heapUsed > HEAP_GUARD_BYTES) {
    previousProgram = undefined;
    const keep = Math.floor(BOT_CACHE_MAX / 4);
    while (botFileCache.size > keep) {
      const oldest = botFileCache.keys().next().value;
      if (oldest === undefined) break;
      botFileCache.delete(oldest);
    }
    (globalThis as { gc?: () => void }).gc?.();
  }
  return result;
}
