// Operator-only local benchmark: synthetic source, restricted native workerd,
// simulated hosting. No provider, secrets, live Discord or cloud calls.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const repo = resolve(process.argv[2] || "."),
  output = process.argv[3];
const load = (name: string) => import(pathToFileURL(join(repo, name)).href);
const [
  { compileFiles },
  { starter },
  { Store },
  { Builder },
  { BotService },
  { HostingProvider },
  { LocalSourceRuntime },
  { SourceWorkspace },
  { LocalObjectStore },
] = await Promise.all([
  load("server/engine.ts"),
  load("server/domain.ts"),
  load("server/store.ts"),
  load("server/builder.ts"),
  load("server/service.ts"),
  load("server/hosting.ts"),
  load("server/source-local.ts"),
  load("server/source-workspace.ts"),
  load("server/file-pipeline/store.mjs"),
]);
const files = starter(
  "Synthetic speed measurement",
  "Benchmark hello {author}: {count}",
);
const measure = async (fn: () => Promise<unknown>) => {
  const start = performance.now();
  await fn();
  return performance.now() - start;
};
const samples = async (fn: () => Promise<unknown>) => {
  const rows = [];
  for (let i = 0; i < 9; i++) rows.push(await measure(fn));
  return rows;
};
const cold = await samples(() => compileFiles(files, { reuse: false }));
await compileFiles(files);
const repeated = await samples(() => compileFiles(files));
const root = mkdtempSync(join(tmpdir(), "publish-speed-")),
  store = new Store(join(root, "control.sqlite")),
  source = new SourceWorkspace(
    store,
    new LocalObjectStore(join(root, "objects")),
    new LocalSourceRuntime(store),
  ),
  bot = store.create("synthetic-owner", "Synthetic speed measurement"),
  hosting = new HostingProvider("mock");
let activations = 0;
const deploy = hosting.deploy.bind(hosting);
hosting.deploy = async (...args: any[]) => {
  activations++;
  return deploy(...args);
};
const service = new BotService(
  store,
  new Builder(store, "fixture", undefined, source),
  hosting,
  source,
);
const stages: Record<string, number[]> = {};
for (const name of ["capture", "resolve"] as const) {
  const original = source[name].bind(source);
  source[name] = async (...args: any[]) => {
    const start = performance.now();
    try {
      return await original(...args);
    } finally {
      (stages[name] ??= []).push(performance.now() - start);
    }
  };
}
try {
  const migrate = await measure(() => source.migrate(bot)),
    nativeTests = await measure(() => service.test(bot)),
    firstPublish = await measure(() => service.publish(bot)),
    repeatPublish = await measure(() => service.publish(bot));
  const median = (values: number[]) =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const result = {
    atUTC: new Date().toISOString(),
    scope:
      "local synthetic source and simulated hosting; native workerd checks; not production gVisor/provider latency",
    coldCompileMs: median(cold),
    repeatedCompileMs: median(repeated),
    coldCompileSamplesMs: cold,
    repeatedCompileSamplesMs: repeated,
    sourceMigrationMs: migrate,
    nativeContractTestsMs: nativeTests,
    firstPublishMs: firstPublish,
    repeatedPublishMs: repeatPublish,
    platformActivationCalls: activations,
    sourceStagesMs: stages,
    paidInference: 0,
    liveDiscordPosts: 0,
  };
  if (output) writeFileSync(output, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
