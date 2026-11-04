import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, resolve, sep } from "node:path";
import { build, version as esbuildVersion, type Loader, type Plugin } from "esbuild";
import { parse, serialize, defaultTreeAdapter as tree, html, type DefaultTreeAdapterMap } from "parse5";
import ts from "typescript";
import { BundleError, type Problem } from "./build.ts";
import { checkUiProjectSize, type BotUiArtifact, type BotUiBuildManifest } from "./ui-build.ts";
import { botUiClientSource } from "./ui-client.ts";
import { checkBotUiTypes } from "./ui-typecheck.ts";
import { rpcMethodProblem } from "../shared/bot-ui.ts";
import { uiBrowserArtifactProblem } from "../ui/browser-protocol.ts";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const require = createRequire(import.meta.url);
const packageVersion = (name: string) => JSON.parse(readFileSync(name === "parse5" ? resolve(dirname(require.resolve(name)), "../package.json") : require.resolve(`${name}/package.json`), "utf8")).version as string;
const versions = { compiler: "camel-ui-1", esbuild: esbuildVersion, html: packageVersion("parse5"), typescript: ts.version, react: packageVersion("react"), reactDom: packageVersion("react-dom"), scheduler: packageVersion("scheduler"), reactTypes: packageVersion("@types/react"), reactDomTypes: packageVersion("@types/react-dom") };
export const UI_BUILD_VERSION = Object.entries(versions).map(([name, version]) => `${name}@${version}`).join(";");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const integrity = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
const element = (node: Node): node is Element => "tagName" in node;
const text = (node: Element) => node.childNodes.map(child => child.nodeName === "#text" ? (child as DefaultTreeAdapterMap["textNode"]).value : "").join("");
const attr = (node: Element, name: string) => node.attrs.find(attribute => attribute.name === name)?.value;

export function uiSourceHash(sources: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(sources).filter(path => !path.endsWith(".md")).sort()) hash.update(`${Buffer.byteLength(path)}:${path}${Buffer.byteLength(sources[path]!)}:${sources[path]}`);
  return hash.digest("hex");
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function ownPath(base: string, name: string): string {
  if (!name || /[\\\0?#:]/.test(name) || name.startsWith("/") || name.startsWith("//")) throw new Error(`Use a local UI file, not ${JSON.stringify(name)}`);
  const path = posix.join(posix.dirname(base), name);
  if (!path.startsWith("ui/")) throw new Error("UI imports must stay inside ui/");
  return path;
}
const imageData = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-zA-Z0-9+/=\s]+$/;

/** The parser and compilers run in the build subprocess; this function never evaluates author code. */
export async function compileBotUi(sources: Record<string, string>, manifest: BotUiBuildManifest, appOrigin: string): Promise<BotUiArtifact> {
  checkUiProjectSize(sources);
  const origin = new URL(appOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== appOrigin) throw new BundleError("Invalid UI app origin", [{ message: "The app origin must be an HTTP(S) origin without a path" }]);
  const entry = manifest.ui?.entry;
  if (!entry || !entry.startsWith("ui/") || posix.normalize(entry) !== entry || !entry.endsWith(".html") || !Object.hasOwn(sources, entry)) throw new BundleError("No UI entry", [{ file: entry, message: "Declare an existing ui/*.html entry file" }]);
  for (const path of Object.keys(sources)) if (path.startsWith("/") || posix.normalize(path) !== path || /[\\\0]/.test(path)) throw new BundleError("Invalid source path", [{ file: path, message: "Project paths must be relative and normalized" }]);
  for (const [name, method] of Object.entries(manifest.rpc ?? {})) {
    const problem = rpcMethodProblem(method);
    if (problem) throw new BundleError("Invalid UI method", [{ message: `${name}: ${problem}` }]);
  }
  const document = parse(sources[entry]!, { sourceCodeLocationInfo: true });
  const browserSources = Object.fromEntries(Object.entries(sources).filter(([path]) => path.startsWith("ui/")));
  const scripts: string[] = [], styles: string[] = [];
  const inline = new Map<string, { file: string; line: number }>();
  const problems: Problem[] = [];
  const issue = (node: Element, message: string) => problems.push({ file: entry, line: node.sourceCodeLocation?.startLine, message });
  const local = (node: Element, value: string) => {
    try {
      const path = ownPath(entry, value);
      if (!Object.hasOwn(browserSources, path)) throw new Error(`Cannot find ${JSON.stringify(value)} among the UI files`);
      return path;
    } catch (error) { issue(node, (error as Error).message); return undefined; }
  };
  const visit = (node: Node, inTemplate = false) => {
    if (!element(node)) return;
    const tag = node.tagName;
    if (inTemplate && ["script", "style", "link"].includes(tag)) issue(node, "Place scripts and styles outside <template> so they load with the page");
    if (["iframe", "frame", "frameset", "object", "embed", "base", "portal", "fencedframe"].includes(tag)) issue(node, `<${tag}> is not allowed in a bot page`);
    for (const attribute of node.attrs) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on")) issue(node, `Inline ${name} handlers are not allowed; add an event listener in JavaScript`);
      if (name === "style") issue(node, "Inline style attributes are not allowed; use a stylesheet or <style> block");
      if (["action", "formaction", "srcdoc", "srcset", "ping", "background", "poster"].includes(name)) issue(node, `${name} is not allowed in a bot page`);
      if (name === "href" && tag !== "link" && !attribute.value.startsWith("#")) issue(node, "Links must stay within the page; use a #fragment");
      if (name === "src" && !["script", "img"].includes(tag)) issue(node, `External media is not allowed: ${tag}[src]`);
    }
    if (tag === "meta" && attr(node, "http-equiv") !== undefined) issue(node, "HTTP directives and refresh are not allowed in the page");
    if (tag === "script") {
      if (attr(node, "type") && !["module", "text/javascript", "application/javascript"].includes(attr(node, "type")!)) issue(node, "Use a JavaScript module script");
      const src = attr(node, "src");
      if (src) { const path = local(node, src); if (path) scripts.push(path); }
      else {
        const path = posix.join(posix.dirname(entry), `__camel_inline_${scripts.length}.js`);
        if (Object.hasOwn(browserSources, path)) issue(node, `${path} is reserved for the UI compiler`);
        browserSources[path] = text(node); scripts.push(path);
        inline.set(path, { file: entry, line: node.sourceCodeLocation?.startTag?.endLine ?? 1 });
      }
      tree.detachNode(node);
      return;
    }
    if (tag === "style") {
      const path = posix.join(posix.dirname(entry), `__camel_style_${styles.length}.css`);
      if (Object.hasOwn(browserSources, path)) issue(node, `${path} is reserved for the UI compiler`);
      browserSources[path] = text(node); styles.push(path);
      inline.set(path, { file: entry, line: node.sourceCodeLocation?.startTag?.endLine ?? 1 });
      tree.detachNode(node);
      return;
    }
    if (tag === "link") {
      if (attr(node, "rel") !== "stylesheet") issue(node, "Only local stylesheet links are supported");
      const path = local(node, attr(node, "href") ?? "");
      if (path) styles.push(path);
      tree.detachNode(node);
      return;
    }
    if (tag === "img") {
      const src = node.attrs.find(attribute => attribute.name === "src");
      if (src && !imageData.test(src.value)) {
        const path = local(node, src.value);
        if (path && path.endsWith(".svg")) src.value = `data:image/svg+xml;base64,${Buffer.from(browserSources[path]!).toString("base64")}`;
        else if (path) issue(node, "Use a local SVG image or a base64 PNG, JPEG, GIF, WebP or AVIF image");
      }
    }
    for (const child of [...node.childNodes]) visit(child, inTemplate);
    if ("content" in node) for (const child of [...(node as DefaultTreeAdapterMap["template"]).content.childNodes]) visit(child, true);
  };
  for (const node of [...document.childNodes]) visit(node);
  if (problems.length) throw new BundleError("Invalid bot UI", problems.slice(0, 20));
  const typeProblems = checkBotUiTypes(browserSources, manifest.rpc ?? {});
  if (typeProblems.length) throw new BundleError("The bot UI does not typecheck", typeProblems);
  const roots = ["react", "react-dom", "scheduler"].map(name => realpathSync(dirname(require.resolve(`${name}/package.json`))));
  const platformPath = (path: string) => {
    const found = realpathSync(path);
    if (!roots.some(root => found.startsWith(root + sep))) throw new Error("The UI cannot import that platform file");
    return found;
  };
  const entries = new Map<string, string>([...styles.map((path, index) => [`style:${index}`, path] as const), ...scripts.map((path, index) => [`script:${index}`, path] as const)]);
  const resolveOwn = (path: string) => ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".json", "/index.ts", "/index.tsx", "/index.js"].map(extension => path + extension).find(candidate => Object.hasOwn(browserSources, candidate));
  const plugin: Plugin = { name: "camel-ui-files", setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => {
      try {
        if (args.kind === "entry-point") return { path: "entry", namespace: "ui-entry" };
        if (args.path === "@camel/bot" && ["ui", "ui-entry"].includes(args.namespace)) return { path: "client", namespace: "ui-sdk" };
        if (args.namespace === "ui-entry" && entries.has(args.path)) return { path: entries.get(args.path)!, namespace: "ui" };
        if (args.namespace === "ui-platform") {
          const found = createRequire(args.importer).resolve(args.path);
          return { path: platformPath(found), namespace: "ui-platform" };
        }
        if (args.namespace === "ui" && ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"].includes(args.path)) return { path: platformPath(require.resolve(args.path)), namespace: "ui-platform" };
        if (args.kind === "url-token" && (imageData.test(args.path) || /^data:font\/(?:woff2?|ttf);base64,[a-zA-Z0-9+/=\s]+$/.test(args.path))) return { path: args.path, external: true };
        if (args.namespace !== "ui" || !args.path.startsWith(".")) throw new Error(`Cannot import ${JSON.stringify(args.path)}: use local UI files, @camel/bot or pinned React`);
        const path = resolveOwn(ownPath(args.importer, args.path));
        if (!path) throw new Error(`Cannot find ${JSON.stringify(args.path)} among the UI files`);
        return { path, namespace: "ui" };
      } catch (error) { return { errors: [{ text: (error as Error).message }] }; }
    });
    builder.onLoad({ filter: /.*/, namespace: "ui-entry" }, () => ({ contents: `import { ready } from "@camel/bot";\n${styles.map((_, index) => `import "style:${index}";`).join("\n")}\nready.then(async () => { ${scripts.map((_, index) => `await import("script:${index}");`).join(" ")} }).catch(error => console.error(error.message));`, loader: "js" }));
    builder.onLoad({ filter: /.*/, namespace: "ui-sdk" }, () => ({ contents: botUiClientSource(appOrigin, Object.keys(manifest.rpc ?? {})), loader: "js" }));
    builder.onLoad({ filter: /.*/, namespace: "ui-platform" }, args => ({ contents: readFileSync(args.path, "utf8"), loader: "js" }));
    builder.onLoad({ filter: /.*/, namespace: "ui" }, args => {
      const extension = posix.extname(args.path);
      const loader = ({ ".js": "js", ".mjs": "js", ".ts": "ts", ".mts": "ts", ".tsx": "tsx", ".jsx": "jsx", ".json": "json", ".css": "css", ".svg": "dataurl" } satisfies Record<string, Loader> as Record<string, Loader>)[extension];
      if (loader && ["js", "jsx", "ts", "tsx"].includes(loader)) {
        const parsed = ts.createSourceFile(args.path, browserSources[args.path]!, ts.ScriptTarget.ESNext, true, loader === "tsx" || loader === "jsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
        let dynamic = false;
        const scan = (node: ts.Node) => {
          if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && (!node.arguments[0] || !ts.isStringLiteral(node.arguments[0]))) dynamic = true;
          ts.forEachChild(node, scan);
        };
        scan(parsed);
        if (dynamic) return { errors: [{ text: "UI imports must name a local file or pinned platform package literally" }] };
      }
      return loader ? { contents: browserSources[args.path], loader } : { errors: [{ text: `Unsupported UI file ${args.path}` }] };
    });
  } };
  let output;
  try { output = await build({ entryPoints: ["entry"], outdir: "/ui-output", bundle: true, write: false, platform: "browser", format: "iife", target: "es2023", jsx: "automatic", minify: true, legalComments: "none", charset: "utf8", define: { "process.env.NODE_ENV": '"production"' }, plugins: [plugin], logLevel: "silent" }); }
  catch (error) {
    const errors = (error as { errors?: Array<{ text: string; location?: { file: string; line: number } | null }> }).errors;
    if (!errors) throw error;
    throw new BundleError("The bot UI does not build", errors.slice(0, 20).map(({ text: message, location }) => {
      const path = location?.file.replace(/^ui:/, ""), mapped = path ? inline.get(path) : undefined;
      return { message, ...(path ? { file: mapped?.file ?? path, line: (location?.line ?? 1) + (mapped?.line ?? 1) - 1 } : {}) };
    }));
  }
  const script = output.outputFiles.find(file => file.path.endsWith(".js"))?.text ?? "";
  const css = output.outputFiles.find(file => file.path.endsWith(".css"))?.text ?? "";
  const head = document.childNodes.flatMap(node => element(node) ? node.childNodes : []).find(node => element(node) && node.tagName === "head") as Element;
  const body = document.childNodes.flatMap(node => element(node) ? node.childNodes : []).find(node => element(node) && node.tagName === "body") as Element;
  const append = (parent: Element, tag: string, content: string) => { const node = tree.createElement(tag, html.NS.HTML, []); tree.insertText(node, content); tree.appendChild(parent, node); };
  if (css) append(head, "style", css);
  append(body, "script", script);
  const htmlText = "<!doctype html>\n" + serialize(document).replace(/^<!DOCTYPE html>/i, "");
  // HTML parsing must preserve the exact generated blocks whose hashes we authorize.
  const reparsed = parse(htmlText), blocks: Record<string, string[]> = { script: [], style: [] };
  const readBlocks = (node: Node) => { if (element(node)) { if (Object.hasOwn(blocks, node.tagName)) blocks[node.tagName]!.push(text(node)); for (const child of node.childNodes) readBlocks(child); } };
  for (const node of reparsed.childNodes) readBlocks(node);
  if (blocks.script!.length !== 1 || blocks.script![0] !== script || blocks.style!.join("") !== css) throw new BundleError("Unsafe inline UI block", [{ file: entry, message: "The generated script or stylesheet contains an HTML closing-tag sequence; rewrite that literal" }]);
  const csp = `sandbox allow-scripts; default-src 'none'; script-src ${integrity(script)}; style-src ${css ? integrity(css) : "'none'"}; img-src data:; font-src data:; connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${appOrigin}`;
  const artifactProblem = uiBrowserArtifactProblem(htmlText, csp);
  if (artifactProblem) throw new BundleError("The UI is too large", [{ message: artifactProblem }]);
  const contractHash = digest(canonical(manifest.rpc ?? {}));
  return { html: htmlText, csp, hash: digest(canonical({ html: htmlText, csp, buildVersion: UI_BUILD_VERSION, contractHash })), sourceHash: uiSourceHash(sources), contractHash, buildVersion: UI_BUILD_VERSION, bytes: Buffer.byteLength(htmlText) };
}
