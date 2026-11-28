/**
 * 100% pure-JS / Cloudflare Workers–compatible TypeScript typechecker for camel-bots.
 *
 * Zero `node:fs`, zero `node:module`/`createRequire`, zero `node:path`, zero `node:crypto`.
 * All ES2023 standard library `.d.ts` files and `bot-sdk.d.ts` are served directly from memory
 * via `src/runtime/generated-ts-libs.ts`.
 */
import ts from "typescript";
import { BOT_SDK_DTS, TS_LIB_FILES } from "./generated-ts-libs.ts";

/** The bot SDK's types (`import type { Bot } from "camel-bots"`), as bot authors and the builder see them. */
export const BOT_SDK = BOT_SDK_DTS;

const ROOT = "/bot/";
const SDK = "/camel-bots/index.d.ts";
const LIB_DIR = "/lib";

type VersionedSourceFile = ts.SourceFile & { version?: string };

const textEncoder = new TextEncoder();

// Pure-JS SHA-256 constants (FIPS 180-4).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous pure-JS SHA-256 hex digest of UTF-8 text (zero `node:crypto`). */
export function sha256Hex(text: string): string {
  const bytes = textEncoder.encode(text);
  const len = bytes.length;
  const totalLen = ((len + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, "0")).join("");
}

/** Pure-JS POSIX path normalization matching `node:path`'s `posix.normalize`. */
export function normalizePosix(input: string): string {
  if (input.length === 0) return ".";
  const isAbs = input.charCodeAt(0) === 47;
  const trailingSlash = input.charCodeAt(input.length - 1) === 47;
  const parts = input.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join("/");
  if (isAbs) {
    if (joined.length === 0) return "/";
    return trailingSlash ? `/${joined}/` : `/${joined}`;
  }
  if (joined.length === 0) return trailingSlash ? "./" : ".";
  return trailingSlash ? `${joined}/` : joined;
}

/** Pure-JS POSIX dirname matching `node:path`'s `posix.dirname`. */
export function dirnamePosix(input: string): string {
  if (input.length === 0) return ".";
  let end = input.length - 1;
  while (end > 0 && input.charCodeAt(end) === 47) end--;
  const slash = input.lastIndexOf("/", end);
  if (slash === -1) return ".";
  if (slash === 0) return "/";
  return input.slice(0, slash);
}

/** Pure-JS POSIX path join matching `node:path`'s `posix.join`. */
export function joinPosix(...segments: string[]): string {
  const nonEmpty = segments.filter(s => s.length > 0);
  if (nonEmpty.length === 0) return ".";
  return normalizePosix(nonEmpty.join("/"));
}

/** Pure-JS UTF-8 byte length (zero `Buffer`). */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/**
 * Resolves a normalized path to one of the bundled ES2023 standard library filenames
 * when it lies strictly inside `/lib/`.
 */
export function libNameOf(name: string): string | undefined {
  const path = normalizePosix(name);
  if (!path.startsWith(`${LIB_DIR}/`)) return undefined;
  const rel = path.slice(LIB_DIR.length + 1);
  if (rel.length === 0 || rel.includes("/")) return undefined;
  return Object.hasOwn(TS_LIB_FILES, rel) ? rel : undefined;
}

/**
 * A bot's TypeScript as the runtime runs it: ES2023 with no DOM and no Node, the SDK's types, strict.
 * JavaScript files are bundled but not checked. Matches `src/runtime/typecheck.ts` OPTIONS verbatim.
 */
const OPTIONS: ts.CompilerOptions = {
  // Default lib comes from host.getDefaultLibFileName() (lib.es2023.d.ts) rather than options.lib so
  // SemanticDiagnosticsBuilderProgram never dereferences an uninitialized resolvedLibReferences map when a file
  // references a no-default-lib .d.ts (TS 5.8 bug in isSourceFileDefaultLibrary).
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  types: [],
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  allowJs: true,
  checkJs: false,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
  isolatedModules: true,
  noUnusedLocals: false,
  exactOptionalPropertyTypes: false,
};

// The standard library and the SDK are parsed once per isolate: they are most of a check's work.
const shared = new Map<string, VersionedSourceFile>();
function sharedFile(fileName: string): VersionedSourceFile | undefined {
  let file = shared.get(fileName);
  if (file) return file;
  const libName = libNameOf(fileName);
  const text = fileName === SDK ? BOT_SDK_DTS : libName !== undefined ? TS_LIB_FILES[libName] : undefined;
  if (text === undefined) return undefined;
  file = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2023, true) as VersionedSourceFile;
  shared.set(fileName, file);
  return file;
}

export type TypeProblem = { file: string; line: number; message: string };

/**
 * Retained for API compatibility with `src/runtime/typecheck.ts`.
 * `checkTypesPure` intentionally does not retain `ts.Program` or bot ASTs across calls so
 * Cloudflare Workers isolates stay well below the 128 MiB memory limit (while `shared` keeps
 * the parsed ES2023/SDK `.d.ts` ASTs).
 */
export function resetTypecheckCache(): void {}

/** Eagerly parse lib.es2023.*.d.ts + bot-sdk.d.ts into `shared`. */
export function warmupTypecheckPure(): void {
  checkTypesPure({ "bot.ts": "export default {};" }, 1);
}

/** Synchronous work holds the Worker isolate's only thread. Give every request's connection handshakes and timers a turn. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>(resolve => setTimeout(resolve, 0));
}

/**
 * Pure-JS in-memory typechecker for a bot's TypeScript files.
 * Returns up to `limit` problems sorted deterministically by file and position.
 * Zero filesystem, zero `createRequire`, zero Node-only APIs.
 *
 * Uses a short-lived `ts.createProgram` per call (reusing only the parsed ES2023 + SDK `.d.ts`
 * ASTs in `shared`) so neither the TypeChecker nor parsed bot ASTs remain pinned in isolate heap
 * after the check completes.
 */
export function checkTypesPure(sources: Record<string, string>, limit = 20): TypeProblem[] {
  const steps = typecheckSteps(sources, limit);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Pause after parsing each root, creating the checker, and checking each bot file. */
export async function checkTypesPureAsync(sources: Record<string, string>, limit = 20, pause = yieldToEventLoop): Promise<TypeProblem[]> {
  const steps = typecheckSteps(sources, limit);
  let step = steps.next();
  while (!step.done) {
    await pause();
    step = steps.next();
  }
  return step.value;
}

function* typecheckSteps(sources: Record<string, string>, limit: number): Generator<void, TypeProblem[], void> {
  // Every path is normalized before it is looked up: the bot's own files, the SDK, and the bundled ES2023 libs.
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(sources)) {
    const norm = normalizePosix(ROOT + path);
    if (!norm.startsWith(ROOT)) continue;
    files.set(norm, text);
  }
  const bot = (name: string) => files.get(normalizePosix(name));
  const parsedBotFiles = new Map<string, ts.SourceFile>();
  const host: ts.CompilerHost = {
    getSourceFile: name => {
      const norm = normalizePosix(name);
      const text = files.get(norm);
      if (text !== undefined) {
        let sf = parsedBotFiles.get(norm);
        if (!sf) {
          sf = ts.createSourceFile(norm, text, ts.ScriptTarget.ES2023, true);
          parsedBotFiles.set(norm, sf);
        }
        return sf;
      }
      return sharedFile(norm);
    },
    getDefaultLibFileName: () => `${LIB_DIR}/lib.es2023.d.ts`,
    getDefaultLibLocation: () => LIB_DIR,
    writeFile: () => {},
    getCurrentDirectory: () => ROOT,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: name => {
      const norm = normalizePosix(name);
      return files.has(norm) || norm === SDK || libNameOf(norm) !== undefined;
    },
    readFile: name => {
      const norm = normalizePosix(name);
      const text = files.get(norm);
      if (text !== undefined) return text;
      if (norm === SDK) return BOT_SDK_DTS;
      const libName = libNameOf(norm);
      return libName !== undefined ? TS_LIB_FILES[libName] : undefined;
    },
    directoryExists: name => {
      const path = normalizePosix(name);
      return path === "/" || path === ROOT.slice(0, -1) || path.startsWith(ROOT) || path === "/camel-bots" || path === LIB_DIR;
    },
    getDirectories: () => [],
  };

  const roots = [...files.keys()].filter(name => /\.m?ts$/.test(name));
  for (const root of roots) {
    host.getSourceFile(root, ts.ScriptTarget.ES2023);
    yield;
  }
  const program = ts.createProgram([SDK, ...roots], OPTIONS, host);
  program.getTypeChecker();
  yield;

  const syntactic: ts.Diagnostic[] = [];
  const semantic: ts.Diagnostic[] = [];
  for (const sf of program.getSourceFiles()) {
    if (bot(sf.fileName) === undefined) continue;
    syntactic.push(...program.getSyntacticDiagnostics(sf));
    semantic.push(...program.getSemanticDiagnostics(sf));
    yield;
  }
  const diagnostics = [
    ...ts.sortAndDeduplicateDiagnostics(syntactic),
    ...ts.sortAndDeduplicateDiagnostics(semantic),
  ];

  return diagnostics.slice(0, limit).map(diagnostic => ({
    file: normalizePosix(diagnostic.file!.fileName).slice(ROOT.length),
    line: diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
  }));
}
