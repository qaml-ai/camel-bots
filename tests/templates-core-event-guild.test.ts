// core.eventGuild (templates/lib/core/module.ts): the server of the event a module's handler runs in, or null, for
// every kind of event, in both storage modes. Alarms are fired as camel fires them: with one database for every server
// (storage "bot") an alarm has no server; with a database per server it is that server's (src/app/dispatcher.ts, the
// schedule host). Run through the real runtime with tests/template-harness.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { BotEvent } from "../src/types.ts";
import { BOT, IDS, TemplateRig, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

/** Says core.eventGuild from each handler; its command queues an item, sets a timer and emits on the bus. */
const WHERE = `import { defineModule } from "../core/index.ts";
const say = (what, core) => console.log("eventGuild " + what + " " + JSON.stringify(core.eventGuild));
export default defineModule({
  id: "where", title: "Where",
  manifest: { commands: [{ name: "go", group: "where", description: "Queue, time and ask" }] },
  on: { "where:ping": async (data, ctx, core) => { say("bus from " + data.from, core); } } as never,
  async message(event, ctx, core) { say("message", core); },
  async command(event, ctx, core) {
    say("command", core);
    const guild = event.guild ?? "";
    await core.queue.add(guild, "item", [{ n: 1 }]);
    await core.timers.set({ guild, kind: "later", key: "k", when: 1 });
    await core.emit("where:ping", { guild, from: "command" });
    await ctx.reply({ content: "ok", ephemeral: true });
  },
  async interaction(event, ctx, core) { say("interaction", core); await ctx.reply({ content: "ok", ephemeral: true }); },
  async job(job, ctx, core) { say("job for " + JSON.stringify(job.guild), core); },
  async timer(timer, ctx, core) { say("timer for " + JSON.stringify(timer.guild), core); },
  async sweep(sweep, ctx, core) { say("sweep", core); await core.emit("where:ping", { guild: "", from: "sweep" }); },
  ui: { data: { here: { needs: ["manageServer"], empty: { at: "" }, async run(_args, who, _ctx, core) { return { at: JSON.stringify(core.eventGuild) }; } } } },
});`;

const said = (runs: Run[]) => runs.flatMap(run => run.logs.flatMap(line => /eventGuild (.*)$/.exec(line)?.[1] ?? []));
const A = JSON.stringify(IDS.guildA);

for (const storage of ["bot", "server"] as const) describe(`core.eventGuild: ${storage} storage`, () => {
  test("a message, a command, a click, a bus event and a page call give their server; a DM, the sweep and its bus event give null; an alarm's timer and queue item give the alarm's", { skip, timeout: 120_000 }, async () => {
    const { files, modules } = await assembleTemplate([]);
    const rig = await TemplateRig.start({ ...files, "bot.ts": botTs([...modules, "where"], true, storage), "lib/where/index.ts": WHERE }, pool);
    try {
      const runs: Run[] = [await rig.message("hello"), await rig.command("where go"), await rig.click("where:x")];
      // A DM: a message with no server (the rig's own helpers always name one).
      const dm = { kind: "message", bot: BOT, guild: null, channel: "200000000000000099", user: { id: IDS.bo, name: "Bo" }, at: Date.now(), message: { id: "900000000000000099", content: "hi", mentionsBot: true } };
      runs.push(await (rig as unknown as { run(event: BotEvent): Promise<Run> }).run(dm as unknown as BotEvent));
      for (const run of runs) assert.equal(run.outcome.ok, true, run.outcome.error);
      const page = await rig.pageAs("owner", "data", "where_here");
      assert.equal(page.outcome.ok, true, page.outcome.error);
      assert.deepEqual(page.outcome.result, { at: A }, "a page call: the page's server");
      assert.deepEqual(said(runs), [`message ${A}`, `command ${A}`, `bus from command ${A}`, `interaction ${A}`, "message null"]);

      // core's timer alarm, as camel fires it: no server with one database, the server's own with a database per server.
      const alarms: Run[] = [];
      for (let i = 0; i < 3 && rig.alarms.has("core:timer"); i++) {
        const run = await rig.alarm("core:timer", storage === "bot" ? null : IDS.guildA);
        if (!run) break;
        assert.equal(run.outcome.ok, true, run.outcome.error);
        alarms.push(run);
      }
      const at = storage === "bot" ? "null" : A;
      assert.deepEqual(said(alarms).sort(), [`job for ${A} ${at}`, `timer for ${A} ${at}`].sort());

      // core's hourly sweep has no server; with a database per server, each server's own sweep is that server's.
      const sweep = await rig.schedule("core:sweep", null);
      assert.equal(sweep.outcome.ok, true, sweep.outcome.error);
      assert.deepEqual(said([sweep]), ["sweep null", "bus from sweep null"]);
      if (storage === "server") {
        const own = await rig.schedule("core:server-sweep", IDS.guildA);
        assert.equal(own.outcome.ok, true, own.outcome.error);
        assert.deepEqual(said([own]), [`sweep ${A}`, `bus from sweep ${A}`]);
      }
    } finally { rig.close(); }
  });
});
