/**
 * 100% pure-JS / Cloudflare Workers–compatible bundler and typechecker (`WorkerBuilds`)
 * matching `Builds` in `src/runtime/build.ts` with zero `esbuild` native binary,
 * zero `node:child_process`, zero `node:fs`, and zero `node:*` imports.
 */
import ts from "typescript";
import {
  checkTypesPureAsync,
  dirnamePosix,
  joinPosix,
  sha256Hex,
  utf8ByteLength,
  yieldToEventLoop,
} from "./cf-typecheck.ts";
import { leanSourceMap } from "./source-map.ts";

/** What a bot's files may add up to, checked before any work (mirrors `src/runtime/build.ts`). */
export const BUNDLE_LIMITS = Object.freeze({
  files: 200,
  totalBytes: 2.5 * 1024 * 1024,
  scriptBytes: 4 * 1024 * 1024,
});

/** A bot's code, as its bundle and typecheck take it: its files minus notes (.md) and pages (ui/). */
export const codeOf = (files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md") && !path.startsWith("ui/")));

/** Logical wall/memory limits metadata (mirrors `src/runtime/build.ts`). */
export const BUILD_LIMITS = Object.freeze({ wallMs: 30_000, memoryMb: 512 });

export type Problem = { file?: string; line?: number; message: string };

/** What is wrong with a bot's files, each problem with its file and line where known. */
export class BundleError extends Error {
  readonly problems: Problem[];
  constructor(summary: string, problems: Problem[]) {
    super(
      `${summary}${
        problems.length
          ? `:\n${problems
              .map(({ file, line, message }) => (file ? `${file}${line ? `:${line}` : ""}: ${message}` : message))
              .join("\n")}`
          : ""
      }`,
    );
    this.name = "BundleError";
    this.problems = problems;
  }
}

export const problem = (summary: string, message: string, file?: string): BundleError =>
  new BundleError(summary, [{ ...(file ? { file } : {}), message }]);

const EXTENSIONS = ["", ".ts", ".js", ".mts", ".mjs", ".json", "/index.ts", "/index.js"] as const;
const RESULT_CACHE_MAX = 256;
/** How often a build waiting its turn looks again, and after how many looks with no step it stops waiting (5 s). */
const TURN_POLL_MS = 25;
const TURN_STALE_POLLS = 200;

/** Optional esbuild-wasm-compatible backend hook if a caller prefers wasm esbuild over pure-JS TS bundling. */
export interface EsbuildWasmLike {
  build(options: Record<string, unknown>): Promise<{
    outputFiles?: Array<{ path: string; text: string }>;
  }>;
}

export interface WorkerBuildsOptions {
  wallMs?: number;
  memoryMb?: number;
  esbuildWasm?: EsbuildWasmLike;
}

/** Throws a BundleError when a bot's files exceed `BUNDLE_LIMITS`. */
function checkSize(sources: Record<string, string>): void {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) {
    throw problem("Too many files", `A bot has at most ${BUNDLE_LIMITS.files} files`);
  }
  let total = 0;
  for (const path of paths) {
    const text = sources[path];
    const bytes = typeof text === "string" ? utf8ByteLength(text) : Infinity;
    total += bytes;
  }
  if (total > BUNDLE_LIMITS.totalBytes) {
    throw problem("Too large", `A bot's files add up to at most ${BUNDLE_LIMITS.totalBytes} bytes`);
  }
}

/** Resolve a relative specifier from `importer` against `sources`, or return an error message. */
function resolveRelative(
  sources: Record<string, string>,
  importer: string,
  spec: string,
): { resolved: string } | { error: string } {
  if (!spec.startsWith(".")) {
    return { error: `Cannot import "${spec}": a bot imports only its own files` };
  }
  const base = dirnamePosix(`/${importer}`);
  const joined = joinPosix(base, spec).slice(1);
  for (const ext of EXTENSIONS) {
    const candidate = joined + ext;
    if (Object.hasOwn(sources, candidate)) return { resolved: candidate };
  }
  return { error: `Cannot find "${spec}" among the bot's files` };
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false; // side-effect import: `import "./x"`
  if (clause.isTypeOnly) return true;
  if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(el => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0 && node.exportClause.elements.every(el => el.isTypeOnly);
  }
  return false;
}

// --- Minimal VLQ codec for V3 source map composition ---

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DIGITS = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64.length; i++) DIGITS[BASE64.charCodeAt(i)] = i;

function vlqEncode(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = "";
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest > 0) digit |= 32;
    out += BASE64[digit]!;
  } while (rest > 0);
  return out;
}

interface RawSegment {
  genCol: number;
  srcLine: number;
  srcCol: number;
}

/** Decode per-line absolute segments from a single-source V3 source map generated by `ts.transpileModule`. */
function decodeSingleSourceMappings(mappings: string, maxLines: number): RawSegment[][] {
  const out: RawSegment[][] = [];
  let line = 0;
  let genCol = 0;
  let srcLine = 0;
  let srcCol = 0;
  let count = 0;
  const fields = [0, 0, 0, 0, 0];

  const flush = () => {
    if (count === 0) return;
    genCol += fields[0]!;
    if (count >= 4) {
      srcLine += fields[2]!;
      srcCol += fields[3]!;
      if (line < maxLines) {
        (out[line] ??= []).push({ genCol, srcLine, srcCol });
      }
    }
    count = 0;
  };

  for (let at = 0; at < mappings.length; ) {
    const code = mappings.charCodeAt(at);
    if (code === 59 /* ; */) {
      flush();
      line++;
      genCol = 0;
      at++;
      continue;
    }
    if (code === 44 /* , */) {
      flush();
      at++;
      continue;
    }
    let value = 0;
    let shift = 0;
    let digit: number;
    do {
      const ch = mappings.charCodeAt(at++);
      digit = ch < 128 ? DIGITS[ch]! : -1;
      if (digit < 0) return out;
      value += (digit & 31) << shift;
      shift += 5;
    } while (digit & 32);
    if (count < 5) fields[count] = value & 1 ? -(value >>> 1) : value >>> 1;
    count++;
  }
  flush();
  return out;
}

interface CompiledModule {
  id: string;
  lines: string[];
  deps: string[];
  /** Per-line mapped segments for this module's emitted lines (only when `mapped`). */
  segments?: RawSegment[][];
}

function compileModule(
  sources: Record<string, string>,
  id: string,
  mapped: boolean,
  errors: Problem[],
): CompiledModule {
  const text = sources[id]!;
  if (id.endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      errors.push({ file: id, line: 1, message: err instanceof Error ? err.message : "Invalid JSON" });
      return { id, lines: ["module.exports = null;"], deps: [] };
    }
    const jsonLine = `module.exports = ${JSON.stringify(parsed)};`;
    return {
      id,
      lines: [jsonLine],
      deps: [],
      ...(mapped ? { segments: [[{ genCol: 0, srcLine: 0, srcCol: 0 }]] } : {}),
    };
  }

  // Force `.ts` / `.js` suffix during transpileModule so TS always honors `ModuleKind.CommonJS`
  // (TS 5.8 forces ESM emit for `.mts` / `.mjs` filenames regardless of `compilerOptions.module`).
  const transpileFileName = id.replace(/\.mts$/, ".ts").replace(/\.mjs$/, ".js");
  const isJsFile = /\.m?js$/.test(id);
  const runtimeDeps = new Set<string>();
  const lineOfNode = (sf: ts.SourceFile, node: ts.Node) =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  // Before-transform: validate non-type-only module specifiers & rewrite relative specifiers to canonical bot paths.
  const beforeTransformer: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
    const visit = (node: ts.Node): ts.Node => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!isTypeOnlyImport(node)) {
          const spec = node.moduleSpecifier.text;
          if (!spec.startsWith(".")) {
            // Allow `import { Bot } from "camel-bots"` when TS elides it as type-only;
            // if it survives into runtime `require("camel-bots")`, `afterTransformer` rejects it.
            if (spec !== "camel-bots") {
              errors.push({
                file: id,
                line: lineOfNode(sourceFile, node.moduleSpecifier),
                message: `Cannot import "${spec}": a bot imports only its own files`,
              });
            }
          } else {
            const res = resolveRelative(sources, id, spec);
            if ("error" in res) {
              errors.push({ file: id, line: lineOfNode(sourceFile, node.moduleSpecifier), message: res.error });
            } else {
              return ts.factory.updateImportDeclaration(
                node,
                node.modifiers,
                node.importClause,
                ts.factory.createStringLiteral(res.resolved),
                node.attributes,
              );
            }
          }
        }
        return node;
      }

      if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        if (!isTypeOnlyExport(node)) {
          const spec = node.moduleSpecifier.text;
          if (!spec.startsWith(".")) {
            if (spec !== "camel-bots") {
              errors.push({
                file: id,
                line: lineOfNode(sourceFile, node.moduleSpecifier),
                message: `Cannot import "${spec}": a bot imports only its own files`,
              });
            }
          } else {
            const res = resolveRelative(sources, id, spec);
            if ("error" in res) {
              errors.push({ file: id, line: lineOfNode(sourceFile, node.moduleSpecifier), message: res.error });
            } else {
              return ts.factory.updateExportDeclaration(
                node,
                node.modifiers,
                node.isTypeOnly,
                node.exportClause,
                ts.factory.createStringLiteral(res.resolved),
                node.attributes,
              );
            }
          }
        }
        return node;
      }

      // Dynamic `import("...")`
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1
      ) {
        const arg = node.arguments[0]!;
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          const spec = arg.text;
          const res = resolveRelative(sources, id, spec);
          if ("error" in res) {
            errors.push({ file: id, line: lineOfNode(sourceFile, arg), message: res.error });
            return node;
          }
          return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, [
            ts.factory.createStringLiteral(res.resolved),
            ...node.arguments.slice(1),
          ]);
        }
        errors.push({
          file: id,
          line: lineOfNode(sourceFile, arg),
          message: "Dynamic import must use a string literal path to one of the bot's files",
        });
        return node;
      }

      // CommonJS `require("...")` written directly in bot code
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1
      ) {
        const arg = node.arguments[0]!;
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          const spec = arg.text;
          const res = resolveRelative(sources, id, spec);
          if ("error" in res) {
            errors.push({ file: id, line: lineOfNode(sourceFile, arg), message: res.error });
            return node;
          }
          return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, [
            ts.factory.createStringLiteral(res.resolved),
          ]);
        }
      }

      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(sourceFile, visit) as ts.SourceFile;
  };

  // After-transform: inspect the emitted CommonJS `require("...")` calls that actually survived type elision.
  const afterTransformer: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
    const visit = (node: ts.Node): ts.Node => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const target = node.arguments[0].text;
        if (Object.hasOwn(sources, target)) {
          runtimeDeps.add(target);
        } else if (target === "camel-bots") {
          errors.push({
            file: id,
            message: `Cannot import "camel-bots": a bot imports only its own files`,
          });
        }
      }
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(sourceFile, visit) as ts.SourceFile;
  };

  const result = ts.transpileModule(text, {
    fileName: transpileFileName,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      allowJs: true,
      isolatedModules: !isJsFile,
      sourceMap: mapped,
      inlineSourceMap: false,
      removeComments: true,
      importHelpers: false,
      newLine: ts.NewLineKind.LineFeed,
    },
    transformers: {
      before: [beforeTransformer],
      after: [afterTransformer],
    },
  });

  if (result.diagnostics) {
    for (const diag of result.diagnostics) {
      if (diag.category !== ts.DiagnosticCategory.Error) continue;
      const line = diag.file && diag.start !== undefined
        ? diag.file.getLineAndCharacterOfPosition(diag.start).line + 1
        : undefined;
      errors.push({
        file: id,
        ...(line !== undefined ? { line } : {}),
        message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
      });
    }
  }

  // Strip TS's appended `//# sourceMappingURL=...` comment so the script never references a map
  // and `bundle()` produces the exact same script as `bundleMapped()`.
  const cleaned = result.outputText.replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]*\s*$/, "").trimEnd();
  const lines = cleaned.length > 0 ? cleaned.split("\n") : [];

  let segments: RawSegment[][] | undefined;
  if (mapped && result.sourceMapText) {
    try {
      const rawMap = JSON.parse(result.sourceMapText) as { mappings?: unknown };
      if (typeof rawMap.mappings === "string") {
        segments = decodeSingleSourceMappings(rawMap.mappings, lines.length);
      }
    } catch {
      // Ignore malformed per-module source map; bundle map still builds cleanly.
    }
  }

  return { id, lines, deps: [...runtimeDeps], ...(segments ? { segments } : {}) };
}

/** Compose a lean V3 source map across all bundled modules. */
function buildBundleSourceMap(
  entries: Array<{ id: string; startLine: number; segments?: RawSegment[][] }>,
  totalLines: number,
): string {
  const sources = entries.map(e => e.id);
  const lineSegments: Array<Array<{ genCol: number; srcIdx: number; srcLine: number; srcCol: number }>> =
    Array.from({ length: totalLines }, () => []);

  for (let srcIdx = 0; srcIdx < entries.length; srcIdx++) {
    const { startLine, segments } = entries[srcIdx]!;
    if (!segments) continue;
    for (let relLine = 0; relLine < segments.length; relLine++) {
      const segs = segments[relLine];
      if (!segs || segs.length === 0) continue;
      const target = lineSegments[startLine + relLine];
      if (!target) continue;
      for (const seg of segs) {
        target.push({ genCol: seg.genCol, srcIdx, srcLine: seg.srcLine, srcCol: seg.srcCol });
      }
    }
  }

  let prevSrcIdx = 0;
  let prevSrcLine = 0;
  let prevSrcCol = 0;
  const rows: string[] = [];

  for (let line = 0; line < totalLines; line++) {
    const segs = lineSegments[line]!;
    let prevGenCol = 0;
    const encoded: string[] = [];
    for (const seg of segs) {
      encoded.push(
        vlqEncode(seg.genCol - prevGenCol) +
          vlqEncode(seg.srcIdx - prevSrcIdx) +
          vlqEncode(seg.srcLine - prevSrcLine) +
          vlqEncode(seg.srcCol - prevSrcCol),
      );
      prevGenCol = seg.genCol;
      prevSrcIdx = seg.srcIdx;
      prevSrcLine = seg.srcLine;
      prevSrcCol = seg.srcCol;
    }
    rows.push(encoded.join(","));
  }

  const rawJson = JSON.stringify({
    version: 3,
    sources,
    names: [],
    mappings: rows.join(";"),
  });
  return leanSourceMap(rawJson);
}

type BundleResult = { script: string; sourceMap?: string };

/** Pure-JS bundler using TypeScript's `transpileModule` + CommonJS-style IIFE module wrapper. */
export function bundlePure(
  sources: Record<string, string>,
  entry: string,
  mapped: boolean,
): BundleResult {
  const steps = bundleSteps(sources, entry, mapped);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Give other requests on the isolate a turn after compiling each module. */
export async function bundlePureAsync(
  sources: Record<string, string>,
  entry: string,
  mapped: boolean,
  pause = yieldToEventLoop,
): Promise<BundleResult> {
  const steps = bundleSteps(sources, entry, mapped);
  let step = steps.next();
  while (!step.done) {
    await pause();
    step = steps.next();
  }
  return step.value;
}

function* bundleSteps(sources: Record<string, string>, entry: string, mapped: boolean): Generator<void, BundleResult, void> {
  checkSize(sources);
  if (!Object.hasOwn(sources, entry)) {
    throw problem("No entry", `The entry ${entry} is not among the bot's files`);
  }

  const errors: Problem[] = [];
  const compiled = new Map<string, CompiledModule>();
  const queue: string[] = [entry];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (compiled.has(id)) continue;
    const mod = compileModule(sources, id, mapped, errors);
    compiled.set(id, mod);
    for (const dep of mod.deps) {
      if (!compiled.has(dep)) queue.push(dep);
    }
    yield;
  }

  if (errors.length > 0) {
    throw new BundleError("The bot does not build", errors.slice(0, 20));
  }

  const outLines: string[] = ["var __bot=(()=>{var __modules={"];
  const mapEntries: Array<{ id: string; startLine: number; segments?: RawSegment[][] }> = [];

  for (const mod of compiled.values()) {
    outLines.push(`${JSON.stringify(mod.id)}:function(exports,require,module){`);
    const startLine = outLines.length;
    for (const line of mod.lines) outLines.push(line);
    outLines.push("},");
    mapEntries.push({ id: mod.id, startLine, ...(mod.segments ? { segments: mod.segments } : {}) });
  }

  outLines.push(
    "};var __cache=Object.create(null);function __require(id){" +
      "if(id in __cache)return __cache[id].exports;" +
      "var fn=__modules[id];" +
      "if(!fn)throw new Error('Cannot find module '+JSON.stringify(id));" +
      "var mod=__cache[id]={exports:{}};" +
      "fn(mod.exports,__require,mod);" +
      "return mod.exports;" +
      `};return __require(${JSON.stringify(entry)});})();`,
  );

  const script = outLines.join("\n");
  if (utf8ByteLength(script) > BUNDLE_LIMITS.scriptBytes) {
    throw problem("Too large", `The bundled script is over ${BUNDLE_LIMITS.scriptBytes} bytes`);
  }

  if (!mapped) return { script };
  const sourceMap = buildBundleSourceMap(mapEntries, outLines.length);
  return { script, sourceMap };
}

function typecheckKey(sources: Record<string, string>, limit: number): string {
  const paths = Object.keys(sources).sort();
  const parts: string[] = [`limit:${limit}\0`];
  for (const path of paths) {
    const text = sources[path]!;
    parts.push(`${path}\0${text.length}\0${text}\0`);
  }
  return sha256Hex(parts.join(""));
}

/**
 * Pure Cloudflare Workers–compatible replacement for `Builds` (`src/runtime/build.ts`).
 *
 * Uses `typescript` (`ts.transpileModule` + `checkTypesPureAsync`) out of the box with zero native binaries,
 * zero `child_process`, and zero filesystem access. Optionally accepts an `esbuildWasm` hook for bundling.
 */
export class WorkerBuilds {
  readonly limits: { wallMs: number; memoryMb: number };
  private readonly esbuildWasm?: EsbuildWasmLike;
  private readonly cache = new Map<string, Problem[]>();
  /** The pure bundle or typecheck running now, and how many steps it has taken (`turn`). */
  private running: { steps: number } | null = null;

  constructor(options: WorkerBuildsOptions = {}) {
    this.limits = {
      wallMs: options.wallMs ?? BUILD_LIMITS.wallMs,
      memoryMb: options.memoryMb ?? BUILD_LIMITS.memoryMb,
    };
    this.esbuildWasm = options.esbuildWasm;
  }

  /** Bundle the bot's files to a single IIFE script that sets `__bot` to the entry's exports. */
  async bundle(sources: Record<string, string>, entry: string): Promise<string> {
    return (await this.runBundle(sources, entry, false)).script;
  }

  /** Bundle the bot's files and return both the script and its lean V3 source map. */
  async bundleMapped(sources: Record<string, string>, entry: string): Promise<{ script: string; sourceMap: string }> {
    const { script, sourceMap } = await this.runBundle(sources, entry, true);
    return { script, sourceMap: sourceMap! };
  }

  /**
   * One pure bundle or typecheck at a time: while they were synchronous an isolate ran one at a time, and two programs
   * alive together could double peak memory against the Worker's 128 MiB. A caller waits on its own timers, never on
   * another request's promise: on Workers a request's timers stop with it, so a cancelled request's build could
   * otherwise hold up every later one. A build that took no step for TURN_STALE_POLLS polls is taken as gone.
   */
  private async turn<T>(work: (pause: () => Promise<void>) => Promise<T>): Promise<T> {
    let watched: { steps: number } | null = null;
    let seen = -1;
    let still = 0;
    while (this.running) {
      if (this.running !== watched || this.running.steps !== seen) {
        watched = this.running;
        seen = this.running.steps;
        still = 0;
      } else if (++still >= TURN_STALE_POLLS) {
        break;
      }
      await new Promise<void>(resolve => setTimeout(resolve, TURN_POLL_MS));
    }
    const mine = { steps: 0 };
    this.running = mine;
    try {
      return await work(async () => {
        mine.steps++;
        await yieldToEventLoop();
      });
    } finally {
      if (this.running === mine) this.running = null;
    }
  }

  private async runBundle(
    sources: Record<string, string>,
    entry: string,
    mapped: boolean,
  ): Promise<{ script: string; sourceMap?: string }> {
    if (this.esbuildWasm) {
      return this.bundleWithEsbuildWasm(this.esbuildWasm, sources, entry, mapped);
    }
    return this.turn(pause => bundlePureAsync(sources, entry, mapped, pause));
  }

  private async bundleWithEsbuildWasm(
    esbuildWasm: EsbuildWasmLike,
    sources: Record<string, string>,
    entry: string,
    mapped: boolean,
  ): Promise<{ script: string; sourceMap?: string }> {
    checkSize(sources);
    if (!Object.hasOwn(sources, entry)) {
      throw problem("No entry", `The entry ${entry} is not among the bot's files`);
    }
    const plugin = {
      name: "bot-files",
      setup(build: {
        onResolve(
          opts: { filter: RegExp },
          cb: (args: { kind: string; importer: string; path: string }) => unknown,
        ): void;
        onLoad(
          opts: { filter: RegExp; namespace: string },
          cb: (args: { path: string }) => unknown,
        ): void;
      }) {
        build.onResolve({ filter: /.*/ }, args => {
          if (args.kind === "entry-point") {
            return { path: `/${entry}`, namespace: "bot" };
          }
          const res = resolveRelative(sources, args.importer.replace(/^\/+/, ""), args.path);
          if ("error" in res) return { errors: [{ text: res.error }] };
          return { path: `/${res.resolved}`, namespace: "bot" };
        });
        build.onLoad({ filter: /.*/, namespace: "bot" }, args => {
          const path = args.path.slice(1);
          const loader = path.endsWith(".json") ? "json" : /\.m?js$/.test(path) ? "js" : "ts";
          return { contents: sources[path], loader };
        });
      },
    };
    try {
      const built = await esbuildWasm.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "iife",
        globalName: "__bot",
        platform: "neutral",
        target: "es2023",
        plugins: [plugin],
        logLevel: "silent",
        legalComments: "none",
        charset: "utf8",
        outfile: "bot.js",
        minifyWhitespace: true,
        ...(mapped ? { sourcemap: "external", sourcesContent: false } : {}),
      });
      const outputs = built.outputFiles ?? [];
      const script = outputs.find(file => !file.path.endsWith(".map"))?.text ?? "";
      const map = outputs.find(file => file.path.endsWith(".map"));
      if (utf8ByteLength(script) > BUNDLE_LIMITS.scriptBytes) {
        throw problem("Too large", `The bundled script is over ${BUNDLE_LIMITS.scriptBytes} bytes`);
      }
      return map ? { script, sourceMap: leanSourceMap(map.text) } : { script };
    } catch (error) {
      const errors = (error as { errors?: { text: string; location?: { file: string; line: number } | null }[] })
        .errors;
      if (!errors) throw error;
      throw new BundleError(
        "The bot does not build",
        errors.slice(0, 20).map(({ text, location }) =>
          location
            ? { file: location.file.replace(/^bot:\//, ""), line: location.line, message: text }
            : { message: text },
        ),
      );
    }
  }

  /** Typecheck a bot's TypeScript files in memory, enforcing `BUNDLE_LIMITS`, with LRU result caching. */
  async typecheck(sources: Record<string, string>, limit = 20): Promise<Problem[]> {
    checkSize(sources);
    const key = typecheckKey(sources, limit);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.map(item => ({ ...item }));
    }
    // An identical check in flight isn't shared (its promise would be another request's: see `turn`); one that
    // finished while this one waited its turn is.
    const result = await this.turn(async pause => this.cache.get(key) ?? await checkTypesPureAsync(sources, limit, pause));
    this.cache.delete(key);
    this.cache.set(key, result.map(item => ({ ...item })));
    if (this.cache.size > RESULT_CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return result.map(item => ({ ...item }));
  }

  /** No-op lifecycle hook matching `Builds.close()`. */
  async close(): Promise<void> {
    this.cache.clear();
  }
}

/** Shared isolate-level WorkerBuilds instance. */
export const workerBuilds = new WorkerBuilds();

/** Typecheck a bot's TypeScript files using the shared `workerBuilds`. */
export const typecheckPure = (sources: Record<string, string>, limit = 20): Promise<Problem[]> =>
  workerBuilds.typecheck(sources, limit);
