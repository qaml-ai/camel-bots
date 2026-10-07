import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileFiles, verifyArtifact } from "../server/engine.ts";
import { starter } from "../server/domain.ts";
import { Store } from "../server/store.ts";
import { Builder } from "../server/builder.ts";
import { BotService } from "../server/service.ts";
import { HostingProvider, type Hosting } from "../server/hosting.ts";
test("compiled artifact reuse copies results, invalidates changed source/migrations and still rejects forbidden imports", async () => {
  const files = starter("Synthetic cache", "Cache hello {author}: {count}");
  const cold = await compileFiles(files, { reuse: false }),
    warm = await compileFiles(files);
  assert.deepEqual(warm, cold);
  warm.code = "tampered";
  warm.migrations[0].statements[0] = "DROP TABLE counter";
  assert.deepEqual(await compileFiles(files), cold);
  const changed = {
    ...files,
    "bot.js": files["bot.js"].replace("Cache hello", "Changed hello"),
  };
  assert.notEqual((await compileFiles(changed)).hash, cold.hash);
  await assert.rejects(
    compileFiles({
      ...files,
      "bot.js": "import fs from 'node:fs';export function handle(){return fs}",
    }),
    /Source rejected/,
  );
  await assert.rejects(
    compileFiles({
      ...files,
      "migrations.json": JSON.stringify([
        { version: 1, statements: ["DROP TABLE counter"] },
      ]),
    }),
    /destructive/,
  );
  verifyArtifact(await compileFiles(files));
});
test("publish reuses only the authoritative active tested version; stopped, changed and uncertain releases still take their guarded paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "publish-reuse-")),
    store = new Store(join(root, "control.sqlite")),
    mock = new HostingProvider("mock"),
    bot = store.create("synthetic-owner", "Synthetic current release");
  let deploys = 0,
    probes = 0,
    actual: any = null;
  const hosting: Hosting = {
    mode: "mock",
    deploy: async (b, v) => {
      deploys++;
      actual = await mock.deploy(b, v);
      return actual;
    },
    status: async () => {
      probes++;
      return actual;
    },
    stop: async (b) => {
      actual = await mock.stop(b);
      return actual;
    },
    logs: (b) => mock.logs(b),
  };
  const service = new BotService(store, new Builder(store, "fixture"), hosting);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await service.test(bot);
  await service.publish(bot);
  assert.equal(deploys, 1);
  await service.publish(bot);
  assert.equal(deploys, 1);
  assert.equal(probes, 1);
  assert.equal(bot.versions.length, 1);
  actual = { ...actual, state: "stopped" };
  await service.publish(bot);
  assert.equal(deploys, 2);
  bot.files = {
    ...bot.files,
    "bot.js": bot.files["bot.js"].replace("Hey", "Changed"),
  };
  store.save(bot);
  await assert.rejects(service.publish(bot), /passing tests/);
  assert.equal(deploys, 2);
  await service.test(bot);
  await service.publish(bot);
  assert.equal(deploys, 3);
  assert.equal(bot.versions.length, 2);
});
