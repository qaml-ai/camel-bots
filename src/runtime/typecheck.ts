import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import ts from "typescript";

/** The bot SDK's types (`import type { Bot } from "camel-bots"`), as bot authors and the builder see them. */
export const BOT_SDK = readFileSync(new URL("./bot-sdk.d.ts", import.meta.url), "utf8");

const ROOT = "/bot/";
const SDK = "/camel-bots/index.d.ts";
const LIB_DIR = dirname(createRequire(import.meta.url).resolve("typescript/lib/lib.es2023.d.ts"));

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
  const text = fileName === SDK ? BOT_SDK : fileName.startsWith(LIB_DIR) ? readFileSync(fileName, "utf8") : undefined;
  if (text === undefined) return undefined;
  file = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true);
  shared.set(fileName, file);
  return file;
}

export type TypeProblem = { file: string; line: number; message: string };

/** Typecheck a bot's TypeScript files: what the compiler says, by file and line (at most `limit`). */
export function typecheck(sources: Record<string, string>, limit = 20): TypeProblem[] {
  const files = new Map(Object.entries(sources).map(([path, text]) => [ROOT + path, text]));
  const host: ts.CompilerHost = {
    getSourceFile: name => sharedFile(name) ?? (files.has(name) ? ts.createSourceFile(name, files.get(name)!, ts.ScriptTarget.ES2023, true) : undefined),
    getDefaultLibFileName: () => join(LIB_DIR, "lib.es2023.d.ts"),
    getDefaultLibLocation: () => LIB_DIR,
    writeFile: () => {},
    getCurrentDirectory: () => ROOT,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: name => files.has(name) || name === SDK || (name.startsWith(LIB_DIR) && ts.sys.fileExists(name)),
    readFile: name => files.get(name) ?? (name === SDK ? BOT_SDK : name.startsWith(LIB_DIR) ? ts.sys.readFile(name) : undefined),
    directoryExists: name => name === "/" || name.startsWith(ROOT.slice(0, -1)) || name === "/camel-bots" || name.startsWith(LIB_DIR),
    getDirectories: () => [],
  };
  const roots = [...files.keys()].filter(name => /\.m?ts$/.test(name));
  const program = ts.createProgram([SDK, ...roots], OPTIONS, host);
  const diagnostics = [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
    .filter(diagnostic => diagnostic.file && files.has(diagnostic.file.fileName));
  return diagnostics.slice(0, limit).map(diagnostic => ({
    file: diagnostic.file!.fileName.slice(ROOT.length),
    line: diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
}
