// Fix round 3b for Counting's page: a channel listing Discord refuses while the picked channel is checked answers in plain
// words, not a fault.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { ChannelInfo } from "../src/types.ts";
import { IDS, TemplateRig } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
const options = { skip, timeout: 180_000 };
const GUILD = IDS.guildA;

const host = RecordingDiscordHost.prototype;
const realPermissions = host.memberPermissions, realChannels = host.listChannels;
host.memberPermissions = function (guild, user, _channel) { return realPermissions.call(this, guild, user, null); };
host.listChannels = async function (guild) {
  return [IDS.general, IDS.levels].map((id, position) => ({
    id, guild, name: id === IDS.general ? "counting" : "next-counting", type: "text",
    topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [],
  } as ChannelInfo));
};
test.after(() => { host.memberPermissions = realPermissions; host.listChannels = realChannels; pool.close(); });

test("a channel listing Discord refuses is told in plain words, and nothing is saved", options, async () => {
  const rig = await TemplateRig.start(["counting"], pool);
  try {
    const panel = await rig.command("settings");
    assert.equal(panel.outcome.ok, true);
    rig.refusals.set("listChannels", "Discord refused it: 500 internal error");
    const run = await rig.pageAs("owner", "method", "counting_channel", { counting_channel: IDS.levels });
    assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", "Couldn't check that channel. Try again in a minute."]);
    assert.deepEqual(rig.query("select * from counting_channels where guild_id = ?", GUILD), []);
    rig.refusals.clear();
    const fine = await rig.pageAs("owner", "method", "counting_channel", { counting_channel: IDS.levels });
    assert.equal(fine.outcome.ok, true, fine.outcome.error);
  } finally { rig.close(); }
});
