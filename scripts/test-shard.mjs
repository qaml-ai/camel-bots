#!/usr/bin/env node
// Which test files a CI shard runs, by measured time (package.json "test", TEST_SHARD=i/n).
//
//   node scripts/test-shard.mjs            every tests/*.test.ts
//   node scripts/test-shard.mjs 3/16       shard 3's files: the longest file goes to the least loaded shard, and so on
//   node scripts/test-shard.mjs --update timings/*.json    rewrite tests/timings.json from the reporter's files
//
// tests/timings.json holds each file's last measured wall time in ms (scripts/test-timings-reporter.mjs writes one
// per shard in CI; `gh run download <run id> -p 'test-timings-*' -D timings` fetches them). A file not in it (new,
// or renamed) counts as the median, so the pack stays close until the next update. Shard 1 also typechecks the
// repository and verifies the workerd bundle (.github/actions/ci-test), which the pack charges it for up front.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const TIMINGS = new URL("../tests/timings.json", import.meta.url);
const SHARD_1_EXTRA_MS = 75_000;

const files = readdirSync(new URL("../tests/", import.meta.url))
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => `tests/${name}`);

const [arg, ...rest] = process.argv.slice(2);
if (arg === "--update") {
  // Measured files replace their entries; the rest keep their last time (a cancelled shard reports only what ran).
  const merged = JSON.parse(readFileSync(TIMINGS, "utf8"));
  for (const path of rest) {
    const text = readFileSync(path, "utf8").trim();
    if (text) Object.assign(merged, JSON.parse(text));
  }
  const kept = Object.fromEntries(files.filter((f) => f in merged).map((f) => [f, Math.round(merged[f])]));
  writeFileSync(TIMINGS, JSON.stringify(kept, null, 1) + "\n");
  console.error(`tests/timings.json: ${Object.keys(kept).length} of ${files.length} files timed`);
} else if (arg === undefined) {
  console.log(files.join("\n"));
} else {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(arg);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`TEST_SHARD must be i/n with 1 <= i <= n, got ${arg}`);
  const [index, count] = [Number(match[1]), Number(match[2])];
  const timings = JSON.parse(readFileSync(TIMINGS, "utf8"));
  const known = files.map((f) => timings[f]).filter((ms) => typeof ms === "number").sort((a, b) => a - b);
  const median = known.length ? known[Math.floor(known.length / 2)] : 1;
  const weight = (f) => (typeof timings[f] === "number" ? timings[f] : median);
  // Longest processing time first: each file joins the shard with the least work so far.
  const loads = Array.from({ length: count }, (_, i) => (i === 0 ? SHARD_1_EXTRA_MS : 0));
  const shards = loads.map(() => []);
  for (const f of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    let least = 0;
    for (let i = 1; i < count; i++) if (loads[i] < loads[least]) least = i;
    loads[least] += weight(f);
    shards[least].push(f);
  }
  if (process.env.TEST_SHARD_DEBUG) console.error(loads.map((ms, i) => `shard ${i + 1}: ${shards[i].length} files, ${Math.round(ms / 1000)} s`).join("\n"));
  console.log(shards[index - 1].sort().join("\n"));
}
