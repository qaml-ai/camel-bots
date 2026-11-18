// The giveaways seed's server (tests/templates-giveaways-page-seed.ts, seedServer) lasts only while a rig that uses it
// is open. replay:record records every module's seed in one process, and the seeds after giveaways' need the test
// server's own answers: a channel's view as the test server gives it, and its own channel list.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { TemplateRig, type Run } from "./template-harness.ts";
import { CHANNELS, seedServer } from "./templates-giveaways-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 120_000 };

function answered<T>(run: Run): T {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`);
  return run.outcome.result as T;
}

/** A giveaway in the seed's #giveaways; what the owner's Running shows and asks; a Settings save of #events. */
async function tryServer(rig: TemplateRig) {
  answered(await rig.command("giveaway start", { prize: "Game key", duration: "1d", channel: CHANNELS.giveaways }));
  const read = await rig.pageAs("owner", "data", "giveaways_board", {});
  const { settings: was } = answered<{ settings: Record<string, unknown> }>(await rig.pageAs("owner", "data", "giveaways_admin", {}));
  const saved = await rig.pageAs("owner", "method", "giveaways_settings", { giveaways_channel: CHANNELS.events, was });
  return {
    asked: read.calls.map(call => [call.method, call.args[2]]),
    running: answered<{ running: Array<{ number: number }> }>(read).running.map(row => row.number),
    saved: saved.outcome.ok ? (saved.outcome.result as { done: string }).done : saved.outcome.error,
  };
}

test("the seed's channels are the server's while its rig is open, and the next rig gets the plain test server", options, async () => {
  const seeded = await TemplateRig.start(["giveaways"], pool);
  try {
    seedServer(seeded);
    assert.deepEqual(await tryServer(seeded), {
      asked: [["memberPermissions", CHANNELS.giveaways]], running: [1], saved: "Saved: Giveaway channel.",
    });
  } finally { seeded.close(); }
  const plain = await TemplateRig.start(["giveaways"], pool);
  try {
    // The test server has no #giveaways or #events: the owner's view of #giveaways can't be read (so it isn't shown),
    // and #events isn't one of its channels.
    assert.deepEqual(await tryServer(plain), {
      asked: [["memberPermissions", CHANNELS.giveaways]], running: [],
      saved: "Giveaway channel takes a channel of this server that the bot can see (text or announcement), or none.",
    });
  } finally { plain.close(); }
});
