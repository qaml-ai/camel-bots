// A node:test reporter writing each test file's wall time, in ms, as JSON: { "tests/x.test.ts": 1234, ... }.
// Node reports a file as a nesting-0 test:complete named by its path (import time included), so the reporter
// emits nothing until the run ends and then one object. Use it beside the normal reporter:
//   --test-reporter=tap --test-reporter-destination=stdout \
//   --test-reporter=./scripts/test-timings-reporter.mjs --test-reporter-destination=test-timings.json
// scripts/test-shard.mjs --update merges the files CI uploads into tests/timings.json.
export default async function* timings(source) {
  const byFile = {};
  for await (const event of source) {
    if (event.type !== "test:complete" || event.data.nesting !== 0) continue;
    const { name, details } = event.data;
    if (/^tests\/[^/]+\.test\.ts$/.test(name) && typeof details?.duration_ms === "number") byFile[name] = Math.round(details.duration_ms);
  }
  yield JSON.stringify(byFile, null, 1) + "\n";
}
