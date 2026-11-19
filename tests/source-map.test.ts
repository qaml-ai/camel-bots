// A bot's script is bundled with whitespace stripped, and its errors name its own files and lines (src/runtime/source-map.ts):
// the map's reading, the stack of a template module that throws (mapped, and without a map as an old version has it),
// logged errors, load errors, whole stack lines, and the map staying out of the sandbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { build, type Plugin } from "esbuild";
import { Builds, bundleBot, V8Exec, v8ExecBinary, type CodeExecutor } from "../src/runtime/index.ts";
import { BundleMap, leanSourceMap, mapStack, SCRIPT_FIRST_LINE } from "../src/runtime/source-map.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { ALL_IN_ONE, IDS, TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const SOURCES: Record<string, string> = {
  "bot.ts": `import { roll } from "./lib/dice.ts";
import { say } from "./lib/words.ts";
export default {
  async message(event: { message: { content: string } }) {
    return say(roll(Number(event.message.content)));
  },
};
`,
  "lib/dice.ts": `export function roll(sides: number): number {
  if (!(sides >= 1)) throw new RangeError("sides must be at least 1");
  return 1 + Math.floor(Math.random() * sides);
}
`,
  "lib/words.ts": `const lines = \`one
two
three\`;
export function say(value: number): string {
  const marker = "marker-words";
  return \`\${marker} \${value} \${lines.split("\\n").length}\`;
}
`,
};

/** esbuild's own map of SOURCES (as build.ts bundles, before leanSourceMap), and the script. */
async function esbuildMap(sources: Record<string, string>) {
  const files: Plugin = { name: "files", setup(b) {
    b.onResolve({ filter: /.*/ }, args => ({ path: posix.join(args.kind === "entry-point" ? "/" : posix.dirname(args.importer), args.path), namespace: "bot" }));
    b.onLoad({ filter: /.*/, namespace: "bot" }, args => ({ contents: sources[args.path.slice(1)], loader: "ts" }));
  } };
  const built = await build({
    entryPoints: ["bot.ts"], bundle: true, write: false, format: "iife", globalName: "__bot", platform: "neutral", target: "es2023",
    plugins: [files], logLevel: "silent", legalComments: "none", charset: "utf8", outfile: "bot.js", minifyWhitespace: true, sourcemap: "external", sourcesContent: false,
  });
  const text = (suffix: string) => built.outputFiles!.find(file => file.path.endsWith(suffix))!.text;
  return { script: text(".js"), map: text(".js.map") };
}

/** A place in the script as V8 counts it (line from the function prelude.js makes of it, 1-based column). */
function placeOf(script: string, needle: string) {
  const at = script.indexOf(needle);
  assert.ok(at >= 0, needle);
  const before = script.slice(0, at).split("\n");
  return { line: before.length + SCRIPT_FIRST_LINE - 1, column: before.at(-1)!.length + 1 };
}
const lineOf = (text: string, needle: string) => text.split("\n").findIndex(line => line.includes(needle)) + 1;

test("the kept map is esbuild's, lean: the same file and line at every place in the script, with the bot's paths", async () => {
  const { script, map } = await esbuildMap(SOURCES);
  const lean = leanSourceMap(map);
  const named = JSON.parse(map).sources as string[];
  assert.deepEqual([...named].sort(), ["bot:/bot.ts", "bot:/lib/dice.ts", "bot:/lib/words.ts"], "esbuild names the bot's files in its namespace");
  assert.deepEqual(JSON.parse(lean).sources, named.map(source => source.slice("bot:/".length)));
  assert.ok(lean.length < map.length, "smaller than esbuild's");
  assert.equal(leanSourceMap(lean), lean, "already lean");
  const full = BundleMap.parse(map)!, kept = BundleMap.parse(lean)!;
  const lines = script.split("\n");
  assert.ok(lines.length > 2, "the template string keeps its line breaks: the script has more than one line");
  let mapped = 0;
  for (const [index, text] of lines.entries()) {
    for (let column = 1; column <= text.length + 1; column++) {
      const place = full.at(index + 1, column);
      assert.deepEqual(kept.at(index + 1, column), place, `${index + 1}:${column}`);
      if (place) mapped++;
    }
  }
  // esbuild's own helpers at the top come from no file; the bot's code does.
  assert.ok(mapped > 0, "places have files");
  assert.deepEqual(full.at(placeOf(script, "sides must be").line - SCRIPT_FIRST_LINE + 1, placeOf(script, "sides must be").column), { file: "lib/dice.ts", line: 2 });
});

test("mapStack: each place in a stack line becomes the bot's file and line; cut, unknown and unmapped text stays", async () => {
  const { script, sourceMap } = await new Builds({ workers: 0 }).bundleMapped(SOURCES, "bot.ts");
  const version = { sourceMap };
  const dice = placeOf(script, "sides must be"), words = placeOf(script, "marker-words");
  const at = (place: { line: number; column: number }) => `bot.js:${place.line}:${place.column}`;
  const stack = [
    "RangeError: sides must be at least 1",
    `    at roll (${at(dice)})`,
    `    at async Object.message (${at(words)})`,
    `    at ${at(dice)}`,
    `    at async ${at(words)}`,
    `    at eval (eval at make (${at(dice)}), <anonymous>:1:1)`,
  ].join("\n");
  assert.equal(mapStack(stack, version), [
    "RangeError: sides must be at least 1",
    "    at roll (lib/dice.ts:2)",
    `    at async Object.message (lib/words.ts:${lineOf(SOURCES["lib/words.ts"]!, "marker-words")})`,
    "    at lib/dice.ts:2",
    `    at async lib/words.ts:${lineOf(SOURCES["lib/words.ts"]!, "marker-words")}`,
    "    at eval (eval at make (lib/dice.ts:2), <anonymous>:1:1)",
  ].join("\n"));
  // A number cut short ("…"), a line past the script, text that isn't a stack line, and versions without a usable map.
  for (const text of [`    at roll (bot.js:${dice.line}:${String(dice.column).slice(0, 1)}…`, "    at roll (bot.js:9999:1)", `see ${at(dice)} for why`]) {
    assert.equal(mapStack(text, version), text);
  }
  for (const without of [{}, { sourceMap: "" }, { sourceMap: "not json" }, { sourceMap: JSON.stringify({ version: 3, sources: [], mappings: "!!" }) }]) {
    assert.equal(mapStack(stack, without), stack);
  }
});

test("a template module that throws: its stack names the module's file and line; an old version's keeps the script's", { skip, timeout: 120_000 }, async () => {
  const { files, problems } = await assembleTemplate([...ALL_IN_ONE]);
  assert.deepEqual(problems, []);
  const handler = "export async function command(event: CommandEvent, ctx: Ctx, core: ModCore): Promise<void> {\n";
  assert.ok(files["lib/moderation/commands.ts"]!.includes(handler), "moderation's command handler moved: change this test");
  files["lib/moderation/commands.ts"] = files["lib/moderation/commands.ts"]!.replace(handler, `${handler}  if (event.name === "warn") throw new TypeError("the warn command broke");\n`);
  const thrown = lineOf(files["lib/moderation/commands.ts"]!, "the warn command broke");
  const called = lineOf(files["lib/moderation/index.ts"]!, "command: (event, ctx, core) => command(event, ctx, core)");
  assert.ok(called > 0, "moderation's index calls command: change this test");
  const rig = await TemplateRig.start(files, pool);
  try {
    assert.ok(rig.version.sourceMap, "bundleBot made a map");
    assert.ok(rig.version.script.split("\n").length < 1_000, "whitespace stripped: a few hundred lines, not tens of thousands");
    const mapped = (await rig.command("mod warn", { member: IDS.bo, reason: "spam" })).outcome;
    assert.equal(mapped.reason, "code");
    const lines = mapped.error!.split("\n");
    assert.equal(lines[0], "TypeError: [moderation] /mod warn: the warn command broke");
    assert.equal(lines[1], `    at command (lib/moderation/commands.ts:${thrown})`);
    assert.equal(lines[2], `    at Object.command (lib/moderation/index.ts:${called})`);
    for (const line of lines.slice(1)) assert.match(line, /^ {4}at \S+ \((?:bot\.ts|lib\/[\w/-]+\.ts):\d+\)$/, "every frame: its function, then the bot's file and line");
    console.log(`mapped:\n${mapped.error}`);

    // A version made before maps were kept: the same script's own lines, as every error read before this change.
    const kept = rig.version;
    rig.version = { bot: kept.bot, version: kept.version, script: kept.script, manifest: kept.manifest, createdAt: kept.createdAt };
    const old = (await rig.command("mod warn", { member: IDS.bo, reason: "spam" })).outcome;
    assert.equal(old.error!.split("\n")[0], lines[0]);
    for (const line of old.error!.split("\n").slice(1)) assert.match(line, /^ {4}at \S+ \(bot\.js:\d+:\d+\)$/);
    console.log(`without a map:\n${old.error}`);
    assert.equal(mapStack(old.error!, kept), mapped.error, "the map changes the places and nothing else");
  } finally { rig.close(); }
});

test("a logged error names the bot's files too, and a load error does", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start({
    "bot.ts": `import { oops } from "./lib/oops.ts";\nexport default { async message() { console.error(oops()); } };\n`,
    "lib/oops.ts": `export function oops() {\n  return new Error("logged");\n}\n`,
  }, pool);
  try {
    const run = await rig.message("hi");
    assert.equal(run.outcome.ok, true, run.outcome.error);
    const logged = run.logs.find(line => line.startsWith("error: Error: logged"));
    assert.ok(logged, run.logs.join("\n"));
    assert.match(logged, /\n {4}at oops \(lib\/oops\.ts:2\)\n {4}at Object\.message \(bot\.ts:2\)/);
    assert.doesNotMatch(logged, /bot\.js:/);
  } finally { rig.close(); }
  await assert.rejects(bundleBot({
    "bot.ts": `import "./lib/boot.ts";\nexport default { message() {} };\n`,
    "lib/boot.ts": `export const ready = true;\nthrow new Error("boom at load");\n`,
  }, "bot.ts", { pool }), (error: unknown) => {
    const { message } = error as Error;
    assert.match(message, /^The bot does not load:\nError: boom at load\n {4}at .*lib\/boot\.ts:2\)?$/m);
    assert.doesNotMatch(message, /bot\.js:/);
    return true;
  });
});

test("a stack is cut at whole lines, so no place is cut short", { skip, timeout: 60_000 }, async () => {
  const name = `deep${"x".repeat(900)}`;
  const rig = await TemplateRig.start({
    "bot.ts": `function ${name}(n: number): number {\n  if (n === 0) throw new Error("deep");\n  return ${name}(n - 1) + 1;\n}\nexport default { async message() { ${name}(20); } };\n`,
  }, pool);
  try {
    const { error } = (await rig.message("hi")).outcome;
    const [first, ...frames] = error!.split("\n");
    assert.equal(first, "Error: deep");
    assert.ok(frames.length >= 2 && frames.join("\n").length <= 4000, `${frames.length} frames, ${frames.join("\n").length} characters`);
    for (const frame of frames) assert.match(frame, new RegExp(`^ {4}at ${name} \\(bot\\.ts:[23]\\)$`));
  } finally { rig.close(); }
});

test("text cut short ends in \"…\": one stack line past 4,000 characters, and a line the bot wrote itself, so no half place is mapped", { skip, timeout: 60_000 }, async () => {
  const name = `long${"x".repeat(5000)}`;
  // The bot's own text, sized so the cut falls in a place's column: "(bot.js:3:1234567)" would be cut to "(bot.js:3:123".
  const prefix = 4000 - "\n    at f (bot.js:3:".length - 3;
  const rig = await TemplateRig.start({
    "bot.ts": `function ${name}(): never { throw new Error("long"); }\n` +
      `export default { async message(event: { message: { content: string } }) {\n` +
      `  if (event.message.content === "raw") { (globalThis as unknown as { text(value: string): void }).text("y".repeat(${prefix}) + "\\n    at f (bot.js:3:1234567)"); return; }\n` +
      `  ${name}();\n} };\n`,
  }, pool);
  try {
    const { error } = (await rig.message("long")).outcome;
    const [first, stack] = error!.split("\n");
    assert.equal(first, "Error: long");
    assert.equal(stack!.length, 4000);
    assert.ok(stack!.startsWith(`    at ${name.slice(0, 100)}`) && stack!.endsWith("…"), "the one line, cut with an ellipsis");
    const raw = await rig.message("raw");
    assert.equal(raw.outcome.ok, true, raw.outcome.error);
    const line = raw.logs.find(entry => entry.startsWith("info: yyy"));
    assert.ok(line, raw.logs.join("\n"));
    assert.ok(line.endsWith("(bot.js:3:123…"), `kept as written, cut, never read as a place: ${line.slice(-40)}`);
    assert.equal(line.length, "info: ".length + 4001);
  } finally { rig.close(); }
});

test("the map never reaches bot code: not in what v8-exec is sent, nor anywhere the bot can look", { skip, timeout: 60_000 }, async () => {
  const sent: string[] = [];
  // Every message to the sandbox (the code, tool answers): what bot code could ever see.
  const watched: CodeExecutor = {
    open() {
      const guest = pool.open();
      return {
        get dispatched() { return guest.dispatched; },
        send(message) { sent.push(JSON.stringify(message)); guest.send(message); },
        listen: (onMessage, onClose) => guest.listen(onMessage, onClose),
        end: () => guest.end(),
      };
    },
  };
  const rig = await TemplateRig.start({
    "bot.ts": `
      // The words a map has, put together here so the bot's own text never holds them.
      const NEEDLES = [["map", "pings"].join(""), ["source", "Map"].join(""), ["sources", "Content"].join("")];
      export default {
        async message(event: unknown, ctx: { files: { read(file: unknown): Promise<unknown> } }) {
          const found: string[] = [];
          const seen = new Set<unknown>();
          const check = (text: string, where: string) => { for (const needle of NEEDLES) if (text.includes(needle)) found.push(where); };
          const look = (value: unknown, depth: number, where: string) => {
            if (typeof value === "string") return check(value, where);
            if (typeof value === "function") { try { check(Function.prototype.toString.call(value), where); } catch {} }
            if (!value || (typeof value !== "object" && typeof value !== "function") || seen.has(value) || depth > 5) return;
            seen.add(value);
            for (const key of Reflect.ownKeys(value)) {
              check(String(key), where);
              let inner: unknown;
              try { inner = (value as Record<PropertyKey, unknown>)[key]; } catch { continue; }
              look(inner, depth + 1, where + "." + String(key));
            }
          };
          look(globalThis, 0, "globalThis");
          look(ctx, 0, "ctx");
          look(event, 0, "event");
          // The whole script, through its callers where they can be reached.
          try { look((function outer(): unknown { return (outer as unknown as { caller: unknown }).caller; })(), 0, "caller"); } catch {}
          const files: string[] = [];
          for (const file of ["bot.js.map", { handle: "bot.js.map" }]) {
            try { files.push(String(await ctx.files.read(file))); } catch { files.push("refused"); }
          }
          console.log(JSON.stringify({ found, files }));
        },
      };
    `,
  }, watched as unknown as V8Exec);
  try {
    const map = rig.version.sourceMap!;
    const mappings = (JSON.parse(map) as { mappings: string }).mappings;
    assert.ok(mappings.length > 40);
    const run = await rig.message("hi");
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(JSON.parse(run.logs.at(-1)!.replace(/^info: /, "")), { found: [], files: ["refused", "refused"] });
    assert.ok(sent.length > 0 && sent.some(text => text.includes("__bot")), "the code went through the watched executor");
    for (const text of sent) {
      assert.ok(!text.includes(mappings.slice(0, 40)) && !text.includes(mappings.slice(-40)), "no part of the map's mappings");
      assert.ok(!text.includes("sourceMappingURL"), "and the script doesn't point at one");
    }
  } finally { rig.close(); }
});
