import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix } from "node:path";
import ts from "typescript";

/** The bot SDK's types (`import type { Bot } from "camel-bots"`), as bot authors and the builder see them. */
export const BOT_SDK = readFileSync(new URL("./bot-sdk.d.ts", import.meta.url), "utf8");

const ROOT = "/bot/";
const SDK = "/camel-bots/index.d.ts";
const LIB_DIR = realpathSync(dirname(createRequire(import.meta.url).resolve("typescript/lib/lib.es2023.d.ts")));

/** A path the compiler asks for, normalized, when it is one of the standard library's files: the only ones read from disk. */
export function libPath(name: string): string | undefined {
  const path = posix.normalize(name);
  return path.startsWith(`${LIB_DIR}/`) ? path : undefined;
}

/**
 * A bot's TypeScript as v8-exec runs it: ES2023 with no DOM and no Node, the SDK's types, strict. JavaScript files are
 * bundled but not checked.
 */
const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.es2023.d.ts"], types: [], strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: false,
  resolveJsonModule: true, allowImportingTsExtensions: true, isolatedModules: true, noUnusedLocals: false, exactOptionalPropertyTypes: false,
};

// The standard library and the SDK are parsed once per process: they are most of a check's work.
const shared = new Map<string, ts.SourceFile>();
function sharedFile(fileName: string): ts.SourceFile | undefined {
  let file = shared.get(fileName);
  if (file) return file;
  const lib = libPath(fileName);
  const text = fileName === SDK ? BOT_SDK : lib ? ts.sys.readFile(lib) : undefined;
  if (text === undefined) return undefined;
  file = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true);
  shared.set(fileName, file);
  return file;
}

export type TypeProblem = { file: string; line: number; message: string };

/**
 * Typecheck a bot's TypeScript files: what the compiler says, by file and line (at most `limit`). Synchronous and
 * unbounded: the node runs it on a typecheck worker (Builds.typecheck, build.ts), never on its own event loop.
 */
export function checkTypes(sources: Record<string, string>, limit = 20): TypeProblem[] {
  // Every path is normalized before it is looked up: the bot's own files, the SDK, and the standard library's files
  // (`/// <reference path>` and imports climbing out of /bot or the library reach nothing else).
  const files = new Map(Object.entries(sources).map(([path, text]) => [posix.normalize(ROOT + path), text]));
  const bot = (name: string) => files.get(posix.normalize(name));
  const host: ts.CompilerHost = {
    getSourceFile: name => {
      const text = bot(name);
      return text !== undefined ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2023, true) : sharedFile(posix.normalize(name));
    },
    getDefaultLibFileName: () => posix.join(LIB_DIR, "lib.es2023.d.ts"),
    getDefaultLibLocation: () => LIB_DIR,
    writeFile: () => {},
    getCurrentDirectory: () => ROOT,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: name => {
      const lib = libPath(name);
      return bot(name) !== undefined || posix.normalize(name) === SDK || (lib !== undefined && ts.sys.fileExists(lib));
    },
    readFile: name => {
      const lib = libPath(name);
      return bot(name) ?? (posix.normalize(name) === SDK ? BOT_SDK : lib && ts.sys.readFile(lib));
    },
    directoryExists: name => {
      const path = posix.normalize(name);
      return path === "/" || path === ROOT.slice(0, -1) || path.startsWith(ROOT) || path === "/camel-bots" || path === LIB_DIR || libPath(path) !== undefined;
    },
    getDirectories: () => [],
  };
  const roots = [...files.keys()].filter(name => /\.m?ts$/.test(name));
  const program = ts.createProgram([SDK, ...roots], OPTIONS, host);
  const diagnostics = [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
    .filter(diagnostic => diagnostic.file && bot(diagnostic.file.fileName) !== undefined);
  return diagnostics.slice(0, limit).map(diagnostic => ({
    file: posix.normalize(diagnostic.file!.fileName).slice(ROOT.length),
    line: diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
}
