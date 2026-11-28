// On Workers, check, save and preview calls failed with Postgres connection timeouts and codemode timeouts while a large
// bot was built: bundling and typechecking it held the isolate's only thread for seconds, so no handshake or timer of any
// request on it could run. The old Node deployment bundled and typechecked bots in child processes, leaving it free.
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { bundlePure, codeOf, WorkerBuilds } from "../src/runtime/cf-build.ts";
import { checkTypesPure } from "../src/runtime/cf-typecheck.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";

/** A bot of seven template modules: about 2 MB of TypeScript in 128 files, as large as people's bots get. */
async function largeBotSources() {
  const { files, problems } = await assembleTemplate(["moderation", "tickets", "welcome", "giveaways", "announce", "leveling", "logs"]);
  assert.deepEqual(problems, []);
  return codeOf(files);
}

async function assertYields<T>(label: string, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let lastTick = start;
  let longestGap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - lastTick);
    lastTick = now;
  }, 10);
  try {
    const result = await run();
    const end = performance.now();
    longestGap = Math.max(longestGap, end - lastTick);
    const duration = end - start;
    assert.ok(longestGap < duration / 4, `${label} held the thread for ${longestGap.toFixed(0)} ms of ${duration.toFixed(0)} ms`);
    return result;
  } finally {
    clearInterval(timer);
  }
}

test("WorkerBuilds bundles and typechecks a large bot without holding the thread", { timeout: 120_000 }, async () => {
  const sources = await largeBotSources();
  const builds = new WorkerBuilds();
  const bundle = await assertYields("bundleMapped", () => builds.bundleMapped(sources, "bot.ts"));
  const problems = await assertYields("typecheck", () => builds.typecheck(sources));
  assert.deepEqual(problems, []);
  assert.deepEqual(bundle, bundlePure(sources, "bot.ts", true));
  assert.deepEqual(problems, checkTypesPure(sources));
});

const connectionString = process.env.TEST_DATABASE_URL;
test("a database connection made while a large bot typechecks still connects", {
  timeout: 120_000,
  skip: connectionString ? false : "TEST_DATABASE_URL is not set",
}, async () => {
  const sources = await largeBotSources();
  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 1_000 });
  try {
    const query = pool.query("select 1 as one");
    const check = new WorkerBuilds().typecheck(sources);
    const [result] = await Promise.all([query, check]);
    assert.equal(result.rows[0].one, 1);
  } finally {
    await pool.end();
  }
});

test("builds take turns, and one whose request went away holds up the next for seconds, not for ever", { timeout: 60_000 }, async () => {
  const builds = new WorkerBuilds();
  const bot = (n: number) => ({ "bot.ts": `const n: number = ${n};\nexport default { async message() { return n; } };\n` });
  const [first, second, broken] = await Promise.all([
    builds.typecheck(bot(1)),
    builds.bundle(bot(2), "bot.ts"),
    builds.typecheck({ "bot.ts": "const n: number = \"x\";\nexport default {};\n" }),
  ]);
  assert.deepEqual(first, []);
  assert.match(second, /__bot/);
  assert.equal(broken.length, 1);

  // A request cancelled mid-build never runs its build's next step (on Workers its timers stop with it).
  (builds as unknown as { running: { steps: number } | null }).running = { steps: 0 };
  const started = performance.now();
  assert.deepEqual(await builds.typecheck(bot(3)), []);
  const waited = performance.now() - started;
  assert.ok(waited >= 4_000 && waited < 20_000, `waited ${waited.toFixed(0)} ms`);
});
