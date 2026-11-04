import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, resolve, sep } from "node:path";
import ts from "typescript";
import type { Problem } from "./build.ts";
import { generateBotUiTypes, type UiRpcTypes } from "./ui-client.ts";

const require = createRequire(import.meta.url);
const root = "/bot/";
const sdk = "/platform/camel-bot.d.ts";
const library = realpathSync(dirname(require.resolve("typescript/lib/lib.es2023.d.ts")));
const react = realpathSync(dirname(require.resolve("@types/react/package.json")));
const reactDom = realpathSync(dirname(require.resolve("@types/react-dom/package.json")));
const csstype = realpathSync(dirname(require.resolve("csstype/package.json")));
const packages: Record<string, string> = {
  react: resolve(react, "index.d.ts"), "react/jsx-runtime": resolve(react, "jsx-runtime.d.ts"),
  "react/jsx-dev-runtime": resolve(react, "jsx-dev-runtime.d.ts"), "react-dom": resolve(reactDom, "index.d.ts"),
  "react-dom/client": resolve(reactDom, "client.d.ts"), csstype: resolve(csstype, "index.d.ts"),
};
const trusted = (path: string) => [library, react, reactDom, csstype].some(dir => path.startsWith(dir + sep));

/** Runs only inside the UI build worker. No filesystem access outside the pinned types and standard library. */
export function checkBotUiTypes(sources: Record<string, string>, rpc: UiRpcTypes): Problem[] {
  const files = new Map(Object.entries(sources).filter(([name]) => name.startsWith("ui/")).map(([name, text]) => [root + name, text]));
  files.set(sdk, generateBotUiTypes(rpc));
  files.set("/platform/style.d.ts", "declare const text: string; export default text;");
  const read = (name: string): string | undefined => {
    const path = posix.normalize(name);
    const own = files.get(path);
    if (own !== undefined) return own;
    if (!trusted(path)) return undefined;
    try { return readFileSync(path, "utf8"); } catch { return undefined; }
  };
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"], jsx: ts.JsxEmit.ReactJSX,
    types: [], strict: true, noEmit: true, skipLibCheck: true, allowJs: true, checkJs: false,
    resolveJsonModule: true, allowImportingTsExtensions: true, isolatedModules: true,
  };
  const host: ts.CompilerHost = {
    getSourceFile: (name, languageVersion) => {
      const text = read(name);
      return text === undefined ? undefined : ts.createSourceFile(name, text, languageVersion, true);
    },
    getDefaultLibFileName: () => resolve(library, "lib.es2023.d.ts"), getDefaultLibLocation: () => library,
    writeFile: () => {}, getCurrentDirectory: () => root, getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true, getNewLine: () => "\n", fileExists: name => read(name) !== undefined, readFile: read,
    directoryExists: name => name === "/" || name === "/bot" || name.startsWith("/bot/ui") || name === "/platform" || trusted(name + "/"),
    getDirectories: () => [],
    resolveModuleNames: (names, containingFile) => names.map(name => {
      if (name === "@camel/bot") return { resolvedFileName: sdk, extension: ts.Extension.Dts };
      if (Object.hasOwn(packages, name)) return { resolvedFileName: packages[name]!, extension: ts.Extension.Dts };
      if (name.endsWith(".css") && name.startsWith(".")) return { resolvedFileName: "/platform/style.d.ts", extension: ts.Extension.Dts };
      if (containingFile.startsWith(root) && (!name.startsWith(".") || !posix.resolve(posix.dirname(containingFile), name).startsWith(root + "ui/"))) return undefined;
      return ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
    }),
  };
  const roots = [...files.keys()].filter(name => /\.(?:[cm]?ts|tsx)$/.test(name));
  const program = ts.createProgram(roots, options, host);
  return [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]
    .filter(diagnostic => diagnostic.file?.fileName.startsWith(root) && files.has(diagnostic.file.fileName))
    .slice(0, 20).map(diagnostic => ({
      file: diagnostic.file!.fileName.slice(root.length), line: diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    }));
}
