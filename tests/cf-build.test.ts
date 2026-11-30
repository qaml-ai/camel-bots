// Tests for pure-JS / Cloudflare Workers–compatible bot bundling & typechecking:
// src/runtime/cf-typecheck.ts, src/runtime/cf-build.ts, and src/runtime/generated-ts-libs.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BUNDLE_LIMITS,
  BundleError,
  WorkerBuilds,
  codeOf,
} from "../src/runtime/cf-build.ts";
import {
  checkTypesPure,
  libNameOf,
  normalizePosix,
  resetTypecheckCache,
} from "../src/runtime/cf-typecheck.ts";
import { BOT_SDK_DTS, TS_LIB_FILES } from "../src/runtime/generated-ts-libs.ts";
import { BundleMap, mapStack } from "../src/runtime/source-map.ts";

/** Execute a bundled bot script exactly as `src/runtime/prelude.js` does. */
function runBundle(script: string): Record<string, unknown> {
  const logs: unknown[][] = [];
  const fakeConsole = {
    log: (...args: unknown[]) => logs.push(args),
    warn: (...args: unknown[]) => logs.push(args),
    error: (...args: unknown[]) => logs.push(args),
  };
  return new Function("console", `${script}\nreturn __bot;\n//# sourceURL=bot.js`)(fakeConsole) as Record<
    string,
    unknown
  >;
}

test("generated-ts-libs contains bot-sdk.d.ts and ES2023 libs only (no DOM, no Node)", () => {
  assert.ok(BOT_SDK_DTS.includes('declare module "camel-bots"'));
  assert.ok(Object.hasOwn(TS_LIB_FILES, "lib.es2023.d.ts"));
  assert.ok(Object.hasOwn(TS_LIB_FILES, "lib.es5.d.ts"));
  assert.equal(Object.hasOwn(TS_LIB_FILES, "lib.dom.d.ts"), false);
  assert.equal(Object.hasOwn(TS_LIB_FILES, "lib.es2023.full.d.ts"), false);
  assert.equal(libNameOf("/lib/lib.es2023.d.ts"), "lib.es2023.d.ts");
  assert.equal(libNameOf("/lib/./x/../lib.es5.d.ts"), "lib.es5.d.ts");
  assert.equal(libNameOf("/lib/lib.dom.d.ts"), undefined);
  assert.equal(libNameOf("/lib/../package.json"), undefined);
  assert.equal(normalizePosix("/bot/../../etc/passwd"), "/etc/passwd");
});

// The Worker has no filesystem: its typecheck and SDK_STAMP read these copies, so a change to bot-sdk.d.ts that isn't
// regenerated never reaches production builders, and Deploy doesn't regenerate it.
test("generated-ts-libs matches bot-sdk.d.ts and TypeScript's libs (run node scripts/generate-ts-libs-bundle.mjs)", () => {
  const regenerate = "src/runtime/generated-ts-libs.ts is stale: run node scripts/generate-ts-libs-bundle.mjs and commit it";
  assert.ok(BOT_SDK_DTS === readFileSync(new URL("../src/runtime/bot-sdk.d.ts", import.meta.url), "utf8"), regenerate);
  const libs = new URL("../node_modules/typescript/lib/", import.meta.url);
  // The libs lib.es2023.d.ts references, transitively, as the generator collects them.
  const wanted = new Set<string>(), queue = ["lib.es2023.d.ts"];
  for (let name; (name = queue.shift());) {
    if (wanted.has(name)) continue;
    wanted.add(name);
    const text = readFileSync(new URL(name, libs), "utf8");
    assert.ok(TS_LIB_FILES[name] === text, `${name}: ${regenerate}`);
    for (const [, kind, target] of text.matchAll(/\/\/\/\s*<reference\s+(lib|path)=["']([^"']+)["']\s*\/>/g)) {
      queue.push(kind === "lib" ? `lib.${target!.toLowerCase()}.d.ts` : target!);
    }
  }
  assert.deepEqual(Object.keys(TS_LIB_FILES).sort(), [...wanted].sort(), regenerate);
});

test("cf-typecheck.ts and cf-build.ts have zero node:* / esbuild / createRequire imports", () => {
  for (const rel of ["src/runtime/cf-typecheck.ts", "src/runtime/cf-build.ts", "src/runtime/generated-ts-libs.ts"]) {
    const src = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    assert.doesNotMatch(codeOnly, /from\s+["']node:/, `${rel} must not import node:*`);
    assert.doesNotMatch(codeOnly, /from\s+["']esbuild["']/, `${rel} must not import esbuild`);
    assert.doesNotMatch(codeOnly, /\bcreateRequire\b/, `${rel} must not use createRequire`);
  }
});

test("single-file TypeScript bot bundles cleanly and runs as __bot", async () => {
  const builds = new WorkerBuilds();
  const sources = {
    "bot.ts": `
      import type { Bot, Manifest, MessageEvent } from "camel-bots";

      interface Reply {
        text: string;
        count: number;
      }

      export const manifest: Manifest = {
        commands: [{ name: "ping", description: "Check liveness" }],
      };

      const bot: Bot = {
        async message(event: MessageEvent) {
          const out: Reply = { text: \`pong:\${event.message.content}\`, count: 1 };
          return out as unknown as void;
        },
      };

      export default bot;
    `,
  };

  assert.deepEqual(await builds.typecheck(sources), []);

  const script = await builds.bundle(sources, "bot.ts");
  const mapped = await builds.bundleMapped(sources, "bot.ts");
  assert.equal(script, mapped.script);
  assert.doesNotMatch(script, /sourceMappingURL/);

  const parsedMap = JSON.parse(mapped.sourceMap) as { version: number; sources: string[] };
  assert.equal(parsedMap.version, 3);
  assert.deepEqual(parsedMap.sources, ["bot.ts"]);

  const exportsObj = runBundle(script);
  assert.deepEqual(exportsObj.manifest, { commands: [{ name: "ping", description: "Check liveness" }] });
  const handler = (exportsObj.default as { message: (e: unknown) => Promise<unknown> }).message;
  assert.equal(typeof handler, "function");
  const res = await handler({ message: { content: "hello" } });
  assert.deepEqual(res, { text: "pong:hello", count: 1 });
});

test("multi-file bot with relative imports, .json, directory index, .mts/.mjs, re-exports, and circular imports", async () => {
  const builds = new WorkerBuilds();
  const sources: Record<string, string> = {
    "bot.ts": `
      import type { Bot } from "camel-bots";
      import { add } from "./lib/math.ts";
      import greet from "./lib/greet";
      import config from "./data/config.json";
      import { fromIndex } from "./lib/dir";
      import { mtsValue } from "./lib/mod.mts";
      import { mjsValue } from "./lib/legacy.mjs";
      import { pingCycle } from "./lib/cycleA.ts";
      export { tag } from "./lib/meta.ts";
      export * from "./lib/extra.ts";

      export const manifest = { messages: true };
      const bot: Bot = {
        async message() {
          return {
            sum: add(20, 22),
            greeting: greet(config.prefix),
            version: config.version,
            fromIndex,
            mtsValue,
            mjsValue,
            cycle: pingCycle(3),
          } as unknown as void;
        },
      };
      export default bot;
    `,
    "lib/math.ts": `export function add(a: number, b: number): number { return a + b; }\n`,
    "lib/greet.ts": `export default function greet(prefix: string): string { return \`\${prefix} world\`; }\n`,
    "data/config.json": `{"prefix": "hi", "version": 7}\n`,
    "lib/dir/index.ts": `export const fromIndex = "indexed";\n`,
    "lib/mod.mts": `export const mtsValue: string = "from-mts";\n`,
    "lib/legacy.mjs": `export const mjsValue = "from-mjs";\n`,
    "lib/meta.ts": `export const tag = "v1";\n`,
    "lib/extra.ts": `export const starExport = 99;\n`,
    "lib/cycleA.ts": `
      import { pongCycle } from "./cycleB.ts";
      export function pingCycle(n: number): number {
        return n <= 0 ? 0 : 1 + pongCycle(n - 1);
      }
    `,
    "lib/cycleB.ts": `
      import { pingCycle } from "./cycleA.ts";
      export function pongCycle(n: number): number {
        return n <= 0 ? 0 : 1 + pingCycle(n - 1);
      }
    `,
    "unused.ts": `export const neverBundled = "nope";\n`,
    "notes.md": `# Docs\n`,
    "ui/page.tsx": `export default function Page() { return null; }\n`,
  };

  assert.equal(Object.hasOwn(codeOf(sources), "notes.md"), false);
  assert.equal(Object.hasOwn(codeOf(sources), "ui/page.tsx"), false);
  assert.equal(Object.hasOwn(codeOf(sources), "bot.ts"), true);

  const { script, sourceMap } = await builds.bundleMapped(codeOf(sources), "bot.ts");
  assert.ok(!script.includes("neverBundled"), "unused files are not included in the bundle");

  const parsedMap = JSON.parse(sourceMap) as { version: number; sources: string[] };
  assert.equal(parsedMap.version, 3);
  assert.ok(parsedMap.sources.includes("bot.ts"));
  assert.ok(parsedMap.sources.includes("lib/math.ts"));
  assert.ok(parsedMap.sources.includes("data/config.json"));

  const mod = runBundle(script);
  assert.equal(mod.tag, "v1");
  assert.equal(mod.starExport, 99);
  assert.deepEqual(mod.manifest, { messages: true });
  const result = await (mod.default as { message: () => Promise<unknown> }).message();
  assert.deepEqual(result, {
    sum: 42,
    greeting: "hi world",
    version: 7,
    fromIndex: "indexed",
    mtsValue: "from-mts",
    mjsValue: "from-mjs",
    cycle: 3,
  });
});

test("bundleMapped generates a valid V3 source map that maps runtime errors back to bot file and line", async () => {
  const builds = new WorkerBuilds();
  const sources = {
    "bot.ts": [
      `import { roll } from "./lib/dice.ts";`,
      `export default {`,
      `  run(sides: number) {`,
      `    return roll(sides);`,
      `  },`,
      `};`,
    ].join("\n"),
    "lib/dice.ts": [
      `export function roll(sides: number): number {`,
      `  if (!(sides >= 1)) throw new RangeError("sides must be at least 1");`,
      `  return sides;`,
      `}`,
    ].join("\n"),
  };

  const { script, sourceMap } = await builds.bundleMapped(sources, "bot.ts");
  const parsed = BundleMap.parse(sourceMap);
  assert.ok(parsed, "BundleMap.parse accepts our V3 source map");

  const mod = runBundle(script);
  let caught: Error | undefined;
  try {
    (mod.default as { run: (n: number) => number }).run(0);
  } catch (err) {
    caught = err as Error;
  }
  assert.ok(caught instanceof RangeError);
  assert.ok(typeof caught.stack === "string" && caught.stack.includes("bot.js:"));

  const mapped = mapStack(caught.stack, { script, sourceMap });
  assert.match(mapped, /at roll \(lib\/dice\.ts:2\)/);
  assert.doesNotMatch(mapped, /at roll \(bot\.js:/);
});

test("rejects bare external imports, missing files, missing entry, syntax errors, and bad JSON", async () => {
  const builds = new WorkerBuilds();

  await assert.rejects(
    builds.bundle({ "bot.ts": `import fs from "fs";\nexport default {};\n` }, "bot.ts"),
    (err: unknown) =>
      err instanceof BundleError &&
      err.message.includes(`Cannot import "fs": a bot imports only its own files`) &&
      err.problems[0]?.file === "bot.ts" &&
      err.problems[0]?.line === 1,
  );

  await assert.rejects(
    builds.bundle({ "bot.ts": `import "node:child_process";\nexport default {};\n` }, "bot.ts"),
    (err: unknown) =>
      err instanceof BundleError &&
      err.message.includes(`Cannot import "node:child_process": a bot imports only its own files`),
  );

  await assert.rejects(
    builds.bundle({ "bot.ts": `export { readFile } from "fs";\n` }, "bot.ts"),
    /Cannot import "fs": a bot imports only its own files/,
  );

  await assert.rejects(
    builds.bundle({ "bot.ts": `export default { async message() { return await import("fs"); } };\n` }, "bot.ts"),
    /Cannot import "fs": a bot imports only its own files/,
  );

  // Runtime value use of "camel-bots" must be rejected, while type-only import is allowed.
  await assert.rejects(
    builds.bundle({ "bot.ts": `import { Bot } from "camel-bots";\nconsole.log(Bot);\nexport default {};\n` }, "bot.ts"),
    /Cannot import "camel-bots": a bot imports only its own files/,
  );
  const typeOnlyOk = await builds.bundle(
    { "bot.ts": `import { Bot } from "camel-bots";\nconst b: Bot = {};\nexport default b;\n` },
    "bot.ts",
  );
  assert.ok(typeOnlyOk.includes("__bot"));

  await assert.rejects(
    builds.bundle({ "bot.ts": `import "./missing";\nexport default {};\n` }, "bot.ts"),
    /Cannot find "\.\/missing" among the bot's files/,
  );

  await assert.rejects(builds.bundle({ "lib.ts": "" }, "bot.ts"), /No entry/);

  await assert.rejects(
    builds.bundle({ "bot.ts": `export default { message() {` }, "bot.ts"),
    (err: unknown) =>
      err instanceof BundleError &&
      err.message.startsWith("The bot does not build") &&
      err.problems[0]?.file === "bot.ts" &&
      err.problems[0]?.line === 1,
  );

  await assert.rejects(
    builds.bundle({ "bot.ts": `import cfg from "./bad.json";\nexport default { cfg };\n`, "bad.json": `{invalid` }, "bot.ts"),
    (err: unknown) =>
      err instanceof BundleError &&
      err.message.startsWith("The bot does not build") &&
      err.problems[0]?.file === "bad.json",
  );
});

test("enforces BUNDLE_LIMITS (files count and totalBytes) in both bundle and typecheck", async () => {
  const builds = new WorkerBuilds();

  // Over file count limit (201 files)
  const tooMany: Record<string, string> = { "bot.ts": "export default {};" };
  for (let i = 0; i < BUNDLE_LIMITS.files; i++) {
    tooMany[`f${i}.ts`] = `export const x = ${i};`;
  }
  await assert.rejects(
    builds.bundle(tooMany, "bot.ts"),
    (err: unknown) => err instanceof BundleError && err.message.includes(`A bot has at most ${BUNDLE_LIMITS.files} files`),
  );
  await assert.rejects(
    builds.typecheck(tooMany),
    (err: unknown) => err instanceof BundleError && err.message.includes(`A bot has at most ${BUNDLE_LIMITS.files} files`),
  );

  // Over totalBytes limit (2.5 MiB)
  const chunk = "//".padEnd(512 * 1024, "x");
  const tooBig: Record<string, string> = { "bot.ts": "export default {};" };
  const count = Math.ceil(BUNDLE_LIMITS.totalBytes / chunk.length) + 1;
  for (let i = 0; i < count; i++) tooBig[`big${i}.ts`] = chunk;
  await assert.rejects(
    builds.bundle(tooBig, "bot.ts"),
    new RegExp(`A bot's files add up to at most ${BUNDLE_LIMITS.totalBytes} bytes`),
  );
  await assert.rejects(
    builds.typecheck(tooBig),
    new RegExp(`A bot's files add up to at most ${BUNDLE_LIMITS.totalBytes} bytes`),
  );
});

test("checkTypesPure validates camel-bots SDK types, ES2023 libs, strict errors, no DOM/Node, and incremental edits", async () => {
  resetTypecheckCache();

  // 1. Valid bot using camel-bots SDK + ES2023 built-ins.
  const validBot = {
    "bot.ts": `
      import type { Bot, Manifest, MessageEvent, Ctx } from "camel-bots";
      export const manifest: Manifest = { messages: true };
      const bot: Bot = {
        async message(event: MessageEvent, ctx: Ctx) {
          const items = [1, 2, 3];
          const last = items.findLast(x => x > 1);
          if (Object.hasOwn(event.message, "content") && last !== undefined) {
            await ctx.reply(\`hi \${event.user.name}: \${last}\`);
          }
        },
      };
      export default bot;
    `,
  };
  assert.deepEqual(checkTypesPure(validBot), []);

  // 2. Real type error + no DOM (`document`) + no Node (`process`).
  const badBot = {
    "bot.ts": [
      `import type { Bot } from "camel-bots";`,
      `export const bad: number = "not a number";`,
      `export const dom = document.title;`,
      `export const env = process.env;`,
      `const bot: Bot = { async message(ev) { const n: number = ev.message.content; void n; } };`,
      `export default bot;`,
    ].join("\n"),
  };
  const problems = checkTypesPure(badBot);
  assert.ok(problems.length >= 4, `expected >=4 problems, got ${JSON.stringify(problems)}`);
  assert.ok(problems.some(p => p.file === "bot.ts" && p.line === 2 && /not assignable to type 'number'/.test(p.message)));
  assert.ok(problems.some(p => p.file === "bot.ts" && p.line === 3 && /Cannot find name 'document'/.test(p.message)));
  assert.ok(problems.some(p => p.file === "bot.ts" && p.line === 4 && /Cannot find name 'process'/.test(p.message)));
  assert.ok(problems.some(p => p.file === "bot.ts" && p.line === 5 && /not assignable to type 'number'/.test(p.message)));

  // 3. Path traversal / lib.dom.d.ts references reach nothing.
  const escapeBot = {
    "bot.ts": [
      `/// <reference path="../../../../etc/passwd" />`,
      `/// <reference path="/lib/lib.dom.d.ts" />`,
      `export const title = document.title;`,
      `export default {};`,
    ].join("\n"),
  };
  const escapeProblems = checkTypesPure(escapeBot);
  assert.ok(escapeProblems.some(p => p.line === 3 && /Cannot find name 'document'/.test(p.message)));

  // 4. Incremental cross-file invalidation + WorkerBuilds caching.
  const builds = new WorkerBuilds();
  const botA = {
    "lib/math.ts": `export function add(a: number, b: number): number { return a + b; }\n`,
    "bot.ts": `import { add } from "./lib/math.ts";\nexport const sum: number = add(1, 2);\nexport default {};\n`,
  };
  assert.deepEqual(await builds.typecheck(botA), []);

  const botABroken = {
    ...botA,
    "lib/math.ts": `export function add(a: number, b: number): string { return \`\${a}\${b}\`; }\n`,
  };
  const broken = await builds.typecheck(botABroken);
  assert.equal(broken.length, 1);
  assert.equal(broken[0]?.file, "bot.ts");
  assert.equal(broken[0]?.line, 2);

  // Back to fixed botA (and cache hit).
  assert.deepEqual(await builds.typecheck(botA), []);

  // 5. Distinct multi-bot checks stay isolated and do not retain bot programs/ASTs across calls.
  for (let i = 0; i < 6; i++) {
    const clean = checkTypesPure({
      [`lib/m${i}.ts`]: `export const v${i}: number = ${i};\n`,
      "bot.ts": `import { v${i} } from "./lib/m${i}.ts";\nexport const out: number = v${i};\nexport default {};\n`,
    });
    assert.deepEqual(clean, []);
  }
  const errAfterMany = checkTypesPure({
    "bot.ts": `export const oops: number = "still catches errors";\nexport default {};\n`,
  });
  assert.equal(errAfterMany.length, 1);
  assert.equal(errAfterMany[0]?.file, "bot.ts");
  assert.equal(errAfterMany[0]?.line, 1);

  await builds.close();
});

test("WorkerBuilds supports optional esbuildWasm hook when provided", async () => {
  let called = false;
  const mockEsbuildWasm = {
    async build(options: Record<string, unknown>) {
      called = true;
      assert.equal(options.globalName, "__bot");
      assert.equal(options.format, "iife");
      return {
        outputFiles: [
          { path: "bot.js", text: `var __bot={default:{ok:true}};` },
          {
            path: "bot.js.map",
            text: JSON.stringify({ version: 3, sources: ["bot:/bot.ts"], names: [], mappings: "AAAA" }),
          },
        ],
      };
    },
  };

  const builds = new WorkerBuilds({ esbuildWasm: mockEsbuildWasm });
  const { script, sourceMap } = await builds.bundleMapped({ "bot.ts": "export default { ok: true };" }, "bot.ts");
  assert.equal(called, true);
  assert.deepEqual((runBundle(script).default as { ok: boolean }).ok, true);
  assert.deepEqual(JSON.parse(sourceMap).sources, ["bot.ts"]);
});
