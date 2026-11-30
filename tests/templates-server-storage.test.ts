import { after, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, addModules, botTs, readCatalog } from "../src/templates/assemble.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { builds } from "../src/runtime/build.ts";
import { TemplateRig, IDS, lastMessage, textOf } from "./template-harness.ts";

const pool = new LocalWorkerdExec();
after(async () => { pool.close(); await builds.close(); });

test("new template starts select server storage; adding modules preserves a legacy bot's mode", async () => {
  for (const entry of readCatalog()) {
    const assembled = await assembleTemplate([entry.id]);
    assert.deepEqual(assembled.problems, [], entry.id);
    assert.match(assembled.files["bot.ts"]!, /storage: "server"/, entry.id);
  }
  const made = await assembleTemplate(["counting"]);
  assert.match(made.files["bot.ts"]!, /storage: "server"/);
  const legacy = { ...made.files, "bot.ts": botTs(made.modules, false, "bot") };
  const added = await addModules(legacy, ["dice"]);
  assert.equal(added.problems.length, 0);
  assert.doesNotMatch(added.files["bot.ts"]!, /storage: "server"/);
});

test("composed bots isolate two servers, reject cross-server helpers, and keep each server's sweep", { timeout: 120_000 }, async t => {
  const { files } = await assembleTemplate([]);
  files["bot.ts"] = `
    import { compose, defineModule } from "./lib/core/index.ts";
    const counter = defineModule({
      id: "counter", title: "Counter",
      migrations: ["create table counts (id integer primary key, n integer not null)", "insert into counts values (1, 0)"],
      manifest: { commands: [{ name: "count", description: "Count" }, { name: "cross", description: "Cross" }] },
      async command(event, ctx, core) {
        if (event.name === "cross") { await core.settings("${IDS.guildB}"); return; }
        await ctx.sql.exec("update counts set n = n + 1");
        const [row] = await ctx.sql.query("select n from counts");
        await ctx.reply(String(row.n));
      },
      async sweep(run, ctx) { await ctx.sql.exec("update counts set n = n + 10"); }
    });
    const bot = compose([counter], { storage: "server" });
    export const manifest = bot.manifest;
    export default bot.handlers;
  `;
  const rig = await TemplateRig.start(files, pool);
  t.after(() => rig.close());
  const a = await rig.command("count", {}, { guild: IDS.guildA });
  assert.equal(a.outcome.ok, true, a.outcome.error);
  assert.equal(textOf(lastMessage(a)), "1");
  const b = await rig.command("count", {}, { guild: IDS.guildB });
  assert.equal(b.outcome.ok, true, b.outcome.error);
  assert.equal(textOf(lastMessage(b)), "1");
  const refused = await rig.command("cross", {}, { guild: IDS.guildA });
  assert.equal(refused.outcome.ok, false);
  assert.match(refused.outcome.error ?? "", /own server/);
  assert.equal((await rig.alarm("core:server-sweep", IDS.guildA))?.outcome.ok, true);
  assert.equal(rig.queryIn<{ n: number }>(IDS.guildA, "select n from counts")[0]!.n, 11);
  assert.equal(rig.queryIn<{ n: number }>(IDS.guildB, "select n from counts")[0]!.n, 1);
  assert.equal((await rig.alarm("core:server-sweep", IDS.guildB))?.outcome.ok, true);
  assert.equal(rig.queryIn<{ n: number }>(IDS.guildB, "select n from counts")[0]!.n, 11);
});

test("character notes and economy wallets stay in their server; DM memory stays in DMs", { timeout: 120_000 }, async t => {
  const rig = await TemplateRig.start(["character", "economy"], pool);
  t.after(() => rig.close());
  const user = { id: IDS.ada, name: "Ada" };
  let id = 0;
  const event = (fields: Record<string, unknown>) => (rig as unknown as {
    run(event: import("../src/types.ts").BotEvent): Promise<import("./template-harness.ts").Run>;
  }).run({ bot: "test", at: Date.now(), channel: IDS.general, user, ...fields } as import("../src/types.ts").BotEvent);
  const remember = async (guild: string | null, note: string) => {
    const run = await event({ kind: "tool", guild, name: "remember_note", args: { person: "Ada", note }, call: { id: `note-${++id}`, agent: { name: "character", key: "test" }, turn: null } });
    assert.equal(run.outcome.ok, true, run.outcome.error);
    assert.deepEqual(run.outcome.result, { saved: true });
  };
  await remember(IDS.guildA, "server alpha only");
  await remember(IDS.guildB, "server beta only");
  await remember(null, "private DM only");
  const notes = (guild: string | null) => rig.queryIn<{ text: string }>(guild, "select text from character_notes order by id").map(row => row.text);
  assert.deepEqual(notes(IDS.guildA), ["server alpha only"]);
  assert.deepEqual(notes(IDS.guildB), ["server beta only"]);
  assert.deepEqual(notes(null), ["private DM only"]);
  const dmCard = await event({ kind: "interaction", guild: null, customId: "character:mem", interaction: { id: "dm-memory", token: "test" } });
  assert.equal(dmCard.outcome.ok, true, dmCard.outcome.error);
  assert.match(textOf(lastMessage(dmCard)), /private DM only/);
  assert.doesNotMatch(textOf(lastMessage(dmCard)), /server alpha only|server beta only/);
  const forget = await event({ kind: "tool", guild: null, name: "forget_note", args: { person: "Ada", all: true }, call: { id: "forget", agent: { name: "character", key: "test" }, turn: null } });
  assert.equal(forget.outcome.ok, true, forget.outcome.error);
  assert.deepEqual(notes(null), []);
  assert.deepEqual(notes(IDS.guildA), ["server alpha only"]);
  assert.deepEqual(notes(IDS.guildB), ["server beta only"]);
  for (const guild of [IDS.guildA, IDS.guildB]) {
    const daily = await rig.command("coins daily", {}, { guild });
    assert.equal(daily.outcome.ok, true, daily.outcome.error);
    assert.match(textOf(lastMessage(daily)), /100/);
  }
  const a = await rig.command("coins daily", {}, { guild: IDS.guildA });
  assert.equal(a.outcome.ok, true, a.outcome.error);
  assert.doesNotMatch(textOf(lastMessage(a)), /\+100/);
});

test("DM appeals authenticate their owner and reach only the case's server", { timeout: 120_000 }, async t => {
  const rig = await TemplateRig.start(["moderation"], pool);
  t.after(() => rig.close());
  const warned = await rig.command("mod warn", { member: IDS.bo, reason: "Be kind" }, { guild: IDS.guildA });
  assert.equal(warned.outcome.ok, true, warned.outcome.error);
  const other = await rig.command("mod warn", { member: IDS.cy, reason: "Be kind" }, { guild: IDS.guildB });
  assert.equal(other.outcome.ok, true, other.outcome.error);
  const [row] = rig.queryIn<{ case_id: number }>(IDS.guildA, "select case_id from moderation_cases where user_id = ?", IDS.bo);
  assert.ok(row);
  let sequence = 700000000000000001n;
  const submit = (user: string) => (rig as unknown as {
    run(event: import("../src/types.ts").BotEvent): Promise<import("./template-harness.ts").Run>;
  }).run({ bot: "test", kind: "interaction", at: Date.now(), guild: null, channel: IDS.general,
    user: { id: user, name: user === IDS.bo ? "Bo" : "Cy" },
    customId: `moderation:appeal:${IDS.guildA}:${row.case_id}`, modal: "moderation-appeal",
    interaction: { id: String(sequence++), token: "test" }, fields: { what: "My side", why: "Please review" },
  } as import("../src/types.ts").BotEvent);
  const denied = await submit(IDS.cy);
  assert.equal(denied.outcome.ok, true, denied.outcome.error);
  assert.match(textOf(lastMessage(denied)), /isn't your case/);
  const accepted = await submit(IDS.bo);
  assert.equal(accepted.outcome.ok, true, accepted.outcome.error);
  assert.equal(textOf(lastMessage(accepted)), "Your appeal is sent. You'll see the answer when you press Check my appeal on this message.\nCheck my appeal", "where the answer is, and its button");
  assert.ok(!accepted.sql.some(sql => /\b(?:from|update) moderation_cases\b/i.test(sql)), "the DM must not read full case records");
  assert.equal((await rig.alarm("moderation:appeals", IDS.guildB))?.outcome.ok, true);
  assert.equal(rig.queryIn<{ n: number }>(IDS.guildB, "select count(*) as n from moderation_cases where appeal is not null and appeal != ''")[0]!.n, 0);
  assert.equal((await rig.alarm("moderation:appeals", IDS.guildA))?.outcome.ok, true);
  const stored = rig.queryIn<{ appeal: string }>(IDS.guildA, "select appeal from moderation_cases where case_id = ?", row.case_id)[0]!;
  assert.match(stored.appeal, /My side/);
});

test("a character's exhausted AI allowance rests it across separate server databases", { timeout: 120_000 }, async t => {
  const rig = await TemplateRig.start(["character"], pool);
  t.after(() => rig.close());
  const first = await rig.message("mochi, hello", { guild: IDS.guildA, mentionsBot: true });
  assert.equal(first.agentSends.length, 1);
  const stopped = await rig.agent({ error: { code: "budget", limit: "day", message: "credit unavailable" } });
  assert.equal(stopped.outcome.ok, true, stopped.outcome.error);
  const second = await rig.message("mochi, hello", { guild: IDS.guildB, mentionsBot: true });
  assert.equal(second.outcome.ok, true, second.outcome.error);
  assert.equal(second.agentSends.length, 0);
  assert.equal(textOf(lastMessage(second)), "credit unavailable");
});
