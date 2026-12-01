import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assignShard, discoverTestFiles, loadWeights, parseShard } from "../scripts/test-runner.ts";
import { isLocalDatabaseUrl } from "./pg-template.ts";

describe("CI duration-balanced LPT test runner & local template guard", () => {
  it("parseShard parses valid shard specs and rejects invalid ones", () => {
    assert.deepEqual(parseShard("1/16"), { index: 1, total: 16 });
    assert.deepEqual(parseShard("16/16"), { index: 16, total: 16 });
    assert.deepEqual(parseShard("1/24"), { index: 1, total: 24 });
    assert.deepEqual(parseShard("24/24"), { index: 24, total: 24 });
    for (const bad of ["", "0/16", "17/16", "25/24", "1/0", "abc", "1", "1/2/3"]) {
      assert.throws(() => parseShard(bad), /Invalid TEST_SHARD/);
    }
  });

  it("assignShard partitions all real test files cleanly across 16 and 24 shards and runs slowest files first", () => {
    const allFiles = discoverTestFiles();
    const weights = loadWeights();
    assert.ok(allFiles.length > 500, `expected >500 test files, got ${allFiles.length}`);

    for (const total of [16, 24]) {
      const seen = new Set<string>();
      const heaviestPerShard: Array<{ shard: number; first: string; weight: number }> = [];
      for (let i = 1; i <= total; i++) {
        const slice = assignShard(allFiles, { index: i, total }, weights);
        assert.ok(slice.length > 0, `shard ${i}/${total} must be non-empty`);
        for (const file of slice) {
          assert.equal(seen.has(file), false, `duplicate file ${file} across ${total} shards`);
          seen.add(file);
        }
        const w = (f: string) => weights[f.replace(/^tests\//, "")] ?? 0;
        heaviestPerShard.push({ shard: i, first: slice[0]!, weight: w(slice[0]!) });
        // Known-weighted files within each shard are ordered non-increasingly so slowest files start first.
        for (let j = 1; j < slice.length; j++) {
          const prev = w(slice[j - 1]!);
          const curr = w(slice[j]!);
          if (prev > 0 && curr > 0) {
            assert.ok(prev >= curr, `shard ${i}/${total} not ordered longest-first: ${slice[j - 1]} (${prev}) < ${slice[j]} (${curr})`);
          }
        }
      }

      assert.equal(seen.size, allFiles.length, `union of all ${total} shards must match exact test file count`);
      for (const file of allFiles) {
        assert.equal(seen.has(file), true, `missing file ${file} from ${total} shards`);
      }

      // Check that weighted top files are distributed across distinct shards rather than stacked in one shard.
      const weightedTop = Object.entries(weights)
        .sort((a, b) => b[1] - a[1])
        .slice(0, total)
        .map(([name]) => `tests/${name}`);
      if (weightedTop.length >= 4) {
        const shardsContainingTop = new Set<number>();
        for (let i = 1; i <= total; i++) {
          const slice = new Set(assignShard(allFiles, { index: i, total }, weights));
          for (const top of weightedTop.slice(0, Math.min(8, weightedTop.length))) {
            if (slice.has(top)) shardsContainingTop.add(i);
          }
        }
        assert.ok(shardsContainingTop.size >= Math.min(8, weightedTop.length), `heaviest test files should land on distinct shards (${total})`);
      }
      void heaviestPerShard;
    }
  });

  it("isLocalDatabaseUrl accepts loopback hosts only and rejects remote databases", () => {
    assert.equal(isLocalDatabaseUrl("postgres://postgres:test@127.0.0.1:55432/postgres"), true);
    assert.equal(isLocalDatabaseUrl("postgresql://user:pass@localhost:5432/postgres"), true);
    assert.equal(isLocalDatabaseUrl("postgres://postgres:test@[::1]:5432/postgres"), true);
    assert.equal(isLocalDatabaseUrl("postgres://user:pass@aws-us-west-2-3.pg.psdb.cloud:5432/postgres"), false);
    assert.equal(isLocalDatabaseUrl("postgres://user:pass@10.0.0.5:5432/postgres"), false);
    assert.equal(isLocalDatabaseUrl("not a url"), false);
  });
});
