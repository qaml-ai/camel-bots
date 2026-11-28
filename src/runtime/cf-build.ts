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
  numId: number;
  isJson?: boolean;
  params: [string, string, string];
  lines: string[];
  deps: string[];
  /** Per-line mapped segments for this module's emitted lines (only when `mapped`). */
  segments?: RawSegment[][];
}

const SHORT_ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

function allocShortIdent(prefix: string, used: Set<string>, startIndex = 0): { name: string; nextIndex: number } {
  let idx = startIndex;
  while (true) {
    let n = idx++;
    let suffix = "";
    do {
      suffix = SHORT_ID_CHARS[n % SHORT_ID_CHARS.length]! + suffix;
      n = Math.floor(n / SHORT_ID_CHARS.length) - 1;
    } while (n >= 0);
    const candidate = `${prefix}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return { name: candidate, nextIndex: idx };
    }
  }
}

function collectIdentifierNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return names;
}

function isObjectDefineEsModuleStmt(stmt: ts.Statement): boolean {
  if (!ts.isExpressionStatement(stmt)) return false;
  const expr = stmt.expression;
  if (!ts.isCallExpression(expr) || expr.arguments.length !== 3) return false;
  if (!ts.isPropertyAccessExpression(expr.expression)) return false;
  if (!ts.isIdentifier(expr.expression.expression) || expr.expression.expression.text !== "Object") return false;
  if (expr.expression.name.text !== "defineProperty") return false;
  const [arg0, arg1] = expr.arguments;
  return (
    !!arg0 && ts.isIdentifier(arg0) && arg0.text === "exports" &&
    !!arg1 && ts.isStringLiteral(arg1) && arg1.text === "__esModule"
  );
}

function isExportsVoidZeroStmt(stmt: ts.Statement): boolean {
  if (!ts.isExpressionStatement(stmt)) return false;
  let expr: ts.Expression = stmt.expression;
  let sawExportAssign = false;
  while (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    if (
      !ts.isPropertyAccessExpression(expr.left) ||
      !ts.isIdentifier(expr.left.expression) ||
      expr.left.expression.text !== "exports"
    ) {
      return false;
    }
    sawExportAssign = true;
    expr = expr.right;
  }
  return sawExportAssign && ts.isVoidExpression(expr);
}

function isGeneratedCjsRequireInit(expr: ts.Expression | undefined): boolean {
  if (!expr || !ts.isCallExpression(expr)) return false;
  if (ts.isIdentifier(expr.expression) && expr.expression.text === "require" && expr.arguments.length === 1) {
    return true;
  }
  if (
    ts.isIdentifier(expr.expression) &&
    (expr.expression.text === "__importDefault" || expr.expression.text === "__importStar") &&
    expr.arguments.length === 1
  ) {
    return isGeneratedCjsRequireInit(expr.arguments[0]);
  }
  return false;
}

function isWordLikeToken(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.Identifier ||
    kind === ts.SyntaxKind.PrivateIdentifier ||
    kind === ts.SyntaxKind.NumericLiteral ||
    kind === ts.SyntaxKind.BigIntLiteral ||
    kind === ts.SyntaxKind.RegularExpressionLiteral ||
    (kind >= ts.SyntaxKind.FirstKeyword && kind <= ts.SyntaxKind.LastKeyword)
  );
}

function needsHorizontalSpace(
  prevKind: ts.SyntaxKind,
  prevText: string,
  nextKind: ts.SyntaxKind,
  nextText: string,
): boolean {
  if (isWordLikeToken(prevKind) && isWordLikeToken(nextKind)) return true;
  if (prevText === "+" && (nextText === "+" || nextText === "++")) return true;
  if (prevText === "-" && (nextText === "-" || nextText === "--")) return true;
  if (prevText === "/" && (nextText === "/" || nextText === "*")) return true;
  if (prevKind === ts.SyntaxKind.NumericLiteral && nextText === ".") return true;
  if (prevText === "!" && nextText === "=") return true;
  if (prevText === "<" && nextText === "!--") return true;
  return false;
}

function canDropNewline(prevKind: ts.SyntaxKind, nextKind: ts.SyntaxKind): boolean {
  // Never triggers ASI after these delimiters/punctuators:
  if (
    prevKind === ts.SyntaxKind.SemicolonToken ||
    prevKind === ts.SyntaxKind.OpenBraceToken ||
    prevKind === ts.SyntaxKind.CommaToken ||
    prevKind === ts.SyntaxKind.OpenParenToken ||
    prevKind === ts.SyntaxKind.OpenBracketToken ||
    prevKind === ts.SyntaxKind.ColonToken ||
    prevKind === ts.SyntaxKind.EqualsToken ||
    prevKind === ts.SyntaxKind.EqualsGreaterThanToken ||
    prevKind === ts.SyntaxKind.QuestionToken ||
    prevKind === ts.SyntaxKind.BarBarToken ||
    prevKind === ts.SyntaxKind.AmpersandAmpersandToken ||
    prevKind === ts.SyntaxKind.QuestionQuestionToken
  ) {
    return true;
  }
  if (
    prevKind === ts.SyntaxKind.CloseBraceToken &&
    (nextKind === ts.SyntaxKind.ElseKeyword ||
      nextKind === ts.SyntaxKind.CatchKeyword ||
      nextKind === ts.SyntaxKind.FinallyKeyword ||
      nextKind === ts.SyntaxKind.CommaToken ||
      nextKind === ts.SyntaxKind.CloseParenToken ||
      nextKind === ts.SyntaxKind.CloseBracketToken ||
      nextKind === ts.SyntaxKind.SemicolonToken ||
      nextKind === ts.SyntaxKind.CloseBraceToken)
  ) {
    return true;
  }
  return false;
}

/**
 * Lossless, parser-exact JS whitespace minifier + CJS binding shortener powered by
 * TypeScript's own JS parser. Runs on the ALREADY-PRINTED JS (after TS's emit-time
 * `onSubstituteNode` has materialized every `exports.X` reference), so 100% of CJS
 * wrapper params and generated `*_1` import bindings are renamed safely with zero
 * missed references and exact V3 source map coordinate remapping.
 */
function minifyJsWithMap(
  jsCode: string,
  origSegments?: RawSegment[][],
): { lines: string[]; params: [string, string, string]; segments?: RawSegment[][] } {
  const defaultParams: [string, string, string] = ["exports", "require", "module"];
  if (!jsCode.length) return { lines: [], params: defaultParams, ...(origSegments ? { segments: [] } : {}) };

  const sf = ts.createSourceFile("m.js", jsCode, ts.ScriptTarget.ES2023, true, ts.ScriptKind.JS);

  // 1. Collect all identifier names & determine safe renames for generated CJS import bindings
  //    and the module wrapper parameters (exports, require, module).
  const usedNames = collectIdentifierNames(sf);
  const renameMap = new Map<string, string>();
  let shortIdx = 0;

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          /_\d+$/.test(decl.name.text) &&
          isGeneratedCjsRequireInit(decl.initializer) &&
          !renameMap.has(decl.name.text)
        ) {
          const alloc = allocShortIdent("_", usedNames, shortIdx);
          shortIdx = alloc.nextIndex;
          renameMap.set(decl.name.text, alloc.name);
        }
      }
    }
  }

  const shadowedParams = new Set<string>();
  const checkShadows = (node: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      (node.name.text === "exports" || node.name.text === "require" || node.name.text === "module")
    ) {
      shadowedParams.add(node.name.text);
    }
    ts.forEachChild(node, checkShadows);
  };
  checkShadows(sf);

  const pickParam = (orig: "exports" | "require" | "module", preferred: string): string => {
    if (shadowedParams.has(orig)) return orig;
    if (!usedNames.has(preferred)) {
      usedNames.add(preferred);
      renameMap.set(orig, preferred);
      return preferred;
    }
    const alloc = allocShortIdent("_", usedNames, shortIdx);
    shortIdx = alloc.nextIndex;
    renameMap.set(orig, alloc.name);
    return alloc.name;
  };
  const params: [string, string, string] = [
    pickParam("exports", "e"),
    pickParam("require", "r"),
    pickParam("module", "m"),
  ];

  const isNonRefIdent = (ident: ts.Identifier): boolean => {
    const parent = ident.parent;
    if (!parent) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === ident) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === ident) return true;
    if (
      (ts.isMethodDeclaration(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent) ||
        ts.isPropertyDeclaration(parent)) &&
      parent.name === ident
    ) {
      return true;
    }
    if ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && parent.label === ident) {
      return true;
    }
    return false;
  };

  const tokens: Array<{ start: number; end: number; kind: ts.SyntaxKind; text: string }> = [];

  const visit = (node: ts.Node): void => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken) {
        const start = node.getStart(sf, false);
        const end = node.getEnd();
        if (end > start) {
          let text = jsCode.slice(start, end);
          if (ts.isIdentifier(node)) {
            const mapped = renameMap.get(node.text);
            if (mapped && !isNonRefIdent(node)) {
              if (node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
                text = `${node.text}:${mapped}`;
              } else {
                text = mapped;
              }
            }
          }
          tokens.push({ start, end, kind: node.kind, text });
        }
      }
      return;
    }
    for (let i = 0; i < children.length; i++) visit(children[i]!);
  };
  visit(sf);

  if (tokens.length === 0) return { lines: [], params, ...(origSegments ? { segments: [] } : {}) };

  // Build old-offset -> (newLine, newCol) mapping for source-map remapping only when mapped.
  const lineStarts = origSegments ? sf.getLineStarts() : undefined;
  const tokenMap = origSegments ? new Map<number, { line: number; col: number }>() : undefined;

  const outLines: string[] = [];
  let curLine = "";
  let prevKind = ts.SyntaxKind.Unknown;
  let prevText = "";
  let prevEnd = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (i > 0) {
      const gap = jsCode.slice(prevEnd, tok.start);
      const hadNewline = gap.includes("\n") || gap.includes("\r");
      if (hadNewline && !canDropNewline(prevKind, tok.kind)) {
        outLines.push(curLine);
        curLine = "";
      } else if (curLine.length > 0 && needsHorizontalSpace(prevKind, prevText, tok.kind, tok.text)) {
        curLine += " ";
      }
    }

    if (tokenMap) {
      tokenMap.set(tok.start, { line: outLines.length, col: curLine.length });
    }

    // Multi-line tokens (e.g. template literals containing literal newlines) advance output lines properly.
    if (tok.text.includes("\n")) {
      const parts = tok.text.split("\n");
      curLine += parts[0]!;
      for (let p = 1; p < parts.length; p++) {
        outLines.push(curLine);
        curLine = parts[p]!;
      }
    } else {
      curLine += tok.text;
    }
    prevKind = tok.kind;
    prevText = tok.text;
    prevEnd = tok.end;
  }
  if (curLine.length > 0 || outLines.length === 0) outLines.push(curLine);

  if (!origSegments || !lineStarts || !tokenMap) {
    return { lines: outLines, params };
  }

  // Remap each original (oldLine, oldCol) segment to the nearest token at or after its byte offset.
  const tokenStarts = tokens.map(t => t.start);
  const findMappedPos = (offset: number): { line: number; col: number } | undefined => {
    let lo = 0;
    let hi = tokenStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tokenStarts[mid]! < offset) lo = mid + 1;
      else hi = mid;
    }
    const start = tokenStarts[lo];
    return start !== undefined ? tokenMap.get(start) : undefined;
  };

  const newSegments: RawSegment[][] = Array.from({ length: outLines.length }, () => []);
  for (let oldLine = 0; oldLine < origSegments.length; oldLine++) {
    const segs = origSegments[oldLine];
    if (!segs || segs.length === 0) continue;
    const lineStart = lineStarts[oldLine];
    if (lineStart === undefined) continue;
    for (const seg of segs) {
      const mapped = findMappedPos(lineStart + seg.genCol);
      if (mapped && newSegments[mapped.line]) {
        newSegments[mapped.line]!.push({
          genCol: mapped.col,
          srcLine: seg.srcLine,
          srcCol: seg.srcCol,
        });
      }
    }
  }
  for (const row of newSegments) {
    if (row.length > 1) row.sort((a, b) => a.genCol - b.genCol);
  }

  return { lines: outLines, params, segments: newSegments };
}

function compileModule(
  sources: Record<string, string>,
  id: string,
  numId: number,
  moduleIdOf: (path: string) => number,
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
      return { id, numId, isJson: true, params: ["e", "r", "m"], lines: ["null"], deps: [] };
    }
    return {
      id,
      numId,
      isJson: true,
      params: ["e", "r", "m"],
      lines: [JSON.stringify(parsed)],
      deps: [],
      ...(mapped ? { segments: [[{ genCol: 0, srcLine: 0, srcCol: 0 }]] } : {}),
    };
  }

  // Force `.ts` / `.js` suffix during transpileModule so TS always honors `ModuleKind.CommonJS`
  // (TS 5.8 forces ESM emit for `.mts` / `.mjs` filenames regardless of `compilerOptions.module`).
  const transpileFileName = id.replace(/\.mts$/, ".ts").replace(/\.mjs$/, ".js");
  const isJsFile = /\.m?js$/.test(id);
  const runtimeDeps = new Set<string>();
  let wrapperParams: [string, string, string] = ["exports", "require", "module"];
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

  // After-transform: inspect emitted CommonJS `require("...")` calls, rewrite to numeric IDs,
  // and drop redundant CJS boilerplate (`__esModule` and `exports.x = void 0`).
  const afterTransformer: ts.TransformerFactory<ts.SourceFile> = context => sourceFile => {
    const keptStatements: ts.Statement[] = [];
    for (const stmt of sourceFile.statements) {
      if (isObjectDefineEsModuleStmt(stmt) || isExportsVoidZeroStmt(stmt)) {
        continue;
      }
      keptStatements.push(stmt);
    }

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
          return ts.factory.updateCallExpression(
            node,
            node.expression,
            node.typeArguments,
            [ts.factory.createNumericLiteral(moduleIdOf(target))],
          );
        } else if (target === "camel-bots") {
          errors.push({
            file: id,
            message: `Cannot import "camel-bots": a bot imports only its own files`,
          });
        }
      }
      return ts.visitEachChild(node, visit, context);
    };

    const updated = ts.factory.updateSourceFile(sourceFile, keptStatements);
    return ts.visitEachChild(updated, visit, context);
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
  const rawLineCount = cleaned.length > 0 ? cleaned.split("\n").length : 0;

  let rawSegments: RawSegment[][] | undefined;
  if (mapped && result.sourceMapText) {
    try {
      const rawMap = JSON.parse(result.sourceMapText) as { mappings?: unknown };
      if (typeof rawMap.mappings === "string") {
        rawSegments = decodeSingleSourceMappings(rawMap.mappings, rawLineCount);
      }
    } catch {
      // Ignore malformed per-module source map; bundle map still builds cleanly.
    }
  }

  const minified = minifyJsWithMap(cleaned, rawSegments);
  return {
    id,
    numId,
    params: minified.params,
    lines: minified.lines,
    deps: [...runtimeDeps],
    ...(minified.segments ? { segments: minified.segments } : {}),
  };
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
  const moduleIds = new Map<string, number>([[entry, 0]]);
  const moduleIdOf = (path: string): number => {
    let existing = moduleIds.get(path);
    if (existing === undefined) {
      existing = moduleIds.size;
      moduleIds.set(path, existing);
    }
    return existing;
  };
  const compiled = new Map<string, CompiledModule>();
  const queue: string[] = [entry];

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (compiled.has(id)) continue;
    const mod = compileModule(sources, id, moduleIdOf(id), moduleIdOf, mapped, errors);
    compiled.set(id, mod);
    for (const dep of mod.deps) {
      if (!compiled.has(dep)) queue.push(dep);
    }
    yield;
  }

  if (errors.length > 0) {
    throw new BundleError("The bot does not build", errors.slice(0, 20));
  }

  const ordered = [...compiled.values()].sort((a, b) => a.numId - b.numId);
  const outLines: string[] = ["var __bot=(()=>{var __m=["];
  const mapEntries: Array<{ id: string; startLine: number; segments?: RawSegment[][] }> = [];

  for (const mod of ordered) {
    if (mod.isJson) {
      const startLine = outLines.length;
      outLines.push(`${mod.lines[0] ?? "null"},`);
      mapEntries.push({ id: mod.id, startLine, ...(mod.segments ? { segments: mod.segments } : {}) });
    } else {
      const [pE, pR, pM] = mod.params;
      outLines.push(`function(${pE},${pR},${pM}){`);
      const startLine = outLines.length;
      for (const line of mod.lines) outLines.push(line);
      outLines.push("},");
      mapEntries.push({ id: mod.id, startLine, ...(mod.segments ? { segments: mod.segments } : {}) });
    }
  }

  outLines.push(
    "];var __c=[];function __r(i){" +
      "if(i in __c)return __c[i].exports;" +
      "var f=__m[i];" +
      "if(f===void 0)throw new Error('Cannot find module '+i);" +
      "if(typeof f!=='function'){__c[i]={exports:f};return f;}" +
      "var d=__c[i]={exports:Object.defineProperty({},'__esModule',{value:true})};" +
      "f(d.exports,__r,d);" +
      "return d.exports;" +
      "};return __r(0);})();",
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
