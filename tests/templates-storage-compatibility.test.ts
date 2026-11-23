import { after, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs, readCatalog } from "../src/templates/assemble.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import { TemplateRig, IDS } from "./template-harness.ts";

const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });

for (const entry of readCatalog()) for (const storage of ["bot", "server"] as const) {
  test(`${entry.id}: migrations, settings and cleanup work with ${storage} storage`, { timeout: 120_000 }, async () => {
    const made = await assembleTemplate([entry.id]);
    const files = { ...made.files, "bot.ts": botTs(made.modules, false, storage) };
    const rig = await TemplateRig.start(files, pool);
    try {
      const check = (run: Awaited<ReturnType<typeof rig.command>>) => {
        assert.equal(run.outcome.ok, true, run.outcome.error);
        assert.deepEqual(run.logs.filter(line => /\[.*\].*(?:failed|error)|migration.*fail/i.test(line)), []);
      };
      // Repeat in two servers: legacy uses one database, so migrations must not run twice.
      for (const guild of [IDS.guildA, IDS.guildB, IDS.guildA]) check(await rig.command("settings", {}, { guild }));
      if (rig.version.manifest.schedules?.some(schedule => schedule.name === "core:sweep")) {
        check(await rig.schedule("core:sweep", null));
        if (storage === "server") {
          for (const guild of [IDS.guildA, IDS.guildB]) {
            const sweep = await rig.alarm("core:server-sweep", guild);
            assert.ok(sweep, "each server keeps its own cleanup alarm");
            check(sweep);
          }
        }
      }
    } finally { rig.close(); }
  });
}
